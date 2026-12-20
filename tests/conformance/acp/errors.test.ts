/**
 * What a failing merchant looks like from the client side.
 *
 * The merchant here answers badly on purpose - wrong status, wrong shape, too
 * slow, or with an internal detail in the body - and every case asserts the
 * same two things: the client gets a valid ACP error, and nothing of the
 * merchant's answer travels with it.
 */
import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MOUNT_BODY_LIMIT_BYTES,
  MOUNT_MAX_CONCURRENT_REQUESTS,
} from '../../../src/gateway/adapters';
import { validateAcpDocument } from '../../../src/protocols/acp/validation';
import {
  ACP_EXAMPLES,
  ACP_TOKEN,
  type AcpHttpResult,
  type AcpStack,
  acpFetch,
  acpHeaders,
  COMPLETE_REQUEST,
  CREATE_REQUEST,
  startAcpStack,
  UPDATE_REQUEST,
} from './support/gateway';

let stack: AcpStack | undefined;

afterEach(async () => {
  await stack?.close();
  stack = undefined;
});

// Everything a merchant might put in a failure body that must never travel
const LEAKY_BODY = {
  error: 'ECONNREFUSED postgres://checkout:hunter2@10.0.0.7:5432/orders',
  stack: 'at OrderService.create (/srv/merchant/src/orders.ts:88:11)',
  internal_url: 'http://orders.internal.svc.cluster.local/v1/orders',
};

function assertNothingLeaked(body: Record<string, unknown>): void {
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain('postgres');
  expect(serialized).not.toContain('hunter2');
  expect(serialized).not.toContain('10.0.0.7');
  expect(serialized).not.toContain('/srv/merchant');
  expect(serialized).not.toContain('cluster.local');
  expect(serialized).not.toContain(ACP_TOKEN);
  expect(serialized).not.toContain('acp_checkout_');
  // Accept the optional `param` field, but no other response fields
  const keys = 'param' in body ? ['code', 'message', 'param', 'type'] : ['code', 'message', 'type'];
  expect(Object.keys(body).sort()).toEqual(keys);
}

async function createWith(reply: {
  status: number;
  body: unknown;
  delayMs?: number;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  stack = await startAcpStack({ backendTimeoutMs: 150 });
  stack.nextReply(reply);
  const result = await acpFetch(stack, '/acp/checkout_sessions', {
    headers: acpHeaders(),
    body: CREATE_REQUEST,
  });
  return { status: result.status, body: result.body };
}

describe('merchant failures', () => {
  it.each([
    ['a 404', 404, 404, 'checkout_session_not_found'],
    ['a 409', 409, 409, 'checkout_session_conflict'],
    ['a 400', 400, 400, 'invalid_request_body'],
    ['a 422', 422, 422, 'invalid_request_body'],
    ['a 500', 500, 502, 'processing_error'],
    ['a 429', 429, 503, 'service_unavailable'],
    ['a 503', 503, 503, 'service_unavailable'],
    // Relaying this would tell the agent its own bearer token failed
    ['a 401', 401, 502, 'processing_error'],
  ])('maps %s to an ACP error that carries nothing of it', async (_label, from, to, code) => {
    const result = await createWith({ status: from, body: LEAKY_BODY });

    expect(result.status).toBe(to);
    expect(result.body['code']).toBe(code);
    expect(validateAcpDocument('error', result.body)).toBeUndefined();
    assertNothingLeaked(result.body);
  });

  it('uses a merchant ACP error type, code and param without forwarding its message', async () => {
    const result = await createWith({
      status: 400,
      body: {
        type: 'invalid_request',
        code: 'requires_3ds',
        // Merchant free text must not become the gateway's error message
        message: LEAKY_BODY.error,
        param: '$.authentication_result',
      },
    });

    // On the merchant's own status: the snapshot's 3DS refusal is a 400
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      type: 'invalid_request',
      code: 'requires_3ds',
      param: '$.authentication_result',
    });
    expect(validateAcpDocument('error', result.body)).toBeUndefined();
    assertNothingLeaked(result.body);
  });

  it('§4.4, §9.7: relays the RFC example refusing a completion without authentication_result', async () => {
    const refusal = ACP_EXAMPLES['error_400_requires_3ds'];
    stack = await startAcpStack();
    stack.nextReply({ status: 400, body: refusal });
    const result = await acpFetch(stack, '/acp/checkout_sessions/cs_abc123/complete', {
      body: COMPLETE_REQUEST,
    });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      type: 'invalid_request',
      code: 'requires_3ds',
      message: expect.any(String),
      param: '$.authentication_result',
    });
    // The gateway supplies its own message for the relayed error
    expect(result.body['message']).not.toBe(refusal?.['message']);
  });

  it.each([
    ['an invalid code', { code: 'Requires 3DS!' }],
    ['a non-ACP error body', { code: 'requires_3ds', extra: true }],
    // Only the gateway speaks about the caller's Idempotency-Key
    ['a code the gateway reserves', { code: 'idempotency_conflict' }],
  ])('uses gateway error mapping for %s', async (_label, patch) => {
    const result = await createWith({
      status: 422,
      body: { type: 'invalid_request', message: 'm', ...patch },
    });

    expect(result.status).toBe(422);
    expect(result.body['code']).toBe('invalid_request_body');
  });

  it.each([
    ['whole seconds', '30', '30'],
    ['a delay beyond the cap', '86400', '300'],
    ['an HTTP date', 'Wed, 21 Oct 2026 07:28:00 GMT', '5'],
    ['no Retry-After at all', undefined, '5'],
  ])('answers a merchant 429 with a bounded Retry-After for %s', async (_label, sent, expected) => {
    stack = await startAcpStack();
    stack.nextReply({
      status: 429,
      body: LEAKY_BODY,
      ...(sent !== undefined ? { headers: { 'retry-after': sent } } : {}),
    });
    const result = await acpFetch(stack, '/acp/checkout_sessions', {
      headers: acpHeaders(),
      body: CREATE_REQUEST,
    });

    expect(result.status).toBe(503);
    expect(result.body['type']).toBe('service_unavailable');
    expect(result.headers.get('retry-after')).toBe(expected);
  });

  it('uses gateway error mapping for an unrelayed merchant status', async () => {
    const result = await createWith({
      status: 500,
      body: { type: 'processing_error', code: 'database_down', message: LEAKY_BODY.error },
    });

    expect(result.status).toBe(502);
    expect(result.body['code']).toBe('processing_error');
  });

  it('maps a merchant that never answers to a service_unavailable', async () => {
    const result = await createWith({ status: 201, body: {}, delayMs: 400 });

    expect(result.status).toBe(504);
    expect(result.body['type']).toBe('service_unavailable');
    expect(validateAcpDocument('error', result.body)).toBeUndefined();
  });

  it('refuses a merchant answer that is not an ACP checkout session', async () => {
    const result = await createWith({
      status: 201,
      body: { ok: true, ...LEAKY_BODY },
    });

    expect(result.status).toBe(500);
    expect(result.body['type']).toBe('processing_error');
    assertNothingLeaked(result.body);
  });

  it.each([
    ['a tag', 'Ships <b>today</b>', 500],
    ['an HTML comment', 'Ships today<!-- internal -->', 500],
    ['a tag inside a code span, which is text', 'Use the `<b>` element', 201],
    ['an autolink, which is not HTML', 'See <https://shop.example/terms>', 201],
  ])('%s in merchant markdown', async (_label, content, status) => {
    const result = await createWith({
      status: 201,
      body: {
        ...ACP_EXAMPLES['create_checkout_session_response'],
        messages: [{ type: 'info', content_type: 'markdown', content }],
      },
    });

    // Reject tags and comments; retain code spans and autolinks as text
    expect(result.status).toBe(status);
  });

  // Relabeling the merchant's status as the one ACP expects would present a
  // backend that has not implemented the operation as if it had
  it('refuses a merchant that succeeds on the wrong status', async () => {
    stack = await startAcpStack();
    // A conformant session, so only the status can be the reason for refusing it
    stack.nextReply({ status: 200, body: ACP_EXAMPLES['create_checkout_session_response'] });
    const result = await acpFetch(stack, '/acp/checkout_sessions', {
      headers: acpHeaders(),
      body: CREATE_REQUEST,
    });

    expect(result.status).toBe(500);
    expect(result.body['type']).toBe('processing_error');
  });

  it('answers 404 for a session the merchant does not know', async () => {
    stack = await startAcpStack();
    stack.nextReply({ status: 404, body: { detail: 'no such row' } });
    const result = await acpFetch(stack, '/acp/checkout_sessions/cs_missing', { method: 'GET' });

    expect(result.status).toBe(404);
    expect(result.body['code']).toBe('checkout_session_not_found');
    expect(JSON.stringify(result.body)).not.toContain('no such row');
  });

  it('answers 405 when the merchant refuses to cancel a session', async () => {
    stack = await startAcpStack();
    stack.nextReply({ status: 405, body: { detail: 'already shipped' } });
    const result = await acpFetch(stack, '/acp/checkout_sessions/cs_abc123/cancel', { body: {} });

    expect(result.status).toBe(405);
    expect(result.body['code']).toBe('checkout_session_not_cancelable');
    expect(JSON.stringify(result.body)).not.toContain('already shipped');
  });

  // A merchant 405 leaves no method to list in `Allow` on a POST-only route
  it.each([
    ['cancel', 'POST', '/acp/checkout_sessions/cs_abc123/cancel', {}, ''],
    ['update', 'POST', '/acp/checkout_sessions/cs_abc123', UPDATE_REQUEST, 'GET'],
    ['read', 'GET', '/acp/checkout_sessions/cs_abc123', undefined, 'POST'],
  ])(
    'answers a merchant 405 on %s with the methods the route has left in Allow',
    async (_label, method, path, body, allow) => {
      stack = await startAcpStack();
      stack.nextReply({ status: 405, body: { detail: 'session ended' } });
      const result = await acpFetch(stack, path, {
        method,
        ...(body !== undefined ? { body } : {}),
      });

      expect(result.status).toBe(405);
      expect(result.headers.get('allow')).toBe(allow);
    },
  );

  it('keeps Allow on a replayed merchant 405', async () => {
    stack = await startAcpStack();
    stack.nextReply({ status: 405, body: { detail: 'already shipped' } });
    const headers = acpHeaders({ 'idempotency-key': 'idem-405-replay' });
    const path = '/acp/checkout_sessions/cs_abc123/cancel';
    await acpFetch(stack, path, { headers, body: {} });
    const replay = await acpFetch(stack, path, { headers, body: {} });

    expect(replay.status).toBe(405);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(replay.headers.get('allow')).toBe('');
    expect(stack.calls).toHaveLength(1);
  });

  it('refuses a retry after a merchant 5xx instead of running the operation twice', async () => {
    stack = await startAcpStack();
    stack.nextReply({ status: 500, body: LEAKY_BODY });
    const headers = acpHeaders({ 'idempotency-key': 'idem-error-retry' });

    const failed = await acpFetch(stack, '/acp/checkout_sessions/cs_abc123/complete', {
      headers,
      body: COMPLETE_REQUEST,
    });
    const retry = await acpFetch(stack, '/acp/checkout_sessions/cs_abc123/complete', {
      headers,
      body: COMPLETE_REQUEST,
    });

    expect(failed.status).toBe(502);
    // A merchant 500 does not prove the merchant did nothing: it may have
    // recorded the order and failed afterwards, so a re-run could order twice
    expect(retry.status).toBe(409);
    expect(retry.body['code']).toBe('idempotency_unresolved');
    // No Retry-After: waiting does not resolve this, the merchant's records do
    expect(retry.headers.get('retry-after')).toBeNull();
    expect(stack.calls).toHaveLength(1);
  });
});

describe('gateway refusals', () => {
  it('§3.1: answers a busy mount with a flat error, Retry-After and both echoes', async () => {
    const acp = await startAcpStack();
    stack = acp;
    let release = (): void => {};
    acp.holdReplies(new Promise<void>((resolve) => (release = resolve)));
    const held = Array.from({ length: MOUNT_MAX_CONCURRENT_REQUESTS }, (_, i) =>
      acpFetch(acp, `/acp/checkout_sessions/cs_${i}`, { method: 'GET' }),
    );
    await vi.waitFor(() => expect(acp.calls).toHaveLength(MOUNT_MAX_CONCURRENT_REQUESTS));

    const busy = await acpFetch(acp, '/acp/checkout_sessions', {
      headers: acpHeaders({ 'idempotency-key': 'idem-busy', 'request-id': 'req-busy' }),
      body: CREATE_REQUEST,
    });
    release();
    const settled = await Promise.all(held);

    expect(busy.status).toBe(503);
    expect(busy.body).toEqual({
      type: 'service_unavailable',
      code: 'service_unavailable',
      message: 'The gateway is busy; retry shortly.',
    });
    expect(busy.headers.get('content-type')).toBe('application/json');
    expect(busy.headers.get('retry-after')).toBe('1');
    expect(busy.headers.get('idempotency-key')).toBe('idem-busy');
    expect(busy.headers.get('request-id')).toBe('req-busy');
    // The merchant received only the requests that filled the adapter's cap
    expect(acp.calls).toHaveLength(MOUNT_MAX_CONCURRENT_REQUESTS);
    for (const result of settled) expect(result.status).toBe(200);
  });

  const KEY = 'idem-shape';
  const REQUEST_ID = 'req-shape';
  const COMPLETE_PATH = '/acp/checkout_sessions/cs_abc123/complete';

  function sent(patch: Record<string, string | undefined> = {}): Record<string, string> {
    const headers = acpHeaders({ 'idempotency-key': KEY, 'request-id': REQUEST_ID });
    for (const [name, value] of Object.entries(patch)) {
      if (value === undefined) delete headers[name];
      else headers[name] = value;
    }
    return headers;
  }

  const create = (acp: AcpStack, headers = sent(), body: unknown = CREATE_REQUEST) =>
    acpFetch(acp, '/acp/checkout_sessions', { headers, body });
  const complete = (acp: AcpStack, body: unknown = COMPLETE_REQUEST) =>
    acpFetch(acp, COMPLETE_PATH, { headers: sent(), body });
  const answered =
    (reply: { status: number; body: unknown; delayMs?: number }) => (acp: AcpStack) => {
      acp.nextReply(reply);
      return complete(acp);
    };

  async function malformedJson(acp: AcpStack): Promise<AcpHttpResult> {
    const response = await fetch(`${acp.url}/acp/checkout_sessions`, {
      method: 'POST',
      headers: sent(),
      body: '{"currency":',
    });
    return {
      status: response.status,
      headers: response.headers,
      body: (await response.json()) as Record<string, unknown>,
    };
  }

  async function inFlight(acp: AcpStack): Promise<AcpHttpResult> {
    let release = (): void => {};
    acp.nextReply({
      status: 200,
      body: ACP_EXAMPLES['complete_checkout_session_response'],
      until: new Promise<void>((resolve) => (release = resolve)),
    });
    const first = complete(acp);
    await vi.waitFor(() => expect(acp.calls).toHaveLength(1));
    const duplicate = await complete(acp);
    release();
    await first;
    return duplicate;
  }

  // Cover request guards, idempotency errors and merchant failures. The pinned
  // `Error` schema checks the flat body, rejects extra fields and limits
  // `type` to the three RFC values.
  it.each<[string, (acp: AcpStack) => Promise<AcpHttpResult>, number, string, boolean]>([
    [
      'a missing bearer token',
      (acp) => create(acp, sent({ authorization: undefined })),
      401,
      'unauthorized',
      true,
    ],
    [
      'an unsupported API-Version',
      (acp) => create(acp, sent({ 'api-version': '2026-01-30' })),
      400,
      'unsupported_api_version',
      true,
    ],
    // Echo the key only if it passes the syntax check
    [
      'a missing Idempotency-Key',
      (acp) => create(acp, sent({ 'idempotency-key': undefined })),
      400,
      'idempotency_key_required',
      false,
    ],
    [
      'an Idempotency-Key over 255 characters',
      (acp) => create(acp, sent({ 'idempotency-key': 'k'.repeat(256) })),
      400,
      'idempotency_key_invalid',
      false,
    ],
    [
      'a non-JSON content type',
      (acp) => create(acp, sent({ 'content-type': 'text/plain' })),
      415,
      'unsupported_media_type',
      true,
    ],
    ['malformed JSON', malformedJson, 400, 'invalid_json', true],
    [
      'a document the schema rejects',
      (acp) => create(acp, sent(), { currency: 'usd' }),
      400,
      'invalid_request_body',
      true,
    ],
    [
      'a path ACP does not define',
      (acp) => acpFetch(acp, '/acp/orders', { headers: sent() }),
      404,
      'not_found',
      true,
    ],
    // The DELETE response echoes `Request-Id` only
    [
      'the wrong method',
      (acp) => acpFetch(acp, '/acp/checkout_sessions', { method: 'DELETE', headers: sent() }),
      405,
      'method_not_allowed',
      false,
    ],
    [
      'a reused key with another body',
      async (acp) => {
        await complete(acp);
        return complete(acp, { ...COMPLETE_REQUEST, order_notes: 'another body' });
      },
      422,
      'idempotency_conflict',
      true,
    ],
    ['a key still in flight', inFlight, 409, 'idempotency_in_flight', true],
    [
      'a key a merchant 5xx left unresolved',
      async (acp) => {
        acp.nextReply({ status: 500, body: LEAKY_BODY });
        await complete(acp);
        return complete(acp);
      },
      409,
      'idempotency_unresolved',
      true,
    ],
    [
      'a relayed merchant ACP error',
      answered({ status: 400, body: ACP_EXAMPLES['error_400_requires_3ds'] }),
      400,
      'requires_3ds',
      true,
    ],
    [
      'a merchant 404 on a read',
      (acp) => {
        acp.nextReply({ status: 404, body: LEAKY_BODY });
        return acpFetch(acp, '/acp/checkout_sessions/cs_missing', {
          method: 'GET',
          headers: sent(),
        });
      },
      404,
      'checkout_session_not_found',
      false,
    ],
    ['a merchant 500', answered({ status: 500, body: LEAKY_BODY }), 502, 'processing_error', true],
    [
      'a merchant 429',
      answered({ status: 429, body: LEAKY_BODY }),
      503,
      'service_unavailable',
      true,
    ],
    [
      'a merchant that does not answer in time',
      answered({ status: 200, body: {}, delayMs: 1_000 }),
      504,
      'service_unavailable',
      true,
    ],
  ])(
    '§3.1: answers %s with a flat JSON error and the echo headers',
    async (_label, provoke, status, code, keyEchoed) => {
      const acp = await startAcpStack({ backendTimeoutMs: 150 });
      stack = acp;
      const result = await provoke(acp);

      expect([result.status, result.body['code']]).toEqual([status, code]);
      expect(result.headers.get('content-type')).toBe('application/json');
      expect(validateAcpDocument('error', result.body)).toBeUndefined();
      expect(result.headers.get('request-id')).toBe(REQUEST_ID);
      expect(result.headers.get('idempotency-key')).toBe(keyEchoed ? KEY : null);
    },
  );

  interface Upload {
    status: number | undefined;
    headers: Record<string, string | string[] | undefined>;
    body: string;
    complete: boolean;
  }

  // Send the oversized payload in one call or flush the headers first and
  // write the body in 16 KiB chunks. Either ACP's body reader or the mount's
  // socket check can hit its limit first, depending on how the bytes arrive.
  function upload(url: string, headersFirst: boolean): Promise<Upload> {
    const target = new URL(url);
    const payload = Buffer.from(JSON.stringify({ pad: 'x'.repeat(MOUNT_BODY_LIMIT_BYTES) }));
    return new Promise((resolve) => {
      const req = request({
        host: target.hostname,
        port: target.port,
        method: 'POST',
        path: '/acp/checkout_sessions',
        headers: sent(),
      });
      const answer: Upload = { status: undefined, headers: {}, body: '', complete: false };
      req.on('error', () => resolve(answer));
      req.on('response', (res) => {
        answer.status = res.statusCode;
        answer.headers = res.headers;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          answer.body += chunk;
        });
        res.on('end', () => resolve({ ...answer, complete: true }));
        res.on('error', () => resolve(answer));
        res.on('close', () => resolve(answer));
      });
      if (!headersFirst) {
        req.end(payload);
        return;
      }
      req.flushHeaders();
      let offset = 0;
      const writeMore = (): void => {
        if (answer.status !== undefined || req.destroyed) return;
        if (offset >= payload.length) {
          req.end();
          return;
        }
        req.write(payload.subarray(offset, offset + 16 * 1024));
        offset += 16 * 1024;
        setTimeout(writeMore, 2);
      };
      setTimeout(writeMore, 20);
    });
  }

  it.each([
    ['with its headers', false],
    ['after its headers', true],
  ])(
    '§3.1: answers a body over the limit %s with a flat 413 and the echo headers',
    async (_label, headersFirst) => {
      const acp = await startAcpStack();
      stack = acp;
      const answer = await upload(acp.url, headersFirst);

      expect([answer.status, answer.complete]).toEqual([413, true]);
      expect(answer.headers['content-type']).toBe('application/json');
      expect(JSON.parse(answer.body)).toEqual({
        type: 'invalid_request',
        code: 'request_body_too_large',
        message: 'The request body is too large.',
      });
      expect(answer.headers['request-id']).toBe(REQUEST_ID);
      expect(answer.headers['idempotency-key']).toBe(KEY);
      expect(acp.calls).toEqual([]);
    },
  );
});
