// Exercise MCP and A2A rail selection through the gateway and pipeline.
// The default fakes record verification, settlement, and backend calls.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Clock, CommerceResource, PaymentMethodName, PaymentProvider } from '../../src/core';
import { CommerceError, NOOP_LOGGER, PAYMENT_INPUT_FIELD } from '../../src/core';
import { createGateway, type GatewayInstance } from '../../src/gateway';
import { MPP_CARRIER, MPP_MCP_CREDENTIAL_META_KEY } from '../../src/payments/mpp/transport';
import { X402_MCP_PAYMENT_META_KEY } from '../../src/payments/x402/transport';
import { createA2aAdapter } from '../../src/protocols/a2a';
import type { A2aTask } from '../../src/protocols/a2a/types';
import { A2A_X402_EXTENSION_URI } from '../../src/protocols/a2a/x402-extension';
import { createMcpAdapter } from '../../src/protocols/mcp';
import {
  createFakePaymentProvider,
  createFakeStore,
  makeGatewayConfig,
} from '../unit/gateway/helpers';

process.env['NODE_ENV'] = 'test';

const ORDERS = [
  ['x402', 'mpp'],
  ['mpp', 'x402'],
] as const satisfies readonly (readonly PaymentMethodName[])[];
const START = Date.parse('2026-12-23T00:00:00.000Z');
const X402_DOCUMENT = { x402Version: 2, accepts: [{ scheme: 'exact' }] };
const MPP_CHALLENGES = [{ id: 'challenge-1', method: 'evm', intent: 'charge' }];
const X402_PROOF = 'eyJ4NDAyVmVyc2lvbiI6Mn0=';
// Encodes `{"x402Version":2,"n":"~~???"}` in base64url with both `-` and `_`
const X402_PROOF_URL = 'eyJ4NDAyVmVyc2lvbiI6MiwibiI6In5-Pz8_In0';
const MPP_CREDENTIAL = { challenge: { id: 'challenge-1' }, payload: { type: 'authorization' } };
const X402_META = { [X402_MCP_PAYMENT_META_KEY]: X402_PROOF };
const MPP_META = { [MPP_MCP_CREDENTIAL_META_KEY]: MPP_CREDENTIAL };
const PAID = { ok: true };
// Give the offers different networks and expiry times to check which one the task uses
const TERMS = {
  x402: { network: 'eip155:1', expiresAt: new Date(START + 60_000).toISOString() },
  mpp: { network: 'eip155:8453', expiresAt: new Date(START + 600_000).toISOString() },
} as const;

let gateway: GatewayInstance | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await gateway?.close();
  gateway = undefined;
});

interface Setup {
  readonly methods?: readonly PaymentMethodName[];
  readonly providers?: readonly PaymentMethodName[];
  readonly rails?: Partial<Record<PaymentMethodName, Partial<PaymentProvider>>>;
  readonly pricing?: CommerceResource['pricing'];
}

interface Envelope {
  readonly code?: string;
  readonly reason?: string;
  readonly payment?: { readonly provider: string };
  readonly offers?: readonly { readonly provider: string }[];
  readonly details?: { readonly reason?: string; readonly provider?: string };
}

interface ToolResult {
  readonly isError?: boolean;
  readonly structuredContent: Envelope & Record<string, unknown>;
  readonly content: readonly { readonly text: string }[];
  readonly _meta?: Record<string, unknown>;
}

async function start(setup: Setup = {}) {
  const calls: string[] = [];
  let nowMs = START;
  const clock: Clock = {
    now: () => new Date(nowMs),
    nowIso: () => new Date(nowMs).toISOString(),
    monotonicMs: () => nowMs,
  };
  const provider = (name: 'x402' | 'mpp'): PaymentProvider => ({
    ...createFakePaymentProvider({
      name,
      createRequirement: async (ctx) => ({
        id: `requirement-${name}`,
        requestId: ctx.requestId,
        resourceId: ctx.resource.id,
        provider: name,
        amount: ctx.amount,
        currency: ctx.currency,
        destination: `merchant-${name}`,
        ...TERMS[name],
        challenge: {
          provider: name,
          version: '1',
          accepts: [],
          envelope: name === 'x402' ? X402_DOCUMENT : { challenges: MPP_CHALLENGES },
        },
      }),
      verify: async ({ submission }) => {
        calls.push(`verify ${name} ${submission.payload}`);
        return {
          status: 'verified',
          provider: name,
          amount: '0.01',
          currency: 'USDC',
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
        };
      },
    }),
    ...setup.rails?.[name],
  });
  const base = makeGatewayConfig();
  gateway = await createGateway({
    config: {
      ...base,
      protocols: {
        ...base.protocols,
        mcp: { enabled: true, mountPath: '/mcp' },
        a2a: { enabled: true, mountPath: '/a2a' },
      },
      resources: [
        {
          id: 'report',
          name: 'report',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          handler: { type: 'http', method: 'GET', url: 'http://backend.local/report' },
          pricing: setup.pricing ?? { type: 'fixed', amount: '0.01', currency: 'USDC' },
          exposedVia: ['mcp', 'a2a'],
          paymentMethods: setup.methods ?? ['x402', 'mpp'],
        },
      ],
    },
    store: createFakeStore(),
    paymentProviders: ((setup.providers ?? ['x402', 'mpp']) as ('x402' | 'mpp')[]).map(provider),
    protocolAdapters: [createMcpAdapter(), createA2aAdapter()],
    backend: {
      async call() {
        calls.push('backend');
        return { status: 200, headers: {}, body: PAID, durationMs: 1 };
      },
    },
    logger: NOOP_LOGGER,
    clock,
  });
  const { server } = gateway;

  const mcp = async (
    meta?: Record<string, unknown>,
    args: Record<string, unknown> = {},
  ): Promise<ToolResult> => {
    const res = await server.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'report', arguments: args, ...(meta !== undefined ? { _meta: meta } : {}) },
      },
    });
    const data = /^data: (.*)$/m.exec(res.body)?.[1] ?? res.body;
    return (JSON.parse(data) as { result: ToolResult }).result;
  };

  const message = async (body: Record<string, unknown>, extension = false): Promise<A2aTask> => {
    const res = await server.inject({
      method: 'POST',
      url: '/a2a',
      headers: {
        'content-type': 'application/json',
        'a2a-version': '1.0',
        ...(extension ? { 'a2a-extensions': A2A_X402_EXTENSION_URI } : {}),
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: { message: { role: 'ROLE_USER', messageId: 'message-1', ...body } },
      },
    });
    return res.json<{ result: { task: A2aTask } }>().result.task;
  };
  const a2a = (input: Record<string, unknown> = {}, extension = false) =>
    message(
      { parts: [{ data: { resource: 'report', input }, mediaType: 'application/json' }] },
      extension,
    );
  // Pay a waiting task through the x402 extension
  const payTask = (task: A2aTask) =>
    message(
      {
        taskId: task.id,
        contextId: task.contextId,
        parts: [{ text: 'payment' }],
        metadata: {
          'x402.payment.status': 'payment-submitted',
          'x402.payment.payload': X402_DOCUMENT,
        },
      },
      true,
    );

  return { calls, mcp, a2a, payTask, advance: (ms: number) => (nowMs += ms) };
}

// The default fake providers settle before the backend call
const saleOver = (rail: 'x402' | 'mpp', proof: string) => [
  `verify ${rail} ${proof}`,
  `settle ${rail}`,
  'backend',
];

const dataOf = (task: A2aTask) => task.artifacts[0]?.parts[0]?.data as Envelope;

type FieldSurface = 'mcp' | 'a2a';

// Send `_payment` and return the MCP structured content or A2A artifact data
async function sendField(
  running: Awaited<ReturnType<typeof start>>,
  surface: FieldSurface,
  proof: string,
): Promise<Envelope> {
  const input = { [PAYMENT_INPUT_FIELD]: proof };
  return surface === 'mcp'
    ? (await running.mcp(undefined, input)).structuredContent
    : dataOf(await running.a2a(input));
}

const rejecting = (name: PaymentMethodName): Partial<PaymentProvider> => ({
  verify: async () => ({
    status: 'rejected',
    provider: name,
    amount: '0.01',
    currency: 'USDC',
    rejectionReason: 'insufficient_funds',
  }),
});

describe.each(ORDERS)('MCP _meta proofs on a resource listing %s, then %s', (...methods) => {
  it('sells over x402 when the call carries an x402 proof', async () => {
    const { mcp, calls } = await start({ methods });

    const result = await mcp(X402_META);

    expect(result.structuredContent).toEqual(PAID);
    expect(calls).toEqual(saleOver('x402', X402_PROOF));
    expect(result._meta?.['x402/payment-response']).toMatchObject({ transaction: 'tx-x402' });
  });

  it('sells over MPP when the call carries an MPP credential', async () => {
    const { mcp, calls } = await start({ methods });

    const result = await mcp(MPP_META);

    expect(result.structuredContent).toEqual(PAID);
    expect(calls).toEqual(saleOver('mpp', JSON.stringify(MPP_CREDENTIAL)));
    expect(result._meta).not.toHaveProperty('x402/payment-response');
  });

  it('refuses a call that carries both and pays with neither', async () => {
    const { mcp, calls } = await start({ methods });

    const result = await mcp({ ...X402_META, ...MPP_META });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      code: 'INPUT_INVALID',
      details: { reason: 'multiple_payment_credentials' },
    });
    expect(calls).toEqual([]);
  });

  it('answers a call without a proof with both rails, the first one in `payment`', async () => {
    const { mcp, calls } = await start({ methods });

    const result = await mcp();

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ...X402_DOCUMENT, code: 'PAYMENT_REQUIRED' });
    expect(result.structuredContent.payment?.provider).toBe(methods[0]);
    expect(result.structuredContent.offers?.map(({ provider }) => provider)).toEqual(methods);
    expect(result._meta).toMatchObject({
      'x402/error': X402_DOCUMENT,
      'org.paymentauth/payment-required': { httpStatus: 402, challenges: MPP_CHALLENGES },
    });
    expect(JSON.parse(String(result.content[0]?.text))).toEqual(result.structuredContent);
    expect(calls).toEqual([]);
  });

  it.each([
    {
      paidWith: 'x402',
      meta: X402_META,
      own: 'x402/error',
      other: 'org.paymentauth/payment-required',
    },
    {
      paidWith: 'mpp',
      meta: MPP_META,
      own: 'org.paymentauth/payment-required',
      other: 'x402/error',
    },
  ] as const)('answers a refused $paidWith proof with that rail alone', async (row) => {
    const { mcp } = await start({
      methods,
      rails: { x402: rejecting('x402'), mpp: rejecting('mpp') },
    });

    const result = await mcp(row.meta);

    expect(result.structuredContent).toMatchObject({
      code: 'PAYMENT_INVALID',
      details: { provider: row.paidWith, reason: 'insufficient_funds' },
    });
    expect(result._meta).toHaveProperty([row.own]);
    expect(result._meta).not.toHaveProperty([row.other]);
  });
});

describe('MCP _meta proofs beside other proofs', () => {
  it('uses the _meta proof over a _payment proof for the other rail', async () => {
    const { mcp, calls } = await start();

    await mcp(MPP_META, { [PAYMENT_INPUT_FIELD]: X402_PROOF });

    expect(calls).toEqual(saleOver('mpp', JSON.stringify(MPP_CREDENTIAL)));
  });

  it.each(['', '  '])('ignores a blank x402 _meta string "%s"', async (blank) => {
    const { mcp, calls } = await start({ methods: ['mpp', 'x402'] });
    const meta = { [X402_MCP_PAYMENT_META_KEY]: blank };

    const alone = await mcp(meta);
    expect(alone.structuredContent).toMatchObject({
      code: 'PAYMENT_REQUIRED',
      offers: [{ provider: 'mpp' }, { provider: 'x402' }],
    });
    expect(alone.structuredContent).not.toHaveProperty('reason');
    expect(calls).toEqual([]);

    expect((await mcp({ ...meta, ...MPP_META })).structuredContent).toEqual(PAID);
    expect(calls).toEqual(saleOver('mpp', JSON.stringify(MPP_CREDENTIAL)));
  });

  it('ignores a _meta proof for an unlisted rail beside one the resource lists', async () => {
    const { mcp, calls } = await start({ methods: ['x402'] });

    const fromMeta = await mcp({ ...X402_META, ...MPP_META });
    const fromField = await mcp(MPP_META, { [PAYMENT_INPUT_FIELD]: 'second-proof' });

    expect(fromMeta.structuredContent).toEqual(PAID);
    expect(fromField.structuredContent).toEqual(PAID);
    expect(calls.filter((call) => call.startsWith('verify'))).toEqual([
      `verify x402 ${X402_PROOF}`,
      'verify x402 second-proof',
    ]);
  });

  it('answers a proof for an unlisted rail with the offer and the reason', async () => {
    const { mcp, calls } = await start({ methods: ['x402'] });

    const result = await mcp(MPP_META);

    expect(result.structuredContent).toMatchObject({
      code: 'PAYMENT_REQUIRED',
      reason: 'payment_method_not_offered',
      payment: { provider: 'x402' },
    });
    expect(calls).toEqual([]);
  });

  it('delivers a free resource whatever proofs the call carries', async () => {
    const { mcp, calls } = await start({ methods: [], pricing: { type: 'free' } });

    const result = await mcp({ ...X402_META, ...MPP_META });

    expect(result.structuredContent).toEqual(PAID);
    expect(calls).toEqual(['backend']);
  });
});

describe.each(['mcp', 'a2a'] as const)('_payment over %s', (surface) => {
  it.each([
    ['base64', X402_PROOF, 'x402'],
    ['base64url', X402_PROOF_URL, 'x402'],
    ['base64 with whitespace around it', ` ${X402_PROOF}\n`, 'x402'],
    ['a Payment credential', 'Payment abc123', 'mpp'],
    ['a Payment credential in another case', 'payment abc123', 'mpp'],
    ['a JSON credential', JSON.stringify(MPP_CREDENTIAL), 'mpp'],
    ['a JSON credential after whitespace', ` ${JSON.stringify(MPP_CREDENTIAL)}`, 'mpp'],
  ] as const)('sells %s on its own rail in both orders', async (_form, proof, rail) => {
    for (const methods of ORDERS) {
      const running = await start({ methods });

      expect(await sendField(running, surface, proof)).toEqual(PAID);
      expect(running.calls).toEqual(saleOver(rail, proof));

      await gateway?.close();
    }
  });

  it.each([
    '<payment proof>',
    'Bearer abc123',
    '"quoted"',
    // These values resemble encoded proofs but lack an x402 version field
    'none',
    'Payment',
    btoa('null'),
    btoa(JSON.stringify(MPP_CREDENTIAL)),
  ])('answers %s, which no rail claims, with every offer and pays with none', async (proof) => {
    const running = await start();

    expect(await sendField(running, surface, proof)).toMatchObject({
      code: 'PAYMENT_REQUIRED',
      reason: 'payment_method_not_offered',
      offers: [{ provider: 'x402' }, { provider: 'mpp' }],
    });
    expect(running.calls).toEqual([]);
  });

  it('sells to an x402 proof when the resource lists x402 twice', async () => {
    const running = await start({ methods: ['x402', 'x402'] });

    expect(await sendField(running, surface, X402_PROOF)).toEqual(PAID);
    expect(running.calls).toEqual(saleOver('x402', X402_PROOF));
  });

  it('pays with none when both rails claim the string', async () => {
    vi.spyOn(MPP_CARRIER, 'claims').mockReturnValue(true);
    const running = await start();

    expect(await sendField(running, surface, X402_PROOF)).toMatchObject({
      code: 'PAYMENT_REQUIRED',
      reason: 'payment_method_not_offered',
    });
    expect(running.calls).toEqual([]);
  });

  it.each([
    { listed: ['x402'], enabled: ['x402', 'mpp'] },
    // The gateway removes MPP from the list when x402 has the only provider
    { listed: ['mpp', 'x402'], enabled: ['x402'] },
  ] as const)(
    'gives the only offered rail any string, listing $listed with $enabled enabled',
    async ({ listed, enabled }) => {
      const running = await start({ methods: listed, providers: enabled });

      expect(await sendField(running, surface, 'Payment abc123')).toEqual(PAID);
      expect(running.calls[0]).toBe('verify x402 Payment abc123');
    },
  );
});

describe('A2A x402 extension on a resource listing MPP first', () => {
  const methods = ['mpp', 'x402'] as const;

  it('asks for the x402 payment and settles it on the task', async () => {
    const { a2a, payTask, calls } = await start({ methods });

    const waiting = await a2a({}, true);
    expect(waiting.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    expect(waiting.status.message?.metadata).toMatchObject({
      'x402.payment.status': 'payment-required',
      'x402.payment.required': X402_DOCUMENT,
    });
    // A buyer can use the MPP offer in the artifact to start a separate task
    expect(dataOf(waiting).offers?.map(({ provider }) => provider)).toEqual(methods);
    const paid = await payTask(waiting);

    expect(paid.status.state).toBe('TASK_STATE_COMPLETED');
    expect(dataOf(paid)).toEqual(PAID);
    expect(calls).toEqual(saleOver('x402', btoa(JSON.stringify(X402_DOCUMENT))));
  });

  it('reports the network of the x402 offer in a failed receipt', async () => {
    const { a2a, payTask } = await start({ methods, rails: { x402: rejecting('x402') } });

    const refused = await payTask(await a2a({}, true));

    expect(refused.status.message?.metadata).toMatchObject({
      'x402.payment.status': 'payment-failed',
      'x402.payment.receipts': [{ success: false, network: TERMS.x402.network }],
    });
  });

  it.each([
    { elapsedMs: 59_000, state: 'TASK_STATE_COMPLETED' },
    { elapsedMs: 61_000, state: undefined },
  ])('holds the task until the x402 offer expires: $state after $elapsedMs ms', async (row) => {
    const { a2a, payTask, advance } = await start({ methods });
    const waiting = await a2a({}, true);

    advance(row.elapsedMs);

    // The helper throws when an expired task returns a JSON-RPC error
    const paid = await payTask(waiting).catch(() => undefined);
    expect(paid?.status.state).toBe(row.state);
  });

  it('ends the task when x402 cannot build its offer', async () => {
    const { a2a } = await start({
      methods,
      rails: {
        x402: {
          createRequirement: async () => {
            throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'node is down');
          },
        },
      },
    });

    const task = await a2a({}, true);

    expect(task.status.state).toBe('TASK_STATE_FAILED');
    expect(dataOf(task)).toMatchObject({ code: 'PAYMENT_REQUIRED', payment: { provider: 'mpp' } });
  });

  it('still accepts an MPP credential in _payment', async () => {
    const { a2a, calls } = await start({ methods });

    const task = await a2a({ [PAYMENT_INPUT_FIELD]: 'Payment abc123' }, true);

    expect(task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(calls).toEqual(saleOver('mpp', 'Payment abc123'));
  });
});
