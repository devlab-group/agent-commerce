// HTTP challenge headers, `Accept-Payment` negotiation, and proof routing
import { createHash } from 'node:crypto';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

process.env['NODE_ENV'] = 'test';

import type {
  CanonicalRequest,
  CommerceResource,
  PaymentMethodName,
  PaymentProvider,
  ReceiptStore,
} from '../../../src/core';
import {
  CommerceError,
  NOOP_LOGGER,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
} from '../../../src/core';
import { createGateway, type GatewayInstance } from '../../../src/gateway/server';
import { createSqliteReceiptStore } from '../../../src/storage/receipts';
import { createFakePaymentProvider, createFakeStore, makeGatewayConfig } from './helpers';

const X402_PROOF = { [PAYMENT_HEADER]: 'x402-proof' };
const MPP_PROOF = { authorization: 'Payment mpp-credential' };
const PROOFS = { x402: X402_PROOF, mpp: MPP_PROOF } as const;
const MPP_CHALLENGE = 'Payment id="challenge-1", method="evm", intent="charge"';
const X402_DOCUMENT = { x402Version: 2, accepts: [{ scheme: 'exact' }] };
const URL_PATH = '/api/resources/market_report/invoke';
const JSON_TYPE = 'application/json; charset=utf-8';
const PROBLEM_TYPE = 'application/problem+json; charset=utf-8';

let gateway: GatewayInstance | undefined;
let store: ReceiptStore | undefined;
afterEach(async () => {
  await gateway?.close();
  await store?.close();
  gateway = undefined;
  store = undefined;
});

interface Setup {
  // Declared rail order, independent of provider order
  readonly methods?: readonly PaymentMethodName[];
  readonly providers?: readonly PaymentMethodName[];
  readonly rails?: Partial<Record<PaymentMethodName, Partial<PaymentProvider>>>;
  readonly resource?: Partial<CommerceResource>;
}

// Run the gateway and pipeline with fake providers. Record provider and backend
// calls in `calls` and canonical requests in `requests`.
async function start(setup: Setup = {}) {
  const calls: string[] = [];
  const requests: CanonicalRequest[] = [];
  const provider = (name: PaymentMethodName): PaymentProvider => ({
    ...createFakePaymentProvider({
      name,
      createRequirement: async (ctx) => ({
        id: `requirement-${name}`,
        requestId: ctx.requestId,
        resourceId: ctx.resource.id,
        provider: name,
        amount: ctx.amount,
        currency: ctx.currency,
        challenge: {
          provider: name,
          version: '1',
          accepts: [],
          envelope: name === 'x402' ? X402_DOCUMENT : { wwwAuthenticate: MPP_CHALLENGE },
        },
      }),
      verify: async ({ submission }) => {
        calls.push(`verify ${name} ${submission.payload}`);
        return {
          status: 'verified',
          provider: name,
          amount: '0.01',
          currency: 'USDC',
          payer: 'alice',
          replayKey: `${name}-${submission.payload}`,
        };
      },
      settle: async () => {
        calls.push(`settle ${name}`);
        return {
          status: 'settled',
          provider: name,
          amount: '0.01',
          currency: 'USDC',
          externalReference: `tx-${name}`,
          ...(name === 'mpp' ? { metadata: { receipt: 'mpp-receipt' } } : {}),
        };
      },
    }),
    ...setup.rails?.[name],
  });
  const base = makeGatewayConfig();
  const redelivery = setup.resource?.idempotency?.redelivery !== undefined;
  store = redelivery ? createSqliteReceiptStore({ path: ':memory:' }) : createFakeStore();
  gateway = await createGateway({
    config: {
      ...base,
      resources: base.resources.map((resource) =>
        resource.id === 'market_report'
          ? { ...resource, paymentMethods: setup.methods ?? ['x402', 'mpp'], ...setup.resource }
          : resource,
      ),
    },
    store,
    paymentProviders: (setup.providers ?? ['x402', 'mpp']).map(provider),
    protocolAdapters: [],
    backend: {
      async call() {
        calls.push('backend');
        return { status: 200, headers: {}, body: { ok: true }, durationMs: 1 };
      },
    },
    logger: NOOP_LOGGER,
  });
  const execute = gateway.pipeline.execute.bind(gateway.pipeline);
  Object.assign(gateway.pipeline, {
    execute: async (request: CanonicalRequest) => {
      requests.push(request);
      return execute(request);
    },
  });
  const { server } = gateway;
  const invoke = (headers: Record<string, string> = {}, body = '{}') =>
    server.inject({
      method: 'POST',
      url: URL_PATH,
      headers: { 'content-type': 'application/json', ...headers },
      payload: body,
    });
  return { gateway, calls, requests, invoke };
}

const failing: Partial<PaymentProvider> = {
  createRequirement: async () => {
    throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'node is down');
  },
};
const refusing = (reason: string): Partial<PaymentProvider> => ({
  verify: async () => ({
    status: 'rejected',
    provider: 'x402',
    amount: '0.01',
    currency: 'USDC',
    rejectionReason: reason,
  }),
});

const decoded = (header: unknown) =>
  JSON.parse(Buffer.from(String(header), 'base64').toString('utf8'));

describe('the 402 of a resource with two rails', () => {
  it.each([
    { methods: ['x402', 'mpp'], type: JSON_TYPE, problem: undefined },
    {
      methods: ['mpp', 'x402'],
      type: PROBLEM_TYPE,
      problem: 'https://paymentauth.org/problems/payment-required',
    },
  ] as const)('carries both challenges for $methods, with a body for the first', async (row) => {
    const { invoke, calls } = await start({ methods: row.methods });

    const res = await invoke();

    expect(res.statusCode).toBe(402);
    expect(decoded(res.headers[PAYMENT_REQUIRED_HEADER])).toEqual(X402_DOCUMENT);
    expect(res.headers['www-authenticate']).toBe(MPP_CHALLENGE);
    expect(res.headers['content-type']).toBe(row.type);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json();
    expect(body.type).toBe(row.problem);
    expect(body.payment.provider).toBe(row.methods[0]);
    expect(body.offers.map((offer: { provider: string }) => offer.provider)).toEqual(row.methods);
    expect(calls).toEqual([]);
  });

  it.each([
    { down: 'x402', sent: 'www-authenticate', absent: PAYMENT_REQUIRED_HEADER, type: PROBLEM_TYPE },
    { down: 'mpp', sent: PAYMENT_REQUIRED_HEADER, absent: 'www-authenticate', type: JSON_TYPE },
  ] as const)('leaves out $down when it cannot build its offer', async (row) => {
    const { invoke } = await start({ rails: { [row.down]: failing } });

    const res = await invoke();

    expect(res.statusCode).toBe(402);
    expect(res.headers[row.sent]).toBeDefined();
    expect(res.headers[row.absent]).toBeUndefined();
    expect(res.headers['content-type']).toBe(row.type);
    expect(res.json()).not.toHaveProperty('offers');
  });
});

describe('an error before the buyer picks a rail', () => {
  it.each([
    { methods: ['x402', 'mpp'], type: JSON_TYPE },
    { methods: ['mpp', 'x402'], type: PROBLEM_TYPE },
  ] as const)('has the format of the first rail in $methods', async ({ methods, type }) => {
    const { invoke } = await start({ methods, rails: { x402: failing, mpp: failing } });

    const res = await invoke();

    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    expect(res.headers['content-type']).toBe(type);
  });

  it('includes an unusable Idempotency-Key on an unpaid request for an MPP resource', async () => {
    const { invoke } = await start({
      methods: ['mpp'],
      resource: { idempotency: { redelivery: { retentionHours: 24, required: false } } },
    });

    const res = await invoke({ 'idempotency-key': 'x'.repeat(256) });

    expect(res.statusCode).toBe(400);
    expect(res.json().details.reason).toBe('payment_identifier_invalid');
  });
});

describe('Accept-Payment', () => {
  it.each([
    ['evm/charge', 'mpp'],
    ['evm/*', 'mpp'],
    ['*/charge', 'mpp'],
    ['*/*', 'mpp'],
    ['tempo/charge, evm/charge;q=0.001', 'mpp'],
    ['evm/charge ; Q=1.000', 'mpp'],
    [' , evm/charge,', 'mpp'],
    // Specificity takes precedence over weight and position
    ['evm/charge;q=0.1, */*;q=0', 'mpp'],
    ['*/*, evm/charge;q=0', 'x402'],
    ['evm/*;q=0, */*;q=1', 'x402'],
    // Weight breaks ties between equally specific ranges
    ['evm/*;q=0, */charge;q=0.5', 'mpp'],
    ['*/charge;q=0.5, evm/*;q=0', 'mpp'],
    // No matching range with a positive weight
    ['evm/charge;q=0', 'x402'],
    ['evm/charge;q=0.000', 'x402'],
    ['tempo/charge', 'x402'],
    ['evm/session', 'x402'],
    // Empty or malformed headers use the resource's order
    ['', 'x402'],
    ['evm', 'x402'],
    ['evm/charge;q=2', 'x402'],
    ['evm/charge;q=0.1234', 'x402'],
    ['evm/charge;level=1', 'x402'],
    ['EVM/charge', 'x402'],
    ['evm/charge, nonsense', 'x402'],
  ] as const)('"%s" puts %s first and removes nothing', async (header, first) => {
    const { invoke } = await start();

    const res = await invoke({ 'accept-payment': header });

    expect(res.statusCode).toBe(402);
    expect(res.json().payment.provider).toBe(first);
    expect(res.json().offers).toHaveLength(2);
    expect(res.json().offers[0]).toEqual(res.json().payment);
    expect(res.headers['content-type']).toBe(first === 'mpp' ? PROBLEM_TYPE : JSON_TYPE);
    expect(res.headers[PAYMENT_REQUIRED_HEADER]).toBeDefined();
    expect(res.headers['www-authenticate']).toBe(MPP_CHALLENGE);
  });

  it('keeps an MPP-first order when the header refuses MPP', async () => {
    const { invoke } = await start({ methods: ['mpp', 'x402'] });

    const res = await invoke({ 'accept-payment': 'evm/charge;q=0' });

    expect(res.json().payment.provider).toBe('mpp');
    expect(res.headers['www-authenticate']).toBe(MPP_CHALLENGE);
  });

  it('changes nothing for a resource with one rail', async () => {
    const { invoke } = await start({ methods: ['x402'] });

    const res = await invoke({ 'accept-payment': 'evm/charge' });

    expect(res.json().payment.provider).toBe('x402');
    expect(res.headers['content-type']).toBe(JSON_TYPE);
    expect(res.headers['www-authenticate']).toBeUndefined();
  });
});

describe('a proof on a resource with two rails', () => {
  it.each([
    { rail: 'x402', methods: ['mpp', 'x402'], receipt: undefined },
    { rail: 'mpp', methods: ['x402', 'mpp'], receipt: 'mpp-receipt' },
  ] as const)('buys through $rail when it is listed second', async ({ rail, methods, receipt }) => {
    const { invoke, calls } = await start({ methods });

    const res = await invoke(PROOFS[rail]);

    expect(res.statusCode).toBe(200);
    expect(res.headers['payment-receipt']).toBe(receipt);
    expect(decoded(res.headers['payment-response']).transaction).toBe(`tx-${rail}`);
    const payload = rail === 'x402' ? 'x402-proof' : 'Payment mpp-credential';
    expect(calls).toEqual([`verify ${rail} ${payload}`, `settle ${rail}`, 'backend']);
  });

  it.each([
    { rail: 'x402', methods: ['mpp', 'x402'], sent: PAYMENT_REQUIRED_HEADER, type: JSON_TYPE },
    { rail: 'mpp', methods: ['x402', 'mpp'], sent: 'www-authenticate', type: PROBLEM_TYPE },
  ] as const)('refuses in the format of $rail, with its challenge alone', async (row) => {
    const { invoke, calls } = await start({
      methods: row.methods,
      rails: { [row.rail]: refusing('insufficient_funds') },
    });

    const res = await invoke(PROOFS[row.rail]);

    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({
      code: 'PAYMENT_INVALID',
      details: { provider: row.rail, reason: 'insufficient_funds' },
    });
    expect(res.headers['content-type']).toBe(row.type);
    const challenges = [PAYMENT_REQUIRED_HEADER, 'www-authenticate'].filter(
      (name) => res.headers[name] !== undefined,
    );
    expect(challenges).toEqual([row.sent]);
    expect(calls).toEqual([]);
  });

  it('takes a body digest for MPP when x402 is listed first', async () => {
    const { invoke, requests } = await start();
    const body = '{ "city": "Oslo" }';

    await invoke({}, body);

    const digest = createHash('sha256').update(body).digest('base64');
    expect(requests[0]?.metadata).toEqual({ contentDigest: `sha-256=:${digest}:` });
  });

  it('takes no body digest when only x402 is listed', async () => {
    const { invoke, requests } = await start({ methods: ['x402'] });

    await invoke({}, '{ "city": "Oslo" }');

    expect(requests[0]).not.toHaveProperty('metadata');
  });
});

describe('a blank PAYMENT-SIGNATURE', () => {
  it.each(['', '  '])(
    'does not count as a second proof beside an MPP credential: "%s"',
    async (blank) => {
      const { invoke, calls } = await start({ methods: ['mpp', 'x402'] });

      const res = await invoke({ ...MPP_PROOF, [PAYMENT_HEADER]: blank });

      expect(res.statusCode).toBe(200);
      expect(calls).toEqual(['verify mpp Payment mpp-credential', 'settle mpp', 'backend']);
    },
  );

  it.each([{ methods: ['mpp', 'x402'] }, { methods: ['x402'] }] as const)(
    'gets the unpaid challenge of $methods, with no reason',
    async ({ methods }) => {
      const { invoke, calls } = await start({ methods });

      const res = await invoke({ [PAYMENT_HEADER]: '' });

      expect(res.statusCode).toBe(402);
      const body = res.json();
      expect([body.code, body.reason]).toEqual(['PAYMENT_REQUIRED', undefined]);
      expect(res.headers[PAYMENT_REQUIRED_HEADER]).toBeDefined();
      expect(calls).toEqual([]);
    },
  );
});

describe('a proof for a rail the resource does not offer', () => {
  it.each([
    { sent: 'mpp', methods: ['x402'], providers: ['x402', 'mpp'] },
    { sent: 'x402', methods: ['mpp'], providers: ['x402', 'mpp'] },
    { sent: 'mpp', methods: ['x402', 'mpp'], providers: ['x402'] },
  ] as const)('gets the challenge and a reason: $sent for $methods on $providers', async (row) => {
    const { invoke, calls } = await start({ methods: row.methods, providers: row.providers });

    const res = await invoke(PROOFS[row.sent]);

    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({
      code: 'PAYMENT_REQUIRED',
      reason: 'payment_method_not_offered',
      payment: { provider: row.methods[0] },
    });
    expect(calls).toEqual([]);
  });

  it('is ignored beside a proof for the offered rail', async () => {
    const { invoke, calls } = await start({ methods: ['x402'] });

    const res = await invoke({ ...X402_PROOF, ...MPP_PROOF });

    expect(res.statusCode).toBe(200);
    expect(calls).toEqual(['verify x402 x402-proof', 'settle x402', 'backend']);
  });
});

// Use a socket to send repeated header fields that `inject` cannot represent
async function invokeRaw(headers: readonly string[]): Promise<{ status: number; body: string }> {
  const { url } = await (gateway as GatewayInstance).listen();
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${url}${URL_PATH}`, {
      method: 'POST',
      agent: false,
      headers: [...headers, 'Content-Type', 'application/json', 'Content-Length', '2'] as never,
    });
    req.on('error', reject);
    req.on(
      'response',
      (res: AsyncIterable<Buffer> & { statusCode?: number; headers: IncomingHttpHeaders }) => {
        (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        })().catch(reject);
      },
    );
    req.end('{}');
  });
}

describe('several payment proofs in one request', () => {
  it.each([
    ['one for each offered rail', ['x402', 'mpp'], { ...X402_PROOF, ...MPP_PROOF }],
    [
      'two MPP credentials joined with a comma',
      ['x402', 'mpp'],
      { authorization: 'Payment first, payment second' },
    ],
    [
      'two MPP credentials on an MPP-only resource',
      ['mpp'],
      { authorization: 'Payment first,Payment second' },
    ],
  ] as const)('are refused with 400: %s', async (_name, methods, headers) => {
    const { invoke, calls, requests } = await start({ methods });

    const res = await invoke(headers);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'INPUT_INVALID',
      details: { reason: 'multiple_payment_credentials' },
    });
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(requests).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('are refused with 400 when Authorization is repeated', async () => {
    const { calls } = await start();

    const res = await invokeRaw([
      'Host',
      'localhost',
      'Authorization',
      'Payment first',
      'Authorization',
      'Payment second',
    ]);

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).details).toEqual({ reason: 'multiple_payment_credentials' });
    expect(calls).toEqual([]);
  });

  it('are not counted for a rail the resource does not offer', async () => {
    const { invoke, calls } = await start({ methods: ['x402'] });

    const res = await invoke({ ...X402_PROOF, authorization: 'Payment first, Payment second' });

    expect(res.statusCode).toBe(200);
    expect(calls).toEqual(['verify x402 x402-proof', 'settle x402', 'backend']);
  });

  it('do not include another scheme in Authorization', async () => {
    const { invoke, calls } = await start();

    const res = await invoke({ ...X402_PROOF, authorization: 'Bearer operator-token' });

    expect(res.statusCode).toBe(200);
    expect(calls[0]).toBe('verify x402 x402-proof');
  });
});

describe('Idempotency-Key on a resource with two rails and redelivery', () => {
  const resource = { idempotency: { redelivery: { retentionHours: 24, required: false } } };

  it('is read for an MPP credential', async () => {
    const { invoke, requests } = await start({ resource });

    const res = await invoke({ ...MPP_PROOF, 'idempotency-key': 'key-1' });

    expect(res.statusCode).toBe(200);
    expect(requests[0]?.retryKey).toBe('key-1');
  });

  it('refuses an unusable key sent with an MPP credential', async () => {
    const { invoke, calls } = await start({ resource });

    const res = await invoke({ ...MPP_PROOF, 'idempotency-key': 'x'.repeat(256) });

    expect(res.statusCode).toBe(400);
    expect(res.json().details.reason).toBe('payment_identifier_invalid');
    expect(calls).toEqual([]);
  });

  it('is left alone for an x402 proof, whose retry key travels in the proof', async () => {
    const { invoke, requests } = await start({ methods: ['mpp', 'x402'], resource });

    const res = await invoke({ ...X402_PROOF, 'idempotency-key': 'x'.repeat(256) });

    expect(res.statusCode).toBe(200);
    expect(requests[0]).not.toHaveProperty('retryKey');
  });
});
