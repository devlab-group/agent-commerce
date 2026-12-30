// Use a fake gateway to check what `agent-commerce test-purchase` rejects
// locally, which offers it signs and how it reports each outcome
import { describe, expect, it } from 'vitest';
import {
  BUYER_KEY_VARIABLE,
  runTestPurchase,
  type TestPurchaseOptions,
} from '../../../src/cli/commands/test-purchase';
import type { GatewayConfig } from '../../../src/cli/lib/config-client';
import type { FetchLike } from '../../../src/cli/lib/http';
import type { CommerceResource } from '../../../src/core';
import { createCapturingIo, fetchFailed, jsonResponse, makeGatewayConfig } from './fixtures';

// Anvil account #2. LOCAL DEVELOPMENT ONLY - DO NOT FUND
const BUYER_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const BUYER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TX = `0x${'ab'.repeat(32)}`;
const GATEWAY = 'http://127.0.0.1:8080';
const INVOKE = `${GATEWAY}/api/resources/report/invoke`;
const RECEIPTS = `${GATEWAY}/api/receipts?limit=500`;
const NOTHING_SENT = 'Nothing was sent or charged.';
const NOT_CHARGED = 'Nothing was charged';
const MAYBE_CHARGED = 'may have been charged';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
const decode = (value: string | null) =>
  JSON.parse(Buffer.from(String(value), 'base64').toString('utf8'));

const RESOURCE: CommerceResource = {
  id: 'report',
  name: 'Report',
  handler: { type: 'http', method: 'POST', url: 'http://merchant.invalid/report' },
  pricing: { type: 'fixed', amount: '0.05', currency: 'USD' },
  exposedVia: ['http'],
  paymentMethods: ['x402'],
};

const OFFER = {
  network: 'eip155:84532',
  rpcUrl: 'http://rpc.invalid',
  asset: USDC,
  assetName: 'USDC',
  assetVersion: '2',
  assetDecimals: 6,
  payTo: PAY_TO,
} as const;
const MAINNET_OFFER = {
  ...OFFER,
  network: 'eip155:8453',
  asset: USDC_BASE,
  assetName: 'USD Coin',
} as const;

type Offer = NonNullable<NonNullable<GatewayConfig['payments']['x402']>['options']>[number];

function config(
  resource: Partial<CommerceResource> = {},
  options: readonly Offer[] = [OFFER],
  adminToken: string | undefined = 'admin-token',
): GatewayConfig {
  return makeGatewayConfig({
    server: {
      port: 8080,
      host: '0.0.0.0',
      allowedOrigins: [],
      ...(adminToken !== undefined ? { adminToken } : {}),
    },
    resources: [{ ...RESOURCE, ...resource }],
    payments: {
      x402: {
        ...(options[0] as Offer),
        enabled: true,
        maxTimeoutSeconds: 60,
        facilitator: {
          mode: 'remote',
          url: 'http://facilitator.invalid',
          auth: { type: 'none' },
        },
        options,
      },
    },
  });
}

const liveOffer = (offer: Offer = OFFER, overrides: Record<string, unknown> = {}) => ({
  scheme: 'exact',
  network: offer.network,
  amount: '50000',
  asset: offer.asset,
  payTo: offer.payTo,
  maxTimeoutSeconds: 60,
  extra: { name: offer.assetName, version: offer.assetVersion },
  ...overrides,
});

const challenge = (accepts: unknown[] = [liveOffer()], extra: Record<string, unknown> = {}) =>
  new Response('{}', {
    status: 402,
    headers: { 'payment-required': encode({ x402Version: 2, accepts, ...extra }) },
  });

const settled = (body = '{"report":"ok"}', status = 200) =>
  new Response(body, {
    status,
    headers: {
      'content-type': 'application/json',
      'payment-response': encode({ success: true, transaction: TX, network: OFFER.network }),
    },
  });

const refusal = (
  status: number,
  code: string,
  headers: Record<string, string> = {},
  details?: Record<string, unknown>,
) =>
  new Response(
    JSON.stringify({ status: 'error', code, message: `${code} text`, retryable: false, details }),
    {
      status,
      headers,
    },
  );

const invalidProof = (reason: string) => refusal(402, 'PAYMENT_INVALID', {}, { reason });

const receipts = (payment: Record<string, unknown> = {}, resourceId = 'report') =>
  jsonResponse({
    receipts: [
      {
        id: 'receipt_1',
        resourceId,
        payment: { status: 'settled', externalReference: TX, ...payment },
      },
    ],
  });

interface Call {
  readonly url: string;
  readonly headers: Headers;
  readonly init: RequestInit;
}

// Return the responses in order and fail on any extra request
function gateway(...answers: (Response | (() => never))[]): {
  calls: Call[];
  fetchImpl: FetchLike;
} {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, headers: new Headers(init.headers), init });
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`unexpected request to ${url}`);
    return typeof answer === 'function' ? answer() : answer;
  }) as unknown as FetchLike;
  return { calls, fetchImpl };
}

async function run(
  fake: ReturnType<typeof gateway>,
  options: Partial<TestPurchaseOptions> = {},
  loaded: GatewayConfig = config(),
  env: NodeJS.ProcessEnv = { [BUYER_KEY_VARIABLE]: BUYER_KEY },
) {
  const io = createCapturingIo();
  const code = await runTestPurchase(
    { resourceId: 'report', maxAmount: '0.05', json: true, ...options },
    io,
    { loadConfig: async () => loaded, fetchImpl: fake.fetchImpl, env },
  );
  const out = io.out.join('\n');
  const err = io.err.join('\n');
  // Check both output streams for the buyer's key, even on failure
  expect(out + err).not.toContain(BUYER_KEY.slice(2));
  const report = out === '' ? undefined : JSON.parse(out);
  const checks = Object.fromEntries(
    ((report?.checks ?? []) as { name: string; status: string; detail: string }[]).map((check) => [
      check.name,
      check,
    ]),
  );
  const statuses = Object.fromEntries(Object.values(checks).map((c) => [c.name, c.status]));
  return { code, err, report, checks, statuses };
}

describe('test-purchase refuses before sending anything', () => {
  const free = { pricing: { type: 'free' } } as const;
  const solana = { ...OFFER, network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' };
  it.each<[string, Partial<TestPurchaseOptions>, GatewayConfig, string]>([
    ['an unknown resource', { resourceId: 'nope' }, config(), 'no resource "nope". It has: report'],
    ['a resource not on HTTP', {}, config({ exposedVia: ['mcp'] }), 'not exposed over HTTP'],
    ['a free resource', {}, config(free), 'is free'],
    ['one that needs a mandate', {}, config({ authorization: { required: ['ap2'] } }), 'mandate'],
    ['one without x402', {}, config({ paymentMethods: ['mpp'] }), 'no x402 EIP-3009 offer'],
    ['a Permit2 offer', {}, config({}, [{ ...OFFER, assetTransferMethod: 'permit2' }]), 'EIP-3009'],
    ['a Solana offer', {}, config({}, [solana]), 'no x402 EIP-3009 offer'],
    ['a network it does not offer', { network: 'eip155:1' }, config(), 'offer on eip155:1'],
    ['mainnet without the flag', {}, config({}, [MAINNET_OFFER]), 'Pass --allow-mainnet'],
    ['a price over the cap', { maxAmount: '0.049999' }, config(), 'more than --max-amount'],
    [
      'a cap that is not a decimal',
      { maxAmount: '5e-2' },
      config(),
      '--max-amount must be a decimal',
    ],
    ['input that is not JSON', { input: '{city' }, config(), '--input must be a JSON object'],
    ['input that is not an object', { input: '["a"]' }, config(), '--input must be a JSON object'],
  ])('%s', async (_name, options, loaded, message) => {
    const fake = gateway();

    const result = await run(fake, options, loaded);

    expect(result.code).toBe(1);
    expect(result.err).toContain(message);
    expect(result.err).toContain(NOTHING_SENT);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ['no key', undefined],
    ['a key without its prefix', BUYER_KEY.slice(2)],
    ['a truncated key', BUYER_KEY.slice(0, -1)],
  ])('%s, without echoing it', async (_name, key) => {
    const fake = gateway();

    const result = await run(fake, {}, config(), { [BUYER_KEY_VARIABLE]: key });

    expect(result.code).toBe(1);
    expect(result.err).toContain(`set ${BUYER_KEY_VARIABLE}`);
    if (key !== undefined) expect(result.err).not.toContain(key.slice(4, 40));
    expect(fake.calls).toEqual([]);
  });

  it('a resource whose own offers are on mainnet, whatever the rail default', async () => {
    const loaded = config();
    const x402 = loaded.payments.x402 as NonNullable<GatewayConfig['payments']['x402']>;
    const fake = gateway();

    const result = await run(
      fake,
      {},
      {
        ...loaded,
        payments: { x402: { ...x402, resourceOptions: { report: [MAINNET_OFFER] } } },
      },
    );

    expect(result.err).toContain('Base (eip155:8453) is a mainnet');
    expect(fake.calls).toEqual([]);
  });
});

describe('test-purchase buys', () => {
  it('signs the configured offer once and checks every step', async () => {
    const fake = gateway(challenge(), settled(), receipts());

    const result = await run(fake, { input: '{"city":"Berlin"}' });

    expect(result.code).toBe(0);
    expect(result.statuses).toEqual({
      Challenge: 'PASS',
      Payment: 'PASS',
      Response: 'PASS',
      Receipt: 'PASS',
    });
    expect(result.report.purchase).toEqual({
      resourceId: 'report',
      network: 'eip155:84532',
      asset: USDC,
      payTo: PAY_TO,
      amountBaseUnits: '50000',
      transaction: TX,
    });
    expect(result.checks['Receipt']?.detail).toContain('receipt_1');

    expect(fake.calls.map((call) => call.url)).toEqual([INVOKE, INVOKE, RECEIPTS]);
    const [unpaid, paid, ledger] = fake.calls as [Call, Call, Call];
    expect(unpaid.headers.get('payment-signature')).toBeNull();
    expect(unpaid.init.body).toBe('{"city":"Berlin"}');
    expect(paid.init.body).toBe('{"city":"Berlin"}');
    expect(decode(paid.headers.get('payment-signature')).payload.authorization).toMatchObject({
      from: BUYER,
      to: PAY_TO,
      value: '50000',
    });
    // Only the receipt request carries the admin token. No request follows redirects
    expect(unpaid.headers.get('authorization')).toBeNull();
    expect(paid.headers.get('authorization')).toBeNull();
    expect(ledger.headers.get('authorization')).toBe('Bearer admin-token');
    expect(fake.calls.map((call) => call.init.redirect)).toEqual(['manual', 'manual', 'manual']);
  });

  it('pays on mainnet with --allow-mainnet', async () => {
    const fake = gateway(challenge([liveOffer(MAINNET_OFFER)]), settled(), receipts());

    const result = await run(fake, { allowMainnet: true }, config({}, [MAINNET_OFFER]));

    expect(result.code).toBe(0);
    expect(result.report.purchase.network).toBe('eip155:8453');
  });

  it('pays the offer --network names', async () => {
    const sepolia = { ...OFFER, network: 'eip155:421614', payTo: OTHER };
    const fake = gateway(challenge([liveOffer(), liveOffer(sepolia)]), settled(), receipts());

    const result = await run(fake, { network: 'eip155:421614' }, config({}, [OFFER, sepolia]));

    expect(result.code).toBe(0);
    const proof = decode((fake.calls[1] as Call).headers.get('payment-signature'));
    expect(proof.accepted.network).toBe('eip155:421614');
    expect(proof.payload.authorization.to).toBe(OTHER);
  });

  it('echoes the extensions and adds a retry id', async () => {
    const extensions = {
      'payment-identifier': { info: { required: true }, schema: {} },
      other: { info: { a: 1 } },
    };
    const fake = gateway(challenge([liveOffer()], { extensions }), settled(), receipts());

    await run(fake);

    const proof = decode((fake.calls[1] as Call).headers.get('payment-signature'));
    expect(proof.extensions.other).toEqual({ info: { a: 1 } });
    expect(proof.extensions['payment-identifier'].info).toEqual({
      required: true,
      id: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
    });
  });
});

describe('test-purchase signs nothing when the challenge is wrong', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a higher price', { amount: '50001' }],
    ['a lower price', { amount: '49999' }],
    ['another recipient', { payTo: OTHER }],
    ['another token', { asset: OTHER }],
    ['another network', { network: 'eip155:8453' }],
    ['another scheme', { scheme: 'upto' }],
    ['Permit2', { extra: { assetTransferMethod: 'permit2' } }],
  ])('%s', async (_name, overrides) => {
    const fake = gateway(challenge([liveOffer(OFFER, overrides)]));

    const result = await run(fake);

    expect(result.code).toBe(1);
    expect(result.statuses).toEqual({ Challenge: 'FAIL' });
    expect(result.checks['Challenge']?.detail).toContain(
      'none of the 1 x402 offer(s) matches config',
    );
    expect(fake.calls).toHaveLength(1);
  });

  it.each<[string, () => Response | (() => never), string]>([
    ['a paid resource served for free', () => jsonResponse({ report: 'ok' }), 'without payment'],
    ['rejected input', () => refusal(400, 'INPUT_INVALID'), 'INPUT_INVALID text'],
    ['a 402 without a challenge', () => new Response('{}', { status: 402 }), 'none of the 0'],
    ['a redirect', () => new Response('', { status: 307 }), 'got 307'],
    [
      'an unreachable gateway',
      () => () => {
        throw fetchFailed('ECONNREFUSED', 'connect ECONNREFUSED');
      },
      'ECONNREFUSED',
    ],
  ])('%s', async (_name, answer, message) => {
    const fake = gateway(answer());

    const result = await run(fake);

    expect(result.code).toBe(1);
    expect(result.statuses).toEqual({ Challenge: 'FAIL' });
    expect(result.checks['Challenge']?.detail).toContain(message);
    expect(fake.calls).toHaveLength(1);
  });
});

describe('test-purchase reports whether an unconfirmed payment may have charged', () => {
  it.each<[string, () => Response | (() => never), string, string]>([
    [
      'a refused proof',
      () => invalidProof('invalid_exact_evm_insufficient_balance'),
      'PAYMENT_INVALID text',
      NOT_CHARGED,
    ],
    ['a refusal without a reason', () => refusal(402, 'PAYMENT_INVALID'), 'HTTP 402', NOT_CHARGED],
    ['a replayed payment', () => refusal(409, 'PAYMENT_REPLAYED'), 'HTTP 409', MAYBE_CHARGED],
    [
      'a spent nonce',
      () => invalidProof('invalid_exact_evm_nonce_already_used'),
      'HTTP 402',
      MAYBE_CHARGED,
    ],
    [
      'an unexplained simulation failure',
      () => invalidProof('invalid_exact_evm_transaction_simulation_failed'),
      'HTTP 402',
      MAYBE_CHARGED,
    ],
    [
      'an expired authorization',
      () => invalidProof('invalid_exact_evm_payload_authorization_valid_before'),
      'HTTP 402',
      MAYBE_CHARGED,
    ],
    ['a backend error', () => refusal(502, 'BACKEND_ERROR'), 'BACKEND_ERROR', NOT_CHARGED],
    ['a backend timeout', () => refusal(504, 'BACKEND_TIMEOUT'), 'BACKEND_TIMEOUT', NOT_CHARGED],
    [
      'an uncertain settlement',
      () =>
        refusal(502, 'PAYMENT_SETTLEMENT_FAILED', {
          'payment-response': encode({
            success: false,
            errorReason: 'settlement_pending',
            transaction: TX,
          }),
        }),
      'PAYMENT_SETTLEMENT_FAILED',
      MAYBE_CHARGED,
    ],
    ['an internal error', () => refusal(500, 'INTERNAL_ERROR'), 'INTERNAL_ERROR', MAYBE_CHARGED],
    [
      'a proxy error page',
      () => new Response('<html>', { status: 502 }),
      'HTTP 502',
      MAYBE_CHARGED,
    ],
    ['a proxy refusal', () => new Response('<html>', { status: 408 }), 'HTTP 408', MAYBE_CHARGED],
    ['no settlement header', () => jsonResponse({ report: 'ok' }), 'HTTP 200', MAYBE_CHARGED],
    [
      'a dropped connection',
      () => () => {
        throw fetchFailed('ECONNRESET', 'read ECONNRESET');
      },
      'ECONNRESET',
      MAYBE_CHARGED,
    ],
  ])('%s', async (_name, answer, message, verdict) => {
    const fake = gateway(challenge(), answer());

    const result = await run(fake);

    expect(result.code).toBe(1);
    expect(result.statuses).toEqual({ Challenge: 'PASS', Payment: 'FAIL' });
    expect(result.checks['Payment']?.detail).toContain(message);
    expect(result.checks['Payment']?.detail).toContain(verdict);
    expect(result.checks['Payment']?.detail).not.toContain(
      verdict === NOT_CHARGED ? MAYBE_CHARGED : NOT_CHARGED,
    );
    expect(result.report.purchase.transaction).toBeUndefined();
    // An uncertain result must never trigger another payment
    expect(fake.calls).toHaveLength(2);
  });

  // Check the attempt first because `reconcile` skips those marked `settled`
  it('sends the user to the payment attempts before reconcile', async () => {
    const lost = () => {
      throw fetchFailed('ECONNRESET', 'read ECONNRESET');
    };

    const result = await run(gateway(challenge(), lost));

    expect(result.checks['Payment']?.detail).toMatch(
      /GET \/api\/payment-attempts.*settled.*agent-commerce reconcile/,
    );
  });
});

describe('test-purchase after settlement', () => {
  it('fails the response when the buyer paid and got nothing', async () => {
    const failed = JSON.stringify({ status: 'error', code: 'BACKEND_ERROR', message: 'boom' });
    const fake = gateway(challenge(), settled(failed, 502), receipts());

    const result = await run(fake);

    expect(result.code).toBe(1);
    expect(result.statuses).toMatchObject({ Payment: 'PASS', Response: 'FAIL', Receipt: 'PASS' });
    expect(result.checks['Response']?.detail).toContain('paid without receiving the resource');
    expect(result.report.purchase.transaction).toBe(TX);
  });

  it('keeps the settlement when the body breaks off', async () => {
    const broken = settled();
    Object.defineProperty(broken, 'text', { value: () => Promise.reject(new Error('terminated')) });
    const fake = gateway(challenge(), broken, receipts());

    const result = await run(fake);

    expect(result.code).toBe(1);
    expect(result.statuses).toMatchObject({ Payment: 'PASS', Response: 'FAIL' });
  });

  it.each<[string, () => Response]>([
    ['another transaction', () => receipts({ externalReference: `0x${'cd'.repeat(32)}` })],
    ['another resource', () => receipts({}, 'other')],
    ['an unsettled payment', () => receipts({ status: 'rejected' })],
    ['no receipts', () => jsonResponse({ receipts: [] })],
  ])('fails when the ledger holds %s', async (_name, ledger) => {
    const result = await run(gateway(challenge(), settled(), ledger()));

    expect(result.code).toBe(1);
    expect(result.statuses).toMatchObject({ Payment: 'PASS', Response: 'PASS', Receipt: 'FAIL' });
  });

  it('warns, and still passes, when the ledger cannot be read', async () => {
    const result = await run(gateway(challenge(), settled(), new Response('', { status: 401 })));

    expect(result.code).toBe(0);
    expect(result.checks['Receipt']).toMatchObject({
      status: 'WARN',
      detail: 'not checked: GET /api/receipts answered HTTP 401',
    });
  });

  it('warns without an admin token and asks for no receipts', async () => {
    const loaded = config();
    const { adminToken: _, ...server } = loaded.server;
    const fake = gateway(challenge(), settled());

    const result = await run(fake, {}, { ...loaded, server });

    expect(result.code).toBe(0);
    expect(result.checks['Receipt']?.detail).toContain('set server.adminToken');
    expect(fake.calls).toHaveLength(2);
  });

  it('never sends the admin token over plain HTTP to a public host', async () => {
    const fake = gateway(challenge(), settled());

    const result = await run(fake, { gatewayUrl: 'http://gateway.example.com' });

    expect(result.code).toBe(0);
    expect(result.checks['Receipt']?.status).toBe('WARN');
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls.every((call) => call.headers.get('authorization') === null)).toBe(true);
  });

  it('sends it over HTTPS', async () => {
    const fake = gateway(challenge(), settled(), receipts());

    const result = await run(fake, { gatewayUrl: 'https://gateway.example.com' });

    expect(result.checks['Receipt']?.status).toBe('PASS');
    expect((fake.calls[2] as Call).url).toMatch(/^https:/);
  });
});
