/**
 * Test Sharp Labs scoring for paid HTTP, MCP and A2A calls with Base Sepolia
 * configuration. Cover scoring failures, replays, redelivery and outcome
 * reports. The gateway writes events to SQLite and uses an injected backend,
 * a mocked facilitator client and a loopback Sharp Labs stub.
 */
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config';
import {
  type BackendExecutor,
  type CommerceEvent,
  type Logger,
  PAYMENT_HEADER,
  PAYMENT_INPUT_FIELD,
  PAYMENT_REQUIRED_HEADER,
} from '../../src/core';
import { createGateway, type GatewayInstance } from '../../src/gateway';
import { createConfiguredPaymentProviders } from '../../src/gateway/payment-providers';
import { createPaymentProof } from '../../src/payments/x402/client';
import { createA2aAdapter } from '../../src/protocols/a2a';
import type { A2aTask } from '../../src/protocols/a2a/types';
import { A2A_X402_EXTENSION_URI } from '../../src/protocols/a2a/x402-extension';
import { createMcpAdapter } from '../../src/protocols/mcp';
import { createSqliteReceiptStore, type SqliteReceiptStore } from '../../src/storage/receipts';
import {
  json,
  type LoopbackSharp,
  type Responder,
  SCORE_ANSWER,
  startLoopbackSharp,
} from '../fixtures/x402/sharp-labs/loopback';
import outcomeSchema from '../fixtures/x402/sharp-labs/outcome.schema.json' with { type: 'json' };
import scoreSchema from '../fixtures/x402/sharp-labs/score-request.schema.json' with {
  type: 'json',
};

process.env['NODE_ENV'] = 'test';

const facilitator = vi.hoisted(() => ({ verify: vi.fn(), settle: vi.fn() }));
vi.mock('@x402/core/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@x402/core/http')>()),
  HTTPFacilitatorClient: class {
    verify(...args: unknown[]) {
      return facilitator.verify(...args);
    }
    settle(...args: unknown[]) {
      return facilitator.settle(...args);
    }
  },
}));

const ajv = addFormats(new Ajv2020({ strict: true, allErrors: true }));
const validScore = ajv.compile(scoreSchema);
const validOutcome = ajv.compile(outcomeSchema);

const NETWORK = 'eip155:84532';
const KEY = 'sk_test_integration_fixture_not_a_real_key';
const TX = `0x${'ab'.repeat(32)}`;
const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
const BUYER_KEY = generatePrivateKey();
const buyer = privateKeyToAccount(BUYER_KEY);
const REPORT = 'report';
const REDELIVERED = 'report_redelivered';

interface SignedPayload {
  readonly payload: { readonly authorization: { readonly from: string } };
}

interface Line {
  readonly level: string;
  readonly obj: Record<string, unknown>;
  readonly msg?: string;
}

let sharp: LoopbackSharp;
let gateway: GatewayInstance;
let store: SqliteReceiptStore;
let lines: Line[];
let backendFails: boolean;
let backendCalls: number;

const logger: Logger = {
  debug: (obj, msg) => lines.push({ level: 'debug', obj, ...(msg ? { msg } : {}) }),
  info: (obj, msg) => lines.push({ level: 'info', obj, ...(msg ? { msg } : {}) }),
  warn: (obj, msg) => lines.push({ level: 'warn', obj, ...(msg ? { msg } : {}) }),
  error: (obj, msg) => lines.push({ level: 'error', obj, ...(msg ? { msg } : {}) }),
  child: () => logger,
};

const backend: BackendExecutor = {
  async call() {
    backendCalls += 1;
    if (backendFails) throw new Error('merchant down');
    return { status: 200, body: { report: 'ok' }, headers: {}, durationMs: 1 };
  },
};

beforeEach(async () => {
  lines = [];
  backendFails = false;
  backendCalls = 0;
  const payerOf = (payload: SignedPayload) => payload.payload.authorization.from;
  facilitator.verify.mockReset().mockImplementation(async (payload: SignedPayload) => ({
    isValid: true,
    payer: payerOf(payload),
  }));
  facilitator.settle.mockReset().mockImplementation(async (payload: SignedPayload) => ({
    success: true,
    transaction: TX,
    network: NETWORK,
    payer: payerOf(payload),
  }));
  sharp = await startLoopbackSharp();
});

afterEach(async () => {
  await gateway?.close().catch(() => {});
  await store?.close();
  await sharp.close();
});

interface StartOptions {
  // Allow extra time by default so slow runners are less likely to trigger timeouts
  readonly timeoutMs?: number;
  readonly paymentFlow?: 'authorization' | 'upfront';
}

async function start(options: StartOptions = {}): Promise<void> {
  const resource = (extra: Record<string, unknown> = {}) => ({
    name: 'Report',
    input: { type: 'object', properties: {}, additionalProperties: false },
    backend: { type: 'http', method: 'GET', url: 'http://merchant.invalid/report' },
    pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
    expose: ['http', 'mcp', 'a2a'],
    payments: ['x402'],
    ...extra,
  });
  const config = parseConfig(
    {
      version: 1,
      merchant: { id: 'sharp-test', name: 'Sharp test', publicBaseUrl: 'http://localhost:8080' },
      server: { port: 0, host: '127.0.0.1' },
      storage: { receipts: { driver: 'sqlite', path: ':memory:' } },
      protocols: {
        http: { enabled: true },
        mcp: { enabled: true, mountPath: '/mcp' },
        a2a: { enabled: true, mountPath: '/a2a' },
      },
      resources: {
        [REPORT]: resource(),
        [REDELIVERED]: resource({ idempotency: { redelivery: { retentionHours: 24 } } }),
      },
      payments: {
        x402: {
          enabled: true,
          network: NETWORK,
          // Use a placeholder RPC URL because the facilitator mock handles verification and settlement
          rpcUrl: 'https://base-sepolia.invalid',
          payTo: PAY_TO,
          maxTimeoutSeconds: 120,
          facilitator: {
            mode: 'remote',
            url: 'https://facilitator.example',
            auth: { type: 'none' },
          },
          ...(options.paymentFlow !== undefined ? { paymentFlow: options.paymentFlow } : {}),
        },
      },
      integrations: {
        sharpLabs: {
          enabled: true,
          apiKey: KEY,
          url: sharp.url,
          timeoutMs: options.timeoutMs ?? 5_000,
        },
      },
    },
    {},
  );
  store = createSqliteReceiptStore({ path: ':memory:' });
  gateway = await createGateway({
    config,
    store,
    paymentProviders: await createConfiguredPaymentProviders(
      config.payments,
      logger,
      config.integrations,
    ),
    protocolAdapters: [createMcpAdapter(), createA2aAdapter()],
    backend,
    logger,
  });
}

// Drain pending outcome reports before checking them
async function finish(): Promise<void> {
  await gateway.close();
}

function invoke(resourceId: string, headers: Record<string, string> = {}) {
  return gateway.server.inject({
    method: 'POST',
    url: `/api/resources/${resourceId}/invoke`,
    headers: { 'content-type': 'application/json', ...headers },
    payload: '{}',
  });
}

function decode(value: unknown): Record<string, unknown> {
  return JSON.parse(Buffer.from(String(value), 'base64').toString('utf8'));
}

// Sign the HTTP challenge with the supplied redelivery ID when the challenge supports it
async function proofFor(resourceId: string, id?: string): Promise<string> {
  const required = decode((await invoke(resourceId)).headers[PAYMENT_REQUIRED_HEADER]);
  const accepts = (required['accepts'] as Record<string, unknown>[])[0] as Record<string, unknown>;
  const declared = (required['extensions'] as Record<string, { info: object }> | undefined)?.[
    'payment-identifier'
  ];
  return createPaymentProof({
    buyerPrivateKey: BUYER_KEY,
    accepts,
    ...(id !== undefined && declared !== undefined
      ? { extensions: { 'payment-identifier': { ...declared, info: { ...declared.info, id } } } }
      : {}),
  });
}

async function callMcp(args: Record<string, unknown>): Promise<{ isError?: boolean }> {
  const res = await gateway.server.inject({
    method: 'POST',
    url: '/mcp',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: REPORT, arguments: args },
    },
  });
  const raw = res.body.startsWith('event:')
    ? (res.body.split('\n').find((line) => line.startsWith('data:')) ?? '').slice(5)
    : res.body;
  return (JSON.parse(raw) as { result: { isError?: boolean } }).result;
}

async function sendA2a(message: Record<string, unknown>): Promise<A2aTask> {
  const res = await gateway.server.inject({
    method: 'POST',
    url: '/a2a',
    headers: {
      'content-type': 'application/json',
      'a2a-version': '1.0',
      'a2a-extensions': A2A_X402_EXTENSION_URI,
    },
    payload: JSON.stringify({
      jsonrpc: '2.0',
      id: 'req-1',
      method: 'SendMessage',
      params: { message },
    }),
  });
  return (res.json() as { result: { task: A2aTask } }).result.task;
}

// Pay through the chosen carrier and return whether the resource was delivered
const PAY: Record<'http' | 'mcp' | 'a2a', () => Promise<boolean>> = {
  http: async () =>
    (await invoke(REPORT, { [PAYMENT_HEADER]: await proofFor(REPORT) })).statusCode === 200,
  mcp: async () =>
    (await callMcp({ [PAYMENT_INPUT_FIELD]: await proofFor(REPORT) })).isError === undefined,
  a2a: async () => {
    const task = await sendA2a({
      role: 'ROLE_USER',
      messageId: 'msg-buy',
      parts: [{ data: { resource: REPORT, input: {} }, mediaType: 'application/json' }],
    });
    const required = task.status.message?.metadata?.['x402.payment.required'] as {
      accepts: Record<string, unknown>[];
    };
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_KEY,
      accepts: required.accepts[0] as Record<string, unknown>,
    });
    const paid = await sendA2a({
      role: 'ROLE_USER',
      messageId: 'msg-pay',
      taskId: task.id,
      contextId: task.contextId,
      parts: [{ text: 'Here is the payment.' }],
      metadata: {
        'x402.payment.status': 'payment-submitted',
        'x402.payment.payload': decode(proof),
      },
    });
    return paid.status.state === 'TASK_STATE_COMPLETED';
  },
};

async function verified(): Promise<CommerceEvent[]> {
  return (await store.listEvents()).filter((event) => event.type === 'payment.verified');
}

const scoreRequests = () => sharp.received('/v2/score');

const SCORED = {
  outcome: 'scored',
  score: 66,
  decision: 'review',
  decisionId: SCORE_ANSWER.decision_id,
  payment: 'verified',
  reasonCodes: SCORE_ANSWER.reason_codes,
  failOpen: false,
  scorer: 'sharp-labs',
  durationMs: expect.any(Number),
};

describe('Sharp Labs scoring over the gateway', () => {
  it.each(['http', 'mcp', 'a2a'] as const)(
    'sends one score request for a paid %s call and records the answer on payment.verified',
    async (carrier) => {
      await start();

      expect(await PAY[carrier]()).toBe(true);

      const [request, ...more] = scoreRequests();
      expect(more).toEqual([]);
      expect(validScore(request?.body), JSON.stringify(validScore.errors)).toBe(true);
      expect(request?.body).toMatchObject({
        settlement: { network: NETWORK, payer: buyer.address },
        cart: { total: { amount_minor: 10000, currency: 'USDC' } },
      });
      const [event] = await verified();
      expect(event?.data?.['score']).toEqual(SCORED);
      expect(request?.body['psp_reference']).toBe(event?.transactionId);
      expect(request?.headers['idempotency-key']).toBe(event?.transactionId);
    },
  );

  it.each([
    ['no answer within timeoutMs', () => {}, { reason: 'timeout' }],
    [
      'a 503',
      json(503, { error: 'fail_closed' }),
      { reason: 'status', status: 503, error: 'fail_closed' },
    ],
    [
      'a redirect',
      ((_request, res) =>
        res.writeHead(302, { location: `${sharp.url}/redirect-target` }).end()) as Responder,
      { reason: 'redirect', status: 302 },
    ],
    ['a malformed answer', json(200, { ...SCORE_ANSWER, score: 'high' }), { reason: 'malformed' }],
    [
      'an oversized answer',
      ((_request, res) => res.writeHead(200).end(`"${'x'.repeat(70 * 1024)}"`)) as Responder,
      { reason: 'too-large' },
    ],
  ] satisfies [string, Responder, Record<string, unknown>][])(
    'settles and delivers after %s, records the failure and reports nothing',
    async (label, responder, failure) => {
      await start(failure.reason === 'timeout' ? { timeoutMs: 200 } : {});
      sharp.respond('/v2/score', responder);

      expect(await PAY.http()).toBe(true);
      await finish();

      expect(facilitator.settle, label).toHaveBeenCalledTimes(1);
      const [event] = await verified();
      expect(event?.data?.['score']).toEqual({
        outcome: 'failed',
        ...failure,
        scorer: 'sharp-labs',
        durationMs: expect.any(Number),
      });
      // A lone score request confirms there were no reports or redirect follow-ups
      expect(sharp.requests.map((request) => request.path)).toEqual(['/v2/score']);
    },
  );

  it('sends nothing for a replayed proof', async () => {
    await start();
    const proof = await proofFor(REPORT);

    expect((await invoke(REPORT, { [PAYMENT_HEADER]: proof })).statusCode).toBe(200);
    expect((await invoke(REPORT, { [PAYMENT_HEADER]: proof })).statusCode).toBe(402);

    expect(scoreRequests()).toHaveLength(1);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
  });

  it('sends nothing for a redelivered response', async () => {
    await start();
    const proof = await proofFor(REDELIVERED, 'purchase-0123456789abcdef');

    const first = await invoke(REDELIVERED, { [PAYMENT_HEADER]: proof });
    const again = await invoke(REDELIVERED, { [PAYMENT_HEADER]: proof });

    expect([first.statusCode, again.statusCode]).toEqual([200, 200]);
    expect(again.json()).toEqual(first.json());
    expect(backendCalls).toBe(1);
    expect(facilitator.verify).toHaveBeenCalledTimes(1);
    expect(scoreRequests()).toHaveLength(1);
  });

  it.each([
    [
      'an authorization-flow payment that delivered',
      'authorization',
      'ok',
      ['authorization', 'settlement'],
    ],
    ['an upfront payment that delivered', 'upfront', 'ok', ['authorization', 'settlement']],
    [
      'an upfront payment whose backend failed after settlement',
      'upfront',
      'backend fails',
      ['authorization', 'settlement', 'paid_not_delivered'],
    ],
    [
      'an authorization-flow payment whose backend failed',
      'authorization',
      'backend fails',
      ['authorization'],
    ],
    [
      'a settlement that throws',
      'authorization',
      'settlement throws',
      ['authorization', 'settlement_uncertain'],
    ],
  ] as const)('reports %s, in order', async (_label, paymentFlow, failure, kinds) => {
    await start({ paymentFlow });
    backendFails = failure === 'backend fails';
    if (failure === 'settlement throws') {
      facilitator.settle.mockRejectedValue(new Error('facilitator unreachable'));
    }

    expect(await PAY.http()).toBe(failure === 'ok');
    await finish();

    const [event] = await verified();
    const reports = sharp.received('/v1/outcomes');
    expect(reports.map((request) => request.body['kind'])).toEqual(kinds);
    for (const report of reports) {
      expect(validOutcome(report.body), JSON.stringify(validOutcome.errors)).toBe(true);
      expect(report.body).toMatchObject({
        decision_id: SCORE_ANSWER.decision_id,
        psp_reference: event?.transactionId,
        amount_minor: 10000,
        currency: 'USDC',
      });
      expect(report.headers['idempotency-key']).toBe(
        `${event?.transactionId}:${report.body['kind']}`,
      );
    }
  });

  it('keeps the key and the signature out of logs and stored events', async () => {
    await start();
    const signatures: string[] = [];
    const pay = async () => {
      const proof = await proofFor(REPORT);
      signatures.push((decode(proof)['payload'] as { signature: string }).signature);
      await invoke(REPORT, { [PAYMENT_HEADER]: proof });
    };
    await pay();
    // Trigger one scoring failure, then repeat the same outcome reporting failure
    sharp.respond('/v2/score', json(503, { error: 'fail_closed' }));
    await pay();
    sharp.respond('/v2/score', json(200, SCORE_ANSWER));
    sharp.respond('/v1/outcomes', json(500, { error: 'internal' }));
    await pay();
    await finish();

    // The first report failure logs at warn and the repeat logs at debug
    expect(
      lines
        .filter(({ msg }) => msg?.startsWith('Sharp Labs'))
        .map(({ level, msg }) => [level, msg]),
    ).toEqual([
      ['warn', 'Sharp Labs score failed; the payment continues'],
      ['warn', 'Sharp Labs outcome report failed'],
      ['debug', 'Sharp Labs outcome report failed'],
    ]);
    const logged = JSON.stringify(lines);
    const stored = JSON.stringify(await store.listEvents());
    expect(stored).toContain('"scorer":"sharp-labs"');
    for (const text of [logged, stored]) {
      expect(text).not.toContain(KEY);
      for (const signature of signatures) expect(text).not.toContain(signature);
    }
  });
});
