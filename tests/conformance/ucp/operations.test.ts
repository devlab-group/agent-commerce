/**
 * Exercise all six UCP operations over HTTP. Check what reaches the merchant,
 * what the platform receives and which error wins when several checks fail.
 */
import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../../src/core';
import { MOUNT_MAX_CONCURRENT_REQUESTS } from '../../../src/gateway/adapters';
import { createFakePaymentProvider } from '../../unit/gateway/helpers';
import {
  COMPLETE_REQUEST,
  CREATE_REQUEST,
  platformProfile,
  UPDATE_REQUEST,
} from '../../unit/protocols-ucp/fixtures';
import {
  CHECKOUT,
  COMPLETED,
  OPERATIONS,
  ORDER,
  PAYMENT_HANDLERS,
  type StartUcpStackOptions,
  startUcpStack,
  type UcpRequestInit,
  type UcpStack,
  ucpFetch,
  ucpHeaders,
} from './support/gateway';

let stack: UcpStack;

afterEach(async () => {
  await stack.close();
});

const start = async (options?: StartUcpStackOptions) => {
  stack = await startUcpStack(options);
};

const VERSION = '2026-04-08';
const CHECKOUT_CAPABILITIES = {
  'dev.ucp.shopping.checkout': [{ version: VERSION }],
  'dev.ucp.shopping.discount': [{ version: VERSION }],
  'dev.ucp.shopping.fulfillment': [{ version: VERSION }],
};
const CHECKOUT_UCP = {
  version: VERSION,
  capabilities: CHECKOUT_CAPABILITIES,
  payment_handlers: PAYMENT_HANDLERS,
};
const ORDER_UCP = {
  version: VERSION,
  capabilities: { 'dev.ucp.shopping.order': [{ version: VERSION }] },
};

const TOKEN = 'examplePaymentMethodToken';

function recordingLogger(): { readonly logger: Logger; readonly text: () => string } {
  const lines: string[] = [];
  const write = (obj: Record<string, unknown>, msg?: string) => {
    lines.push(JSON.stringify({ ...obj, msg }));
  };
  const logger: Logger = {
    debug: write,
    info: write,
    warn: write,
    error: write,
    child: () => logger,
  };
  return { logger, text: () => lines.join('\n') };
}

// Use node:http to send GET bodies and pause an upload before the last byte
function upload(
  method: string,
  path: string,
  payload: string,
  headersFirst = false,
): Promise<{ readonly status: number | undefined; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      stack.url,
      {
        // Passing the path separately preserves literal and encoded dot segments
        path: `/ucp${path}`,
        method,
        headers: { ...ucpHeaders(stack, { raw: payload }), 'content-length': payload.length },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    if (!headersFirst) {
      req.end(payload);
      return;
    }
    req.flushHeaders();
    // Withhold the last byte to test the mount's size limit before the upload ends
    req.write(payload.slice(0, -1));
  });
}

describe('each operation reaches the merchant once and answers in UCP', () => {
  it.each([
    ['create', 'POST', '', CREATE_REQUEST, 201, 'POST /checkouts', CHECKOUT],
    ['get', 'GET', '/chk_1', undefined, 200, 'GET /checkouts/chk_1', CHECKOUT],
    ['update', 'PUT', '/chk_1', UPDATE_REQUEST, 200, 'PUT /checkouts/chk_1', CHECKOUT],
    [
      'complete',
      'POST',
      '/chk_1/complete',
      COMPLETE_REQUEST,
      200,
      'POST /checkouts/chk_1/complete',
      COMPLETED,
    ],
    [
      'cancel',
      'POST',
      '/chk_1/cancel',
      undefined,
      200,
      'POST /checkouts/chk_1/cancel',
      { ...CHECKOUT, status: 'canceled' },
    ],
  ])('%s checkout', async (_name, method, path, body, status, merchantCall, document) => {
    await start();
    const result = await ucpFetch(stack, `/checkout-sessions${path}`, { method, body });

    expect(result.status).toBe(status);
    expect(result.body).toEqual({ ...document, ucp: CHECKOUT_UCP });
    expect(result.headers.get('content-type')).toBe('application/json');
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(stack.calls.map((call) => `${call.method} ${call.path}`)).toEqual([merchantCall]);
    expect(stack.calls[0]?.body).toEqual(body);
  });

  it('completes a purchase picked up at a store', async () => {
    await start();
    const store = { id: 'store_1', name: 'Uptown Store', address: { address_country: 'US' } };
    const fulfillment = {
      methods: [
        {
          id: 'pickup',
          type: 'pickup',
          line_item_ids: ['li_1'],
          destinations: [store],
          selected_destination_id: 'store_1',
        },
      ],
    };
    stack.nextReply({ status: 200, body: { ...COMPLETED, fulfillment } });
    const result = await ucpFetch(stack, '/checkout-sessions/chk_1/complete', {
      body: COMPLETE_REQUEST,
    });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ...COMPLETED, fulfillment, ucp: CHECKOUT_UCP });
  });

  it('get order', async () => {
    await start();
    const result = await ucpFetch(stack, '/orders/order_123', { method: 'GET' });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ...ORDER, ucp: ORDER_UCP });
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(stack.calls.map(({ method, path }) => [method, path])).toEqual([
      ['GET', '/orders/order_123'],
    ]);
  });

  it('accepts the `{}` UCP shows on get and cancel, and forwards no body', async () => {
    await start();
    const get = await upload('GET', '/checkout-sessions/chk_1', '{}');
    const cancel = await ucpFetch(stack, '/checkout-sessions/chk_1/cancel', { body: {} });

    expect([get.status, cancel.status]).toEqual([200, 200]);
    expect(stack.calls.map(({ method, body }) => [method, body])).toEqual([
      ['GET', undefined],
      ['POST', undefined],
    ]);
  });

  it.each(['..', '%2E%2E', '.'])('never lets the ID %s leave the checkout path', async (id) => {
    await start();
    // Send the ID unchanged so the gateway sees the dot segments `fetch` would resolve
    const read = await upload('GET', `/checkout-sessions/${id}`, '');
    const cancel = await upload('POST', `/checkout-sessions/${id}/cancel`, '');

    for (const { status, body } of [read, cancel]) {
      expect([status, JSON.parse(body).code]).toEqual([400, 'invalid_request']);
    }
    expect(stack.calls).toEqual([]);
  });

  it('keeps an encoded separator inside the checkout ID', async () => {
    await start();
    await ucpFetch(stack, '/checkout-sessions/gid%3A%2F%2Fshop%2FCheckout%2F1', { method: 'GET' });

    expect(stack.calls[0]?.path).toBe('/checkouts/gid%3A%2F%2Fshop%2FCheckout%2F1');
  });
});

describe('what the merchant is told about the platform', () => {
  it("sends the platform's first registered profile, and the one it named", async () => {
    await start();
    await ucpFetch(stack, '/checkout-sessions/chk_1', { method: 'GET', profile: '/google-2' });
    await ucpFetch(stack, '/orders/order_123', { method: 'GET', platform: 'other' });

    expect(stack.profileFetches).toEqual(['/google-2', '/other']);
    expect(stack.calls.map(({ headers }) => headers['ucp-agent'])).toEqual([
      expect.stringMatching(/^profile="http:\/\/127\.0\.0\.1:\d+\/google"$/),
      expect.stringMatching(/^profile="http:\/\/127\.0\.0\.1:\d+\/other"$/),
    ]);
    expect(stack.calls.map(({ headers }) => headers['agent-platform-profile'])).toEqual([
      expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/google-2$/),
      expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/other$/),
    ]);
  });

  it('forwards language and request ID, and never the API key', async () => {
    await start();
    await ucpFetch(stack, '/checkout-sessions', {
      body: CREATE_REQUEST,
      headers: { 'accept-language': 'pl', 'request-id': 'req-1', 'x-custom': 'no' },
    });
    const headers = stack.calls[0]?.headers ?? {};

    expect(headers).toMatchObject({ 'accept-language': 'pl', 'request-id': 'req-1' });
    expect(headers).not.toHaveProperty('x-api-key');
    expect(headers).not.toHaveProperty('x-custom');
    expect(headers).not.toHaveProperty('idempotency-key');
  });
});

describe('refusals before the merchant is called', () => {
  const create = (init: UcpRequestInit) => ucpFetch(stack, '/checkout-sessions', init);

  it.each<[string, UcpRequestInit, number, string]>([
    ['a missing API key', { headers: { 'x-api-key': undefined } }, 401, 'unauthorized'],
    ['a wrong API key', { headers: { 'x-api-key': 'nope' } }, 401, 'unauthorized'],
    ["another platform's profile", { profile: '/other' }, 403, 'profile_not_trusted'],
    ['no UCP-Agent', { headers: { 'ucp-agent': undefined } }, 400, 'invalid_profile_url'],
    ['a 21-character idempotency key', { key: 'k'.repeat(21) }, 400, 'invalid_request'],
    ['a 256-character idempotency key', { key: 'k'.repeat(256) }, 400, 'invalid_request'],
    ['a body that is not JSON', { raw: '{' }, 400, 'invalid_request'],
    ['no body', { body: undefined }, 415, 'unsupported_media_type'],
    [
      'another content type',
      { headers: { 'content-type': 'text/plain' } },
      415,
      'unsupported_media_type',
    ],
  ])('%s, without fetching the profile', async (_label, init, status, code) => {
    await start();
    const result = await create({ body: CREATE_REQUEST, ...init });

    expect([result.status, result.body['code']]).toEqual([status, code]);
    expect(Object.keys(result.body).sort()).toEqual(['code', 'content']);
    expect(stack.profileFetches).toEqual([]);
    expect(stack.calls).toEqual([]);
  });

  it('checks the API key before anything else in the request', async () => {
    await start();
    const result = await create({
      raw: '{',
      key: 'short',
      headers: { 'x-api-key': undefined, 'ucp-agent': undefined, 'content-type': undefined },
    });

    expect(result.status).toBe(401);
    expect(result.headers.get('www-authenticate')).toBe('Bearer realm="ucp"');
  });

  it('names the invalid field of a request', async () => {
    await start();
    const result = await create({ body: { line_items: [{ item: {}, quantity: 1 }] } });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      code: 'invalid_request',
      content: 'The request body is invalid at $.line_items[0].item.id (required).',
    });
    expect(stack.calls).toEqual([]);
  });

  it('refuses another protocol version and a platform without the capability', async () => {
    await start({
      profiles: {
        '/google': { ucp: { ...platformProfile().ucp, version: '2099-01-01' } },
        '/other': platformProfile(['checkout']),
      },
    });
    const version = await create({ body: CREATE_REQUEST });
    const orders = await ucpFetch(stack, '/orders/order_123', { method: 'GET', platform: 'other' });

    expect([version.status, version.body['code']]).toEqual([422, 'version_unsupported']);
    expect(orders.status).toBe(200);
    expect(orders.body).toMatchObject({
      ucp: { status: 'error' },
      messages: [{ code: 'capabilities_incompatible' }],
    });
    expect(stack.calls).toEqual([]);
  });

  it('answers 404 for a path that is no operation, and 405 with Allow for a wrong method', async () => {
    await start();
    const unknown = await create({ body: {}, headers: { 'x-api-key': undefined } });
    expect(unknown.status).toBe(401);

    const missing = await ucpFetch(stack, '/carts', { body: {} });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ code: 'not_found', content: 'No UCP operation has this path.' });

    const patch = await ucpFetch(stack, '/checkout-sessions/chk_1', { method: 'DELETE' });
    expect(patch.status).toBe(405);
    expect(patch.headers.get('allow')).toBe('GET, PUT');
    expect(stack.calls).toEqual([]);
  });

  it('answers 404 for orders when no order resource is configured', async () => {
    const { getOrder: _, ...operations } = OPERATIONS;
    await start({ operations, signingKeys: [] });
    const result = await ucpFetch(stack, '/orders/order_123', { method: 'GET' });

    expect([result.status, result.body['code']]).toEqual([404, 'not_found']);
    expect(stack.calls).toEqual([]);
  });

  it('sends no payment challenge for a resource that was priced by mistake', async () => {
    const { logger, text } = recordingLogger();
    await start({
      logger,
      paymentProviders: [createFakePaymentProvider()],
      resources: (all) =>
        all.map((resource) =>
          resource.id === 'get'
            ? {
                ...resource,
                pricing: { type: 'fixed', amount: '1', currency: 'USDC' },
                paymentMethods: ['x402'],
              }
            : resource,
        ),
    });
    const result = await ucpFetch(stack, '/checkout-sessions/chk_1', { method: 'GET' });

    expect(result.status).toBe(500);
    expect(result.body).toEqual({ code: 'internal_error', content: 'Internal server error.' });
    expect(text()).toContain('resource-is-priced');
    expect(stack.calls).toEqual([]);
  });
});

describe('extensions that negotiation left out', () => {
  const FIELDS = { discounts: { codes: ['SAVE10'] }, fulfillment: { methods: 'not checked' } };

  it('are dropped from the request and from the response', async () => {
    await start({ profiles: { '/google': platformProfile(['checkout', 'discount']) } });
    stack.nextReply({
      status: 201,
      body: { ...CHECKOUT, ...FIELDS, discounts: { codes: ['SAVE10'], applied: [] } },
    });
    const result = await ucpFetch(stack, '/checkout-sessions', {
      body: { ...CREATE_REQUEST, ...FIELDS },
    });

    expect(stack.calls[0]?.body).toEqual({ ...CREATE_REQUEST, discounts: { codes: ['SAVE10'] } });
    expect(result.status).toBe(201);
    expect(result.body['discounts']).toEqual({ codes: ['SAVE10'], applied: [] });
    expect(result.body).not.toHaveProperty('fulfillment');
    expect(result.body['ucp']).toMatchObject({
      capabilities: {
        'dev.ucp.shopping.checkout': [{ version: VERSION }],
        'dev.ucp.shopping.discount': [{ version: VERSION }],
      },
    });
  });

  it('are checked against their schema when active', async () => {
    await start();
    const result = await ucpFetch(stack, '/checkout-sessions', {
      body: { ...CREATE_REQUEST, fulfillment: FIELDS.fulfillment },
    });

    expect(result.status).toBe(400);
    expect(result.body['content']).toContain('$.fulfillment.methods');
    expect(stack.calls).toEqual([]);
  });
});

describe('payment credentials', () => {
  const echoed = {
    ...COMPLETED,
    payment: COMPLETE_REQUEST.payment,
    note: { nested: [{ credential: { token: TOKEN } }] },
  };

  it('reach the merchant and are removed from its response', async () => {
    await start();
    stack.nextReply({ status: 200, body: echoed });
    const result = await ucpFetch(stack, '/checkout-sessions/chk_1/complete', {
      body: COMPLETE_REQUEST,
    });

    expect(stack.calls[0]?.body).toEqual(COMPLETE_REQUEST);
    expect(result.status).toBe(200);
    expect(result.body['payment']).toEqual({
      instruments: [{ id: 'pi_gpay_5678', handler_id: 'gpay_1234', type: 'card' }],
    });
    expect(result.body['note']).toEqual({ nested: [{}] });
  });

  it.each([
    ['a success', { status: 200, body: echoed }],
    ['a rejection that repeats the request', { status: 400, body: { input: [TOKEN] } }],
    ['a failure that repeats the request', { status: 500, body: `<pre>${TOKEN}</pre>` }],
    ['an answer that is not UCP', { status: 200, body: { payment: COMPLETE_REQUEST.payment } }],
  ])('stay out of every log line and stored response after %s', async (_label, reply) => {
    const { logger, text } = recordingLogger();
    const stored: unknown[] = [];
    await start({
      logger,
      storeOverrides: (store) => ({
        updateIdempotencyKey: async (scope, update) => {
          stored.push(update);
          await store.updateIdempotencyKey?.(scope, update);
        },
      }),
    });
    stack.nextReply(reply);
    const result = await ucpFetch(stack, '/checkout-sessions/chk_1/complete', {
      key: 'completion-key-0123456789',
      body: COMPLETE_REQUEST,
    });

    expect(stack.calls).toHaveLength(1);
    expect(stored).toHaveLength(1);
    expect(text()).toContain('ucp adapter started');
    expect(text()).not.toContain(TOKEN);
    expect(text()).not.toContain('google-key');
    expect(JSON.stringify([stored, result.body])).not.toContain(TOKEN);
  });
});

describe('orders', () => {
  it('are never logged or stored, even when the platform sends an idempotency key', async () => {
    const { logger, text } = recordingLogger();
    const claimIdempotencyKey = vi.fn();
    await start({ logger, storeOverrides: () => ({ claimIdempotencyKey }) });
    const result = await ucpFetch(stack, '/orders/order_123', {
      method: 'GET',
      // A write would reject this short key. A read should ignore it
      key: 'short',
    });

    expect(result.status).toBe(200);
    expect(claimIdempotencyKey).not.toHaveBeenCalled();
    expect(text()).not.toContain(ORDER.permalink_url);
    const saved = await Promise.all([stack.store.listReceipts(), stack.store.listEvents()]);
    expect(saved[0]).toHaveLength(1);
    expect(JSON.stringify(saved)).not.toContain(ORDER.permalink_url);
  });
});

describe('a response that breaks a rule the UCP schema cannot express', () => {
  it('is logged for the merchant and still delivered', async () => {
    const { logger, text } = recordingLogger();
    await start({ logger });
    stack.nextReply({ status: 200, body: { ...CHECKOUT, status: 'requires_escalation' } });
    const result = await ucpFetch(stack, '/checkout-sessions/chk_1', { method: 'GET' });

    expect(result.status).toBe(200);
    expect(result.body['status']).toBe('requires_escalation');
    expect(text()).toContain('requires_escalation needs an https continue_url');
  });
});

describe('refusals from the mount', () => {
  it('answers a busy mount in the UCP error format', async () => {
    await start();
    let release = (): void => {};
    stack.holdReplies(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const held = Array.from({ length: MOUNT_MAX_CONCURRENT_REQUESTS }, (_, index) =>
      ucpFetch(stack, `/checkout-sessions/chk_${index}`, { method: 'GET' }),
    );
    await vi.waitFor(() => expect(stack.calls).toHaveLength(MOUNT_MAX_CONCURRENT_REQUESTS));
    const busy = await ucpFetch(stack, '/checkout-sessions', { body: CREATE_REQUEST });
    release();
    const settled = await Promise.all(held);

    expect(busy.status).toBe(503);
    expect(busy.headers.get('retry-after')).toBe('1');
    expect(busy.body).toEqual({
      code: 'service_unavailable',
      content: 'The gateway is busy. Retry shortly.',
    });
    expect(settled.map(({ status }) => status)).toEqual(
      Array.from({ length: MOUNT_MAX_CONCURRENT_REQUESTS }, () => 200),
    );
  });

  it.each([
    ['with its headers', 300 * 1024, false],
    ['after its headers', 1024 * 1024, true],
  ])(
    'answers an oversized upload sent %s in the UCP error format',
    async (_label, size, headersFirst) => {
      await start();
      const answer = await upload('POST', '/checkout-sessions', 'x'.repeat(size), headersFirst);

      expect(answer.status).toBe(413);
      expect(JSON.parse(answer.body)).toEqual({
        code: 'request_too_large',
        content: 'The request body is larger than 262144 bytes.',
      });
      expect(stack.calls).toEqual([]);
    },
  );
});
