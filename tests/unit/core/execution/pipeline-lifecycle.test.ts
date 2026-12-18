// Compare legacy and lifecycle provider records, and exercise atomic and
// asynchronous charges, unexpected outcomes, and declaration validation
import { describe, expect, it } from 'vitest';
import type {
  PaymentChargeOutcome,
  PaymentLifecycle,
  PaymentProvider,
  PaymentRequirement,
  PaymentResult,
} from '../../../../src/core/domain/payment';
import type { CanonicalRequest } from '../../../../src/core/domain/request';
import { CommerceError, isCommerceError } from '../../../../src/core/errors';
import { configDigest } from '../../../../src/core/execution/journal';
import { createExecutionPipeline } from '../../../../src/core/execution/pipeline';
import type { PaymentScorer } from '../../../../src/core/execution/pipeline/context';
import { createResourceRegistry } from '../../../../src/core/execution/registry';
import { createSqliteReceiptStore } from '../../../../src/storage/receipts';
import {
  createFakeAuthorizationProvider,
  createFakeBackendExecutor,
  createFakeClock,
  createFakeIdGenerator,
  createFakePaymentProvider,
  createFakeStore,
  makeResource,
  NOOP_TEST_LOGGER,
} from './helpers';

type Flow = 'upfront' | 'authorization';

const SETTLED: PaymentResult = {
  status: 'settled',
  provider: 'x402',
  amount: '0.01',
  currency: 'USDC',
  payer: '0xBUYER',
  payee: '0xMERCHANT',
  externalReference: 'tx-1',
};
const REJECTED: PaymentResult = {
  status: 'rejected',
  provider: 'x402',
  amount: '0.01',
  currency: 'USDC',
  rejectionReason: 'insufficient_funds',
  externalReference: 'tx-failed',
};

const SEPARATE: PaymentLifecycle = {
  verification: 'separate',
  settlement: 'synchronous',
  committed: 'on-charge',
  final: 'on-settled',
  uncertainOutcomes: ['not-submitted', 'unconfirmed'],
  retryAfterRejection: false,
};
const ATOMIC: PaymentLifecycle = { ...SEPARATE, verification: 'atomic' };
const ASYNCHRONOUS: PaymentLifecycle = {
  ...SEPARATE,
  settlement: 'asynchronous',
  uncertainOutcomes: ['unconfirmed', 'pending'],
};

const reconcile: NonNullable<PaymentProvider['reconcile']> = async () => ({
  outcome: 'unknown',
  reason: 'not_final',
});
const settledCharge = async (): Promise<PaymentChargeOutcome> => ({
  status: 'settled',
  result: SETTLED,
});

// A provider using the 2.12 `settle` contract
function legacy(
  settle: PaymentProvider['settle'],
  flow: Flow,
  metadata: Record<string, unknown> = {},
): PaymentProvider {
  const requirementMetadata = {
    ...(flow === 'authorization' ? { settleAfterBackend: true } : {}),
    ...metadata,
  };
  return createFakePaymentProvider({
    settle,
    ...(Object.keys(requirementMetadata).length > 0 ? { requirementMetadata } : {}),
  });
}

// A lifecycle provider with the `settle` method still required by the 2.x type
function declaring(
  lifecycle: PaymentLifecycle,
  charge: NonNullable<PaymentProvider['charge']>,
  requirement: Partial<PaymentRequirement> = {},
  members: Partial<PaymentProvider> = {},
): PaymentProvider {
  const base = createFakePaymentProvider();
  return {
    ...base,
    lifecycle,
    charge,
    async createRequirement(context) {
      return { ...(await base.createRequirement(context)), ...requirement };
    },
    async settle() {
      throw new Error('the pipeline called settle() on a provider that declares charge()');
    },
    ...members,
  };
}

const flowOf = (flow: Flow): Partial<PaymentRequirement> =>
  flow === 'authorization' ? { paymentFlow: 'authorization' } : {};

function request(n: number, paid = true): CanonicalRequest {
  return {
    requestId: `req-${n}`,
    resourceId: 'res-1',
    input: {},
    protocol: 'http',
    receivedAt: '2026-01-01T00:00:00.000Z',
    ...(paid ? { payment: { method: 'x402', payload: 'proof' } } : {}),
    authorization: { method: 'ap2', payload: 'mandate~' },
  } as CanonicalRequest;
}

function errorOf(error: unknown) {
  if (!isCommerceError(error)) throw error;
  return {
    code: error.code,
    message: error.message,
    httpStatus: error.httpStatus,
    details: error.details,
  };
}

// Run requests against SQLite and collect outcomes, records and hold actions
async function run(
  provider: PaymentProvider,
  options: {
    readonly requests?: number;
    readonly paid?: boolean;
    readonly order?: string[];
    // Collects each raw error the pipeline throws
    readonly errors?: unknown[];
  } = {},
) {
  const store = createSqliteReceiptStore({ path: ':memory:' });
  await store.init();
  const auth = createFakeAuthorizationProvider();
  let backendCalls = 0;
  const pipeline = createExecutionPipeline({
    resources: createResourceRegistry([
      makeResource({
        id: 'res-1',
        pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
        paymentMethods: ['x402'],
        authorization: { required: ['ap2'] },
      }),
    ]),
    paymentProviders: [provider],
    authorizationProviders: [auth],
    store,
    backend: createFakeBackendExecutor(async () => {
      backendCalls += 1;
      options.order?.push('backend');
      return { status: 200, headers: {}, body: { ok: true }, durationMs: 5 };
    }),
    events: { emit: (event) => store.appendEvent(event) },
    logger: NOOP_TEST_LOGGER,
    clock: createFakeClock(),
    ids: createFakeIdGenerator(),
  });
  const outcomes: unknown[] = [];
  for (let n = 1; n <= (options.requests ?? 1); n += 1) {
    outcomes.push(
      await pipeline.execute(request(n, options.paid ?? true)).then(
        (outcome) => outcome,
        (error: unknown) => {
          options.errors?.push(error);
          return errorOf(error);
        },
      ),
    );
  }
  const records = {
    outcomes,
    holds: auth.calls,
    backendCalls,
    attempts: await store.listPaymentAttempts(),
    events: (await store.listEvents()).map(({ type, status, data }) => ({ type, status, data })),
    transactions: (await store.listTransactions?.())?.transactions,
  };
  await store.close();
  return records;
}

// Normalize wall-clock timestamps and random IDs before comparing records
function normalized(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replaceAll(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, '<ts>')
      .replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>'),
  );
}

const notSubmitted = async (): Promise<PaymentResult> => {
  throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'no relayer', {
    details: { settlementNotSubmitted: true, reason: 'no_relayer' },
  });
};
const unreachable = async (): Promise<PaymentResult> => {
  throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'facilitator unreachable', {
    details: { transactionHash: '0xabc' },
  });
};

// Equivalent `settle` and `charge` outcomes with the expected attempt and final hold action
const MATRIX: readonly [
  string,
  PaymentProvider['settle'],
  PaymentChargeOutcome,
  Record<string, unknown>,
  string,
][] = [
  [
    'settled',
    async () => SETTLED,
    { status: 'settled', result: SETTLED },
    { status: 'settled', externalReference: 'tx-1' },
    'consume',
  ],
  [
    'rejected',
    async () => REJECTED,
    { status: 'rejected', result: REJECTED },
    { status: 'rejected', rejectionReason: 'insufficient_funds', externalReference: 'tx-failed' },
    'release',
  ],
  [
    'not-submitted',
    notSubmitted,
    { status: 'not-submitted', reason: 'no_relayer' },
    { status: 'rejected', rejectionReason: 'no_relayer' },
    'release',
  ],
  [
    'unconfirmed',
    unreachable,
    { status: 'unconfirmed', reason: 'facilitator unreachable', externalReference: '0xabc' },
    {
      status: 'settlement-uncertain',
      rejectionReason: 'facilitator unreachable',
      externalReference: '0xabc',
    },
    'markUncertain',
  ],
];

describe('a provider without a lifecycle and its twin declaring one', () => {
  for (const flow of ['upfront', 'authorization'] as const) {
    for (const [name, settle, outcome, attempt, hold] of MATRIX) {
      it(`leave the same records for a ${name} charge, ${flow}`, async () => {
        const before = await run(legacy(settle, flow));
        const after = await run(declaring(SEPARATE, async () => outcome, flowOf(flow)));

        expect(before.attempts[0]).toMatchObject(attempt);
        expect(before.holds.at(-1)).toBe(hold);
        expect(normalized(after)).toEqual(normalized(before));
      });
    }
  }

  it('reclaim a rejected attempt through retryAfterRejection as through the deprecated key', async () => {
    const rejectTwice = async (): Promise<PaymentResult> => REJECTED;
    const before = await run(legacy(rejectTwice, 'upfront', { reuseRejectedAuthorization: true }), {
      requests: 2,
    });
    const after = await run(
      declaring({ ...SEPARATE, retryAfterRejection: true }, async () => ({
        status: 'rejected',
        result: REJECTED,
      })),
      { requests: 2 },
    );

    expect(before.outcomes).toMatchObject([
      { code: 'PAYMENT_SETTLEMENT_FAILED' },
      { code: 'PAYMENT_SETTLEMENT_FAILED' },
    ]);
    expect(normalized(after)).toEqual(normalized(before));
    // With reclaim disabled, the second request is a replay
    const strict = await run(legacy(rejectTwice, 'upfront'), { requests: 2 });
    expect(strict.outcomes[1]).toMatchObject({ code: 'PAYMENT_REPLAYED' });
  });
});

describe('an atomic rail', () => {
  it('charges before the backend and marks payment.verified as local checks only', async () => {
    const order: string[] = [];
    const records = await run(
      declaring(ATOMIC, async () => {
        order.push('charge');
        return { status: 'settled', result: SETTLED };
      }),
      { order },
    );

    expect(records.outcomes[0]).toMatchObject({ kind: 'delivered' });
    expect(order).toEqual(['charge', 'backend']);
    expect(records.events.find(({ type }) => type === 'payment.verified')?.data).toEqual({
      verification: 'atomic',
    });
    expect(records.attempts[0]).toMatchObject({ status: 'settled' });
    expect(records.holds.at(-1)).toBe('consume');
  });

  it('releases the hold when the charge is rejected', async () => {
    const records = await run(
      declaring(ATOMIC, async () => ({ status: 'rejected', result: REJECTED })),
    );

    expect(records.outcomes[0]).toMatchObject({
      code: 'PAYMENT_SETTLEMENT_FAILED',
      httpStatus: 402,
    });
    expect(records.attempts[0]).toMatchObject({ status: 'rejected' });
    expect(records.holds.at(-1)).toBe('release');
    expect(records.backendCalls).toBe(0);
  });

  it.each([
    ['paymentFlow', { paymentFlow: 'authorization' }],
    ['the deprecated metadata key', { metadata: { settleAfterBackend: true } }],
  ] as const)(
    'is refused before any challenge when %s asks to settle after the backend',
    async (_, requirement) => {
      const records = await run(declaring(ATOMIC, settledCharge, requirement), { paid: false });

      expect(records.outcomes[0]).toMatchObject({ code: 'CONFIG_INVALID' });
      expect(records.events.map(({ type }) => type)).not.toContain('payment.required');
    },
  );
});

describe('an asynchronous rail', () => {
  for (const flow of ['upfront', 'authorization'] as const) {
    it(`withholds the response for a pending charge and leaves the attempt uncertain, ${flow}`, async () => {
      const records = await run(
        declaring(
          ASYNCHRONOUS,
          async () => ({ status: 'pending', externalReference: '0xpending' }),
          flowOf(flow),
          { reconcile },
        ),
      );

      expect(records.outcomes[0]).toEqual({
        code: 'PAYMENT_SETTLEMENT_FAILED',
        message: 'Settlement is pending confirmation',
        httpStatus: expect.any(Number),
        details: {
          settlementUncertain: true,
          settlementPending: true,
          transactionHash: '0xpending',
          payer: '0xBUYER',
        },
      });
      expect(records.attempts[0]).toMatchObject({
        status: 'settlement-uncertain',
        externalReference: '0xpending',
      });
      expect(records.attempts[0]).not.toHaveProperty('rejectionReason');
      expect(records.holds.at(-1)).toBe('markUncertain');
      expect(records.events.find(({ type }) => type === 'payment.rejected')?.data).toEqual({
        reason: 'settlement-pending',
        transactionHash: '0xpending',
      });
      expect(records.backendCalls).toBe(flow === 'upfront' ? 0 : 1);
    });
  }
});

describe('a charge the declaration does not allow', () => {
  it.each([
    [
      'a pending outcome from a synchronous rail',
      SEPARATE,
      { status: 'pending', externalReference: '0xp' },
      { externalReference: '0xp' },
    ],
    [
      'a not-submitted outcome the rail does not list',
      { ...SEPARATE, uncertainOutcomes: ['unconfirmed'] },
      { status: 'not-submitted', reason: 'no_relayer' },
      { rejectionReason: 'no_relayer' },
    ],
    [
      'a settled outcome whose result was rejected',
      SEPARATE,
      { status: 'settled', result: REJECTED },
      {},
    ],
    [
      'a rejected outcome whose result settled',
      SEPARATE,
      { status: 'rejected', result: SETTLED },
      {},
    ],
    ['an outcome with an unknown status', SEPARATE, { status: 'done' }, {}],
    ['no outcome at all', SEPARATE, undefined, {}],
  ] as const)('handles %s as unconfirmed', async (_, lifecycle, outcome, attempt) => {
    const records = await run(
      declaring(
        lifecycle as PaymentLifecycle,
        async () => outcome as unknown as PaymentChargeOutcome,
      ),
    );

    expect(records.outcomes[0]).toMatchObject({
      code: 'PAYMENT_SETTLEMENT_FAILED',
      details: { settlementUncertain: true },
    });
    expect(records.outcomes[0]).not.toHaveProperty('details.settlementPending');
    expect(records.attempts[0]).toMatchObject({ status: 'settlement-uncertain', ...attempt });
    expect(records.holds.at(-1)).toBe('markUncertain');
  });

  it('handles a thrown value that is not an Error as unconfirmed with no reason', async () => {
    const records = await run(
      declaring(SEPARATE, async () => {
        throw 'facilitator gone';
      }),
    );

    expect(records.outcomes[0]).toMatchObject({
      code: 'PAYMENT_SETTLEMENT_FAILED',
      details: { settlementUncertain: true },
    });
    expect(records.attempts[0]).toMatchObject({ status: 'settlement-uncertain' });
    expect(records.attempts[0]).not.toHaveProperty('rejectionReason');
    expect(records.holds.at(-1)).toBe('markUncertain');
  });

  it('does not trust settlementNotSubmitted thrown by a provider that declares a lifecycle', async () => {
    const records = await run(
      declaring(SEPARATE, async () => {
        throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'no relayer', {
          details: { settlementNotSubmitted: true, reason: 'no_relayer' },
        });
      }),
    );

    expect(records.attempts[0]).toMatchObject({
      status: 'settlement-uncertain',
      rejectionReason: 'no relayer',
    });
    expect(records.holds.at(-1)).toBe('markUncertain');
  });
});

describe('the error behind an uncertain outcome', () => {
  it.each([
    ['unconfirmed', { status: 'unconfirmed', reason: 'facilitator unreachable' }],
    ['not-submitted', { status: 'not-submitted', reason: 'no_relayer' }],
  ] as const)(
    'becomes the cause of the error a %s outcome raises, and is never sent or stored',
    async (_, outcome) => {
      const cause = new Error('cause-marker');
      const errors: unknown[] = [];
      const records = await run(
        declaring(SEPARATE, async () => ({ ...outcome, cause })),
        { errors },
      );

      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).cause).toBe(cause);
      expect(JSON.stringify(records)).not.toContain('cause-marker');
    },
  );
});

describe('construction checks', () => {
  function build(provider: PaymentProvider, scorer?: PaymentScorer) {
    const store = createFakeStore();
    return () =>
      createExecutionPipeline({
        resources: createResourceRegistry([]),
        paymentProviders: [provider],
        store,
        backend: createFakeBackendExecutor(),
        events: store,
        logger: NOOP_TEST_LOGGER,
        clock: createFakeClock(),
        ids: createFakeIdGenerator(),
        ...(scorer !== undefined ? { scorers: { x402: scorer } } : {}),
      });
  }
  function codeOf(construct: () => unknown): string | undefined {
    try {
      construct();
      return undefined;
    } catch (error) {
      return isCommerceError(error) ? error.code : 'not a CommerceError';
    }
  }
  const scorer: PaymentScorer = {
    name: 'test-scorer',
    score: async () => undefined,
    observe: () => {},
    close: async () => {},
  };
  const base = createFakePaymentProvider();

  it.each([
    ['a lifecycle without charge', { lifecycle: SEPARATE }],
    ['a lifecycle that is not an object', { lifecycle: 'separate', charge: settledCharge }],
    ['charge without a lifecycle', { charge: settledCharge }],
    [
      'an unknown verification',
      { lifecycle: { ...SEPARATE, verification: 'instant' }, charge: settledCharge },
    ],
    [
      'a non-boolean retryAfterRejection',
      { lifecycle: { ...SEPARATE, retryAfterRejection: 'yes' }, charge: settledCharge },
    ],
    [
      'an unknown uncertain outcome',
      { lifecycle: { ...SEPARATE, uncertainOutcomes: ['lost'] }, charge: settledCharge },
    ],
    [
      'pending on a synchronous rail',
      {
        lifecycle: { ...SEPARATE, uncertainOutcomes: ['pending'] },
        charge: settledCharge,
        reconcile,
      },
    ],
    [
      'asynchronous settlement without pending',
      { lifecycle: { ...SEPARATE, settlement: 'asynchronous' }, charge: settledCharge, reconcile },
    ],
    [
      'asynchronous settlement without reconcile',
      { lifecycle: ASYNCHRONOUS, charge: settledCharge },
    ],
    [
      'external finality without reconcile',
      { lifecycle: { ...SEPARATE, final: 'external' }, charge: settledCharge },
    ],
    [
      'commitment on settlement with unconfirmed listed',
      { lifecycle: { ...SEPARATE, committed: 'on-settled' }, charge: settledCharge },
    ],
  ] as const)('refuses %s', (_, members) => {
    expect(codeOf(build({ ...base, ...(members as Partial<PaymentProvider>) }))).toBe(
      'CONFIG_INVALID',
    );
  });

  it.each([
    ['no lifecycle', {}],
    ['a separate rail', { lifecycle: SEPARATE, charge: settledCharge }],
    ['an atomic rail', { lifecycle: ATOMIC, charge: settledCharge }],
    [
      'an asynchronous rail with reconcile',
      { lifecycle: ASYNCHRONOUS, charge: settledCharge, reconcile },
    ],
    [
      'external finality with reconcile',
      { lifecycle: { ...SEPARATE, final: 'external' }, charge: settledCharge, reconcile },
    ],
    [
      'commitment on settlement without unconfirmed',
      {
        lifecycle: { ...SEPARATE, committed: 'on-settled', uncertainOutcomes: ['not-submitted'] },
        charge: settledCharge,
      },
    ],
  ] as const)('accepts %s', (_, members) => {
    expect(codeOf(build({ ...base, ...(members as Partial<PaymentProvider>) }))).toBeUndefined();
  });

  it('refuses a scorer for an atomic rail and accepts one for a separate rail', () => {
    expect(codeOf(build({ ...base, lifecycle: ATOMIC, charge: settledCharge }, scorer))).toBe(
      'CONFIG_INVALID',
    );
    expect(
      codeOf(build({ ...base, lifecycle: SEPARATE, charge: settledCharge }, scorer)),
    ).toBeUndefined();
  });
});

describe('the settlement order', () => {
  it('reads paymentFlow before the deprecated key and keeps configDigest unchanged', () => {
    const resource = makeResource({
      pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
      paymentMethods: ['x402'],
    });
    const requirement: PaymentRequirement = {
      id: 'requirement-1',
      requestId: 'req-1',
      resourceId: 'res-1',
      provider: 'x402',
      amount: '0.01',
      currency: 'USDC',
      challenge: { provider: 'x402', version: '2', accepts: [] },
    };
    const deprecated = configDigest(resource, {
      ...requirement,
      metadata: { settleAfterBackend: true },
    });

    expect(configDigest(resource, { ...requirement, paymentFlow: 'authorization' })).toBe(
      deprecated,
    );
    expect(
      configDigest(resource, {
        ...requirement,
        paymentFlow: 'upfront',
        metadata: { settleAfterBackend: true },
      }),
    ).toBe(configDigest(resource, requirement));
    expect(deprecated).not.toBe(configDigest(resource, requirement));
  });
});
