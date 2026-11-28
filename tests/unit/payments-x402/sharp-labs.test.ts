/**
 * Test Sharp Labs score requests, recorded responses, outcome reports and
 * failure handling against a loopback server
 */
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommerceEvent, CommerceResource, Logger } from '../../../src/core';
import type { PaymentScoreInput } from '../../../src/core/execution/pipeline/context';
import { createPaymentProof } from '../../../src/payments/x402/client';
import {
  createX402PaymentProvider,
  type X402PaymentProvider,
  type X402ProviderOptions,
} from '../../../src/payments/x402/provider';
import type { SharpLabsOptions } from '../../../src/payments/x402/sharp-labs';
import { createOutcomeTracker, MAX_TRACKED } from '../../../src/payments/x402/sharp-labs/outcomes';
import {
  json,
  type LoopbackSharp,
  SCORE_ANSWER,
  startLoopbackSharp,
} from '../../fixtures/x402/sharp-labs/loopback';
import outcomeSchema from '../../fixtures/x402/sharp-labs/outcome.schema.json' with {
  type: 'json',
};
import scoreSchema from '../../fixtures/x402/sharp-labs/score-request.schema.json' with {
  type: 'json',
};

const ajv = addFormats(new Ajv2020({ strict: true, allErrors: true }));
const validScore = ajv.compile(scoreSchema);
const validOutcome = ajv.compile(outcomeSchema);

const KEY = 'sk_test_unit_fixture_not_a_real_key';
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x1111111111111111111111111111111111111111';
// Anvil's well-known account 4. LOCAL DEVELOPMENT ONLY - DO NOT FUND
const BUYER_KEY = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';
const BUYER = privateKeyToAccount(BUYER_KEY).address;
// Placeholder for RPC and facilitator URLs in tests that only score payments
const UNUSED = 'http://127.0.0.1:1';
const AT = '2026-01-01T00:00:00.000Z';
const EVENT_AT = '2026-01-01T00:00:05.000Z';
const DECISION = SCORE_ANSWER.decision_id;

const EIP3009_OFFER = {
  network: 'eip155:84532',
  rpcUrl: UNUSED,
  asset: BASE_SEPOLIA_USDC,
  assetName: 'USDC',
  assetVersion: '2',
  assetDecimals: 6,
  payTo: PAY_TO,
} as const;
// Use 18 decimals to test amounts above `Number.MAX_SAFE_INTEGER` in base units
const TOKEN_18 = {
  ...EIP3009_OFFER,
  asset: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
  assetName: 'MockToken',
  assetDecimals: 18,
} as const;

interface Line {
  readonly level: string;
  readonly obj: Record<string, unknown>;
  readonly msg?: string;
}

let sharp: LoopbackSharp;
let lines: Line[];
let providers: X402PaymentProvider[];

const logger: Logger = {
  debug: (obj, msg) => lines.push({ level: 'debug', obj, ...(msg ? { msg } : {}) }),
  info: (obj, msg) => lines.push({ level: 'info', obj, ...(msg ? { msg } : {}) }),
  warn: (obj, msg) => lines.push({ level: 'warn', obj, ...(msg ? { msg } : {}) }),
  error: (obj, msg) => lines.push({ level: 'error', obj, ...(msg ? { msg } : {}) }),
  child: () => logger,
};

beforeEach(async () => {
  sharp = await startLoopbackSharp();
  lines = [];
  providers = [];
});

afterEach(async () => {
  await Promise.all(providers.map((provider) => provider.scorer?.close()));
  await sharp.close();
});

function makeProvider(
  sharpLabs: Partial<SharpLabsOptions> = {},
  overrides: Partial<X402ProviderOptions> = {},
): X402PaymentProvider {
  const provider = createX402PaymentProvider({
    ...EIP3009_OFFER,
    facilitator: { mode: 'remote', url: UNUSED, auth: { type: 'none' } },
    resourceOffers: {
      'token18.report': [TOKEN_18],
      'permit2.report': [{ ...EIP3009_OFFER, assetTransferMethod: 'permit2' }],
      'solana.report': [
        {
          network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
          rpcUrl: UNUSED,
          asset: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
          assetDecimals: 6,
          payTo: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
        },
      ],
    },
    // Use a longer timeout unless the test supplies its own
    sharpLabs: { apiKey: KEY, url: sharp.url, timeoutMs: 5_000, ...sharpLabs },
    logger,
    clock: { now: () => new Date(AT), nowIso: () => AT, monotonicMs: () => 0 },
    ...overrides,
  });
  providers.push(provider);
  return provider;
}

function scorerOf(provider: X402PaymentProvider) {
  const { scorer } = provider;
  if (scorer === undefined) throw new Error('the provider has no scorer');
  return scorer;
}

function resource(id: string, amount: string): CommerceResource {
  return {
    id,
    name: id,
    handler: { type: 'http', method: 'GET', url: 'http://merchant.invalid/report' },
    pricing: { type: 'fixed', amount, currency: 'USD' },
    exposedVia: ['http'],
    paymentMethods: ['x402'],
  };
}

// Sign the EIP-3009 offer for `signedFor`, which defaults to `demo.report`.
// Score against that requirement unless `resourceId` is supplied.
async function paymentFor(
  provider: X402PaymentProvider,
  options: {
    resourceId?: string;
    signedFor?: string;
    amount?: string;
    transactionId?: string;
  } = {},
): Promise<PaymentScoreInput> {
  const amount = options.amount ?? '0.01';
  const context = (id: string) => ({
    requestId: 'req-1',
    resource: resource(id, amount),
    amount,
    currency: 'USD',
    requestedAt: AT,
  });
  const signedFor = await provider.createRequirement(context(options.signedFor ?? 'demo.report'));
  const payload = await createPaymentProof({
    buyerPrivateKey: BUYER_KEY,
    accepts: signedFor.challenge.accepts[0] as Record<string, unknown>,
  });
  // Swap the resource ID after signing: the scorer then looks up the Solana
  // offer without asking the facilitator for a fee payer
  const requirement =
    options.resourceId === undefined
      ? signedFor
      : options.resourceId === 'solana.report'
        ? { ...signedFor, resourceId: options.resourceId }
        : await provider.createRequirement(context(options.resourceId));
  return {
    payment: { method: 'x402', payload },
    requirement,
    verification: { status: 'verified', provider: 'x402', amount, currency: 'USD', payer: BUYER },
    transactionId: options.transactionId ?? 'txn-1',
    requestId: 'req-1',
  };
}

const decoded = (input: PaymentScoreInput) =>
  JSON.parse(Buffer.from(input.payment.payload, 'base64').toString('utf8')) as {
    payload: { authorization: Record<string, string>; signature: string };
  };

const event = (type: CommerceEvent['type'], data?: Record<string, unknown>): CommerceEvent => ({
  id: `evt-${type}`,
  type,
  requestId: 'req-1',
  transactionId: 'txn-1',
  at: EVENT_AT,
  status: 'ok',
  ...(data !== undefined ? { data } : {}),
});

const outcomeKinds = () => sharp.received('/v1/outcomes').map((request) => request.body['kind']);

describe('the score request', () => {
  it("sends an EIP-3009 payment as Sharp's stablecoin request, with the key only in a header", async () => {
    const provider = makeProvider();
    const input = await paymentFor(provider);

    await scorerOf(provider).score(input);

    const [request] = sharp.received('/v2/score');
    const { authorization, signature } = decoded(input).payload;
    expect(request?.body).toEqual({
      rail: 'stablecoin',
      cart: { total: { amount_minor: 10000, currency: 'USDC' } },
      settlement: {
        network: 'eip155:84532',
        asset: BASE_SEPOLIA_USDC,
        recipient: PAY_TO,
        payer: BUYER,
      },
      payment_authorization: { scheme: 'x402-exact', authorization, signature },
      psp_reference: 'txn-1',
    });
    expect(validScore(request?.body), JSON.stringify(validScore.errors)).toBe(true);
    expect(request?.headers).toMatchObject({
      authorization: `Bearer ${KEY}`,
      'content-type': 'application/json',
      'idempotency-key': 'txn-1',
    });
    expect(JSON.stringify(request?.body)).not.toContain(KEY);
  });

  it('reuses one connection for consecutive calls', async () => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);
    // Use a quick response to test socket reuse across completed requests
    sharp.respond('/v2/score', json(503, { error: 'fail_closed' }));

    await scorer.score(await paymentFor(provider, { transactionId: 'txn-1' }));
    await scorer.score(await paymentFor(provider, { transactionId: 'txn-2' }));

    expect(sharp.received('/v2/score')).toHaveLength(2);
    expect(sharp.connections()).toBe(1);
  });

  it('keeps a path prefix starting with // on the configured host', async () => {
    const provider = makeProvider({ url: `${sharp.url}//elsewhere.invalid/` });

    await scorerOf(provider).score(await paymentFor(provider));

    expect(sharp.requests.map((request) => request.path)).toEqual(['//elsewhere.invalid/v2/score']);
  });

  it.each([
    ['a Permit2 offer', { resourceId: 'permit2.report' }],
    ['a Solana offer', { resourceId: 'solana.report' }],
  ])('sends nothing for %s', async (_label, options) => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);

    expect(await scorer.score(await paymentFor(provider, options))).toBeUndefined();
    await scorer.close();
    expect(sharp.requests).toEqual([]);
  });

  it('sends an amount past Number.MAX_SAFE_INTEGER digit for digit, in the score and its reports', async () => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);
    const input = await paymentFor(provider, {
      signedFor: 'token18.report',
      amount: '1.000000000000000001',
    });

    await scorer.score(input);
    scorer.observe(event('payment.settled'));
    await scorer.close();

    expect(decoded(input).payload.authorization['value']).toBe('1000000000000000001');
    const exact = '"amount_minor":1000000000000000001,';
    expect(sharp.received('/v2/score').map((request) => request.raw.includes(exact))).toEqual([
      true,
    ]);
    expect(sharp.received('/v1/outcomes').map((request) => request.raw.includes(exact))).toEqual([
      true,
      true,
    ]);
  });

  it('sends nothing for a payload that is not an EIP-3009 authorization', async () => {
    const provider = makeProvider();
    const input = await paymentFor(provider);
    const scorer = scorerOf(provider);

    const garbled = { ...input, payment: { method: 'x402' as const, payload: 'bm90IGpzb24=' } };
    expect(await scorer.score(garbled)).toBeUndefined();
    expect(sharp.requests).toEqual([]);
  });
});

describe('the recorded entry', () => {
  it("reads the sandbox's answer", async () => {
    const provider = makeProvider();

    expect(await scorerOf(provider).score(await paymentFor(provider))).toEqual({
      outcome: 'scored',
      score: 66,
      decision: 'review',
      decisionId: 'dec_2ad56704d93646b880731415',
      payment: 'verified',
      reasonCodes: ['agent_unregistered', 'edge_verification_absent', 'risk_signal_coverage_thin'],
      failOpen: false,
    });
  });

  it('records a fail-open answer and a blocked agent with a null score', async () => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);

    sharp.respond('/v2/score', json(200, { ...SCORE_ANSWER, fail_open: true }));
    expect(await scorer.score(await paymentFor(provider))).toMatchObject({
      outcome: 'scored',
      failOpen: true,
    });
    sharp.respond('/v2/score', json(200, { ...SCORE_ANSWER, score: null, decision: 'decline' }));
    expect(await scorer.score(await paymentFor(provider))).toMatchObject({
      outcome: 'scored',
      score: null,
      decision: 'decline',
    });
    const { payment: _, ...withoutPayment } = SCORE_ANSWER;
    sharp.respond('/v2/score', json(200, withoutPayment));
    expect(await scorer.score(await paymentFor(provider))).not.toHaveProperty('payment');
  });

  it('caps the reason codes and long strings an answer can store', async () => {
    const provider = makeProvider();
    sharp.respond(
      '/v2/score',
      json(200, {
        ...SCORE_ANSWER,
        decision: 'd'.repeat(100),
        reason_codes: Array.from({ length: 25 }, (_, i) => `${i}`.padEnd(100, 'x')),
        payment: { status: 's'.repeat(100) },
      }),
    );

    const entry = await scorerOf(provider).score(await paymentFor(provider));

    expect(entry).toMatchObject({ decision: 'd'.repeat(64), payment: 's'.repeat(64) });
    const codes = (entry as { reasonCodes: string[] }).reasonCodes;
    expect(codes).toHaveLength(20);
    expect(codes[19]).toBe('19'.padEnd(64, 'x'));
  });

  it.each([
    [
      'a score of the wrong type',
      json(200, { ...SCORE_ANSWER, score: '66' }),
      { reason: 'malformed' },
    ],
    [
      'an answer without decision_id',
      json(200, { ...SCORE_ANSWER, decision_id: undefined }),
      { reason: 'malformed' },
    ],
    [
      'a reason code that is not a string',
      json(200, { ...SCORE_ANSWER, reason_codes: ['ok', 7] }),
      { reason: 'malformed' },
    ],
    [
      'a body that is not JSON',
      (_request, res) => res.writeHead(200).end('<html>'),
      { reason: 'malformed' },
    ],
    [
      'a body over 64 KiB',
      (_request, res) => res.writeHead(200).end(`"${'x'.repeat(70 * 1024)}"`),
      { reason: 'too-large' },
    ],
    [
      'a redirect',
      (_request, res) => res.writeHead(302, { location: '/v1/outcomes' }).end(),
      { reason: 'redirect', status: 302 },
    ],
    [
      'an error status with a code',
      json(503, { error: 'fail_closed', message: 'Scoring is unavailable', details: { a: 1 } }),
      { reason: 'status', status: 503, error: 'fail_closed' },
    ],
    [
      'an error status without a code',
      (_request, res) => res.writeHead(401).end('nope'),
      { reason: 'status', status: 401 },
    ],
    ['no answer within timeoutMs', () => {}, { reason: 'timeout' }],
    [
      'a body that stops before timeoutMs ends',
      (_request, res) => res.writeHead(200).write('{"decision_id":'),
      { reason: 'timeout' },
    ],
    [
      'a connection dropped mid-body',
      (_request, res) => res.writeHead(200).write('{"decision_id":', () => res.destroy()),
      { reason: 'network' },
    ],
  ] satisfies [string, Parameters<LoopbackSharp['respond']>[1], Record<string, unknown>][])(
    'records %s as a failure and reports no outcome',
    async (_label, responder, failure) => {
      // Shorten the deadline only for cases that test a timeout
      const provider = makeProvider(failure.reason === 'timeout' ? { timeoutMs: 100 } : {});
      const scorer = scorerOf(provider);
      sharp.respond('/v2/score', responder);

      expect(await scorer.score(await paymentFor(provider))).toEqual({
        outcome: 'failed',
        ...failure,
      });
      scorer.observe(event('payment.settled'));
      await scorer.close();
      expect(sharp.received('/v1/outcomes')).toEqual([]);
    },
  );

  it('records a refused connection as a network failure', async () => {
    const closed = sharp.url;
    await sharp.close();
    sharp = await startLoopbackSharp();
    const provider = makeProvider({ url: closed });

    expect(await scorerOf(provider).score(await paymentFor(provider))).toEqual({
      outcome: 'failed',
      reason: 'network',
    });
  });
});

describe('outcome reports', () => {
  const expected = (kind: string) => ({
    kind,
    source_event_id: `txn-1:${kind}`,
    occurred_at: kind === 'authorization' ? AT : EVENT_AT,
    decision_id: DECISION,
    psp_reference: 'txn-1',
    amount_minor: 10000,
    currency: 'USDC',
    ...(kind === 'authorization' ? { approved: true } : {}),
  });

  it.each([
    [
      'an upfront payment that settled and delivered',
      [event('payment.verified'), event('payment.settled'), event('resource.delivered')],
      ['authorization', 'settlement'],
    ],
    [
      'an upfront payment whose backend failed after settlement',
      [event('payment.settled'), event('backend.failed')],
      ['authorization', 'settlement', 'paid_not_delivered'],
    ],
    [
      'an authorization-flow payment whose backend failed',
      [event('backend.failed'), event('payment.rejected', { reason: 'backend-failed' })],
      [],
    ],
    [
      'a settlement with an unknown outcome',
      [event('payment.rejected', { reason: 'settlement-uncertain' })],
      ['authorization', 'settlement_uncertain'],
    ],
    ['a refused settlement', [event('payment.rejected', { reason: 'transaction_reverted' })], []],
    ['a payment never settled', [event('payment.verified')], []],
    [
      'events after the flow ended',
      [event('payment.settled'), event('resource.delivered'), event('payment.settled')],
      ['authorization', 'settlement'],
    ],
  ])('%s', async (_label, events, kinds) => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);
    await scorer.score(await paymentFor(provider));

    for (const each of events) scorer.observe(each);
    await scorer.close();

    const reports = sharp.received('/v1/outcomes');
    expect(reports.map((request) => request.body)).toEqual(kinds.map(expected));
    for (const report of reports) {
      expect(validOutcome(report.body), JSON.stringify(validOutcome.errors)).toBe(true);
      expect(report.headers).toMatchObject({
        authorization: `Bearer ${KEY}`,
        'idempotency-key': report.body['source_event_id'],
      });
    }
  });

  it('reports nothing for a payment it did not score', async () => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);

    scorer.observe(event('payment.settled'));
    await scorer.close();

    expect(sharp.requests).toEqual([]);
  });

  it("sends a payment's reports one at a time, in order", async () => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);
    // Record whether the first reply was sent before each report arrived
    let answered = false;
    const arrivals: boolean[] = [];
    let release = () => {};
    sharp.respond('/v1/outcomes', (request, res) => {
      arrivals.push(answered);
      const answer = () => {
        answered = true;
        json(201, { outcomeId: `out_${arrivals.length}` })(request, res);
      };
      if (arrivals.length === 1) release = answer;
      else answer();
    });
    await scorer.score(await paymentFor(provider));
    scorer.observe(event('payment.settled'));

    await vi.waitFor(() => expect(arrivals).toHaveLength(1));
    // Keep the first reply pending long enough to catch an early settlement report
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(arrivals).toHaveLength(1);
    release();
    await scorer.close();

    expect(outcomeKinds()).toEqual(['authorization', 'settlement']);
    expect(arrivals).toEqual([false, true]);
  });

  it('close waits for a hanging outcome endpoint', async () => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);
    sharp.respond('/v1/outcomes', () => {});

    expect(await scorer.score(await paymentFor(provider))).toMatchObject({ outcome: 'scored' });
    scorer.observe(event('payment.settled'));
    await vi.waitFor(() => expect(outcomeKinds()).toEqual(['authorization']));
    let closed = false;
    const closing = scorer.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);

    // Close the connection to finish the report without waiting for the timeout
    await sharp.close();
    await closing;
    expect(closed).toBe(true);
    await expect(scorer.close()).resolves.toBeUndefined();
  });

  it('close also waits for reports queued while closing', async () => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);
    let release = () => {};
    sharp.respond('/v1/outcomes', (request, res) => {
      const answer = () => json(201, { outcomeId: 'out_1' })(request, res);
      if (request.body['kind'] === 'authorization') release = answer;
      else answer();
    });
    await scorer.score(await paymentFor(provider));
    scorer.observe(event('payment.settled'));
    await vi.waitFor(() => expect(outcomeKinds()).toEqual(['authorization']));

    const closing = scorer.close();
    // Simulate a backend failure from an A2A task still running during shutdown
    scorer.observe(event('backend.failed'));
    release();
    await closing;

    expect(outcomeKinds()).toEqual(['authorization', 'settlement', 'paid_not_delivered']);
  });

  it('logs a failing outcome endpoint and changes nothing for the payment', async () => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);
    sharp.respond('/v1/outcomes', json(500, { error: 'internal' }));

    expect(await scorer.score(await paymentFor(provider))).toMatchObject({ outcome: 'scored' });
    expect(() => scorer.observe(event('payment.settled'))).not.toThrow();
    await scorer.close();

    expect(outcomeKinds()).toEqual(['authorization', 'settlement']);
    expect(lines.map(({ level, obj }) => [level, obj['kind'], obj['status']])).toEqual([
      ['warn', 'authorization', 500],
      ['debug', 'settlement', 500],
    ]);
  });

  it(`tracks ${MAX_TRACKED} scored payments, dropping the oldest first`, () => {
    const tracker = createOutcomeTracker();
    const scored = { decisionId: 'dec_1', amountMinor: '1', currency: 'USDC' };
    for (let i = 0; i <= MAX_TRACKED; i += 1) tracker.scored(`txn-${i}`, scored, AT);

    const settled = (id: string) =>
      tracker
        .observe({ ...event('payment.settled'), transactionId: id })
        .map((report) => report.kind);
    expect(settled('txn-0')).toEqual([]);
    expect(settled('txn-1')).toEqual(['authorization', 'settlement']);
    expect(settled(`txn-${MAX_TRACKED}`)).toEqual(['authorization', 'settlement']);
  });
});

describe('logs', () => {
  it('warns when a failure starts or changes and logs repeats at debug, never the key or signature', async () => {
    const provider = makeProvider();
    const scorer = scorerOf(provider);
    const fail = json(503, { error: 'fail_closed' });
    const answers = [
      fail,
      fail,
      json(200, SCORE_ANSWER),
      fail,
      json(401, { error: 'invalid_key' }),
    ];
    const inputs: PaymentScoreInput[] = [];

    for (const [i, answer] of answers.entries()) {
      sharp.respond('/v2/score', answer);
      const input = await paymentFor(provider, { transactionId: `txn-${i}` });
      inputs.push(input);
      await scorer.score(input);
    }
    await scorer.close();

    const scoreLines = lines.filter(({ msg }) => msg?.includes('score failed'));
    expect(scoreLines.map(({ level, obj }) => [level, obj['status'], obj['error']])).toEqual([
      ['warn', 503, 'fail_closed'],
      ['debug', 503, 'fail_closed'],
      ['warn', 503, 'fail_closed'],
      ['warn', 401, 'invalid_key'],
    ]);
    expect(scoreLines[0]?.obj).toMatchObject({ origin: sharp.url, transactionId: 'txn-0' });
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain(KEY);
    for (const input of inputs) expect(logged).not.toContain(decoded(input).payload.signature);
  });
});

describe('options', () => {
  it('publishes the sharp-labs capability and a scorer only when enabled', () => {
    const enabled = makeProvider();
    const disabled = createX402PaymentProvider({
      ...EIP3009_OFFER,
      facilitator: { mode: 'remote', url: UNUSED, auth: { type: 'none' } },
    });

    expect(enabled.descriptor.capabilities).toContain('sharp-labs');
    expect(enabled.scorer?.name).toBe('sharp-labs');
    expect(disabled.descriptor.capabilities).not.toContain('sharp-labs');
    expect(disabled.scorer).toBeUndefined();
  });

  it.each([
    ['a blank key', { apiKey: '  ' }, {}],
    ['a key with a line break', { apiKey: `${KEY}\n` }, {}],
    ['plain HTTP to a public host', { url: 'http://sharp.example.com' }, {}],
    ['a query string', { url: 'https://proxy.example.com/tenant-secret?token=abc' }, {}],
    ['another scheme', { url: 'ftp://proxy.example.com/tenant-secret' }, {}],
    ['an unparseable URL', { url: 'not a url' }, {}],
    ['a timeout of 0', { timeoutMs: 0 }, {}],
    ['a fractional timeout', { timeoutMs: 1.5 }, {}],
    ['a timeout at maxTimeoutSeconds', { timeoutMs: 30_000 }, { maxTimeoutSeconds: 30 }],
    ['no EIP-3009 offer', {}, { assetTransferMethod: 'permit2', resourceOffers: {} }],
  ] satisfies [string, Partial<SharpLabsOptions>, Partial<X402ProviderOptions>][])(
    'refuses %s with CONFIG_INVALID, without the key or URL path',
    (_label, sharpLabs, overrides) => {
      const refusal = (() => {
        try {
          makeProvider(sharpLabs, overrides);
        } catch (error) {
          return error as { code: string; message: string };
        }
        return expect.unreachable('expected a refusal') as never;
      })();

      expect(refusal.code).toBe('CONFIG_INVALID');
      expect(refusal.message).toMatch(/^x402 provider: sharpLabs\b/);
      expect(refusal.message).not.toContain(KEY);
      expect(refusal.message).not.toContain('tenant-secret');
    },
  );

  it('refuses a mainnet rail, where Sharp Labs scores no payment', () => {
    expect(() =>
      makeProvider(
        { url: 'https://sharp.example' },
        {
          network: 'eip155:8453',
          rpcUrl: 'https://base-mainnet.example',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          assetName: 'USD Coin',
          facilitator: {
            mode: 'remote',
            url: 'https://facilitator.example',
            auth: { type: 'none' },
          },
          allowMainnet: true,
          allowUnauthenticatedFacilitator: true,
          resourceOffers: {},
        },
      ),
    ).toThrow(/^x402 provider: sharpLabs is set on a mainnet x402 rail/);
  });

  it('accepts a timeout just below maxTimeoutSeconds', () => {
    expect(() => makeProvider({ timeoutMs: 29_999 }, { maxTimeoutSeconds: 30 })).not.toThrow();
  });
});
