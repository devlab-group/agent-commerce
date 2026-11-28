/**
 * Verify that scoring runs once after verification and reservation, before
 * settlement or the backend call, and that delivery proceeds even on a decline
 */
import { describe, expect, it } from 'vitest';
import type { CommerceEvent } from '../../../../src/core/domain/event';
import type { CanonicalRequest } from '../../../../src/core/domain/request';
import { createExecutionPipeline } from '../../../../src/core/execution/pipeline';
import type {
  PaymentScoreInput,
  PaymentScorer,
} from '../../../../src/core/execution/pipeline/context';
import { createResourceRegistry } from '../../../../src/core/execution/registry';
import type { Clock } from '../../../../src/core/interfaces/runtime';
import {
  createCapturingLogger,
  createFakeBackendExecutor,
  createFakeIdGenerator,
  createFakePaymentProvider,
  createFakeStore,
  type FakePaymentProviderOptions,
  makeResource,
} from './helpers';

const PAID = {
  id: 'res-1',
  pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
  paymentMethods: ['x402'],
} as const;

const SCORED = {
  outcome: 'scored',
  score: 100,
  decision: 'decline',
  decisionId: 'dec_1',
} as const;

function paidRequest(overrides: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    requestId: 'req-1',
    resourceId: 'res-1',
    input: {},
    protocol: 'http',
    receivedAt: '2026-01-01T00:00:00.000Z',
    payment: { method: 'x402', payload: 'proof' },
    ...overrides,
  };
}

function setup(
  options: {
    readonly settleAfterBackend?: boolean;
    readonly score?: PaymentScorer['score'];
    readonly scorerFor?: 'x402' | 'mpp';
    readonly provider?: FakePaymentProviderOptions;
    readonly free?: boolean;
  } = {},
) {
  const order: string[] = [];
  const inputs: PaymentScoreInput[] = [];
  // The scorer advances the test clock so the recorded duration is deterministic
  let now = 0;
  const clock: Clock = {
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    nowIso: () => '2026-01-01T00:00:00.000Z',
    monotonicMs: () => now,
  };
  const scorer: PaymentScorer = {
    name: 'test-scorer',
    async score(input) {
      order.push('score');
      inputs.push(input);
      now += 120;
      return options.score === undefined ? SCORED : options.score(input);
    },
    observe: () => {},
    close: async () => {},
  };
  const store = createFakeStore();
  const reserve = store.reservePaymentAttempt;
  store.reservePaymentAttempt = (reservation) => {
    order.push('reserve');
    return reserve(reservation);
  };
  const logger = createCapturingLogger();
  const pipeline = createExecutionPipeline({
    resources: createResourceRegistry([makeResource(options.free ? { id: 'res-1' } : PAID)]),
    paymentProviders: [
      createFakePaymentProvider({
        ...(options.settleAfterBackend
          ? { requirementMetadata: { settleAfterBackend: true } }
          : {}),
        verify: async () => {
          order.push('verify');
          return {
            status: 'verified',
            provider: 'x402',
            amount: '0.01',
            currency: 'USDC',
            payer: '0xBUYER',
            replayKey: 'replay-key-1',
          };
        },
        settle: async () => {
          order.push('settle');
          return {
            status: 'settled',
            provider: 'x402',
            amount: '0.01',
            currency: 'USDC',
            externalReference: 'tx-1',
          };
        },
        ...options.provider,
      }),
    ],
    store,
    backend: createFakeBackendExecutor(async () => {
      order.push('backend');
      return { status: 200, headers: {}, body: { report: 'ok' }, durationMs: 1 };
    }),
    events: store,
    logger,
    clock,
    ids: createFakeIdGenerator(),
    scorers: { [options.scorerFor ?? 'x402']: scorer },
  });
  return { pipeline, store, order, inputs, logger };
}

const verified = (events: readonly CommerceEvent[]) =>
  events.filter((event) => event.type === 'payment.verified');

describe.each([
  ['upfront', false, ['verify', 'reserve', 'score', 'settle', 'backend']],
  ['authorization', true, ['verify', 'reserve', 'score', 'backend', 'settle']],
])('a scored payment, %s flow', (_flow, settleAfterBackend, expectedOrder) => {
  it('scores once after the reservation, then settles and delivers whatever the score', async () => {
    const { pipeline, store, order, inputs } = setup({ settleAfterBackend });

    const outcome = await pipeline.execute(paidRequest());

    expect(order).toEqual(expectedOrder);
    expect(outcome).toMatchObject({ kind: 'delivered', payment: { externalReference: 'tx-1' } });
    expect([...store.attempts.values()][0]?.status).toBe('settled');
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({
      payment: { method: 'x402', payload: 'proof' },
      requirement: { id: 'requirement-1', provider: 'x402' },
      verification: { status: 'verified', payer: '0xBUYER', replayKey: 'replay-key-1' },
      requestId: 'req-1',
      transactionId: store.events[0]?.transactionId,
    });
  });
});

describe('the recorded entry', () => {
  it('records the entry with the scorer name and duration on payment.verified', async () => {
    const { pipeline, store } = setup();

    await pipeline.execute(paidRequest());

    expect(verified(store.events).map((event) => event.data)).toEqual([
      { score: { ...SCORED, scorer: 'test-scorer', durationMs: 120 } },
    ]);
  });

  it('records nothing when the scorer did not send the payment', async () => {
    const { pipeline, store } = setup({ score: async () => undefined });

    const outcome = await pipeline.execute(paidRequest());

    expect(outcome.kind).toBe('delivered');
    expect(verified(store.events)).toHaveLength(1);
    expect(verified(store.events)[0]).not.toHaveProperty('data');
  });

  it.each([
    ['upfront', false],
    ['authorization', true],
  ])(
    'records hook-error for a throwing scorer and still settles, %s flow',
    async (_flow, settleAfterBackend) => {
      const { pipeline, store, logger } = setup({
        settleAfterBackend,
        score: async () => {
          throw new Error('scorer bug');
        },
      });

      const outcome = await pipeline.execute(paidRequest());

      expect(outcome).toMatchObject({ kind: 'delivered', payment: { externalReference: 'tx-1' } });
      expect([...store.attempts.values()][0]?.status).toBe('settled');
      expect(verified(store.events).map((event) => event.data)).toEqual([
        {
          score: {
            outcome: 'failed',
            reason: 'hook-error',
            scorer: 'test-scorer',
            durationMs: 120,
          },
        },
      ]);
      expect(logger.errors).toEqual([
        expect.objectContaining({
          obj: expect.objectContaining({ scorer: 'test-scorer', requestId: 'req-1' }),
        }),
      ]);
    },
  );
});

describe('payments the scorer never sees', () => {
  it('a request without a proof gets the challenge', async () => {
    const { pipeline, inputs } = setup();
    const { payment: _, ...unpaid } = paidRequest();

    expect((await pipeline.execute(unpaid)).kind).toBe('payment-required');
    expect(inputs).toEqual([]);
  });

  it('a refused proof', async () => {
    const { pipeline, inputs, store } = setup({
      provider: {
        verify: async () => ({
          status: 'rejected',
          provider: 'x402',
          amount: '0.01',
          currency: 'USDC',
          rejectionReason: 'invalid_signature',
        }),
      },
    });

    await expect(pipeline.execute(paidRequest())).rejects.toMatchObject({
      code: 'PAYMENT_INVALID',
    });
    expect(inputs).toEqual([]);
    expect(verified(store.events)).toEqual([]);
  });

  it('a replay of a proof already reserved', async () => {
    const { pipeline, inputs } = setup();

    await pipeline.execute(paidRequest());
    await expect(pipeline.execute(paidRequest({ requestId: 'req-2' }))).rejects.toMatchObject({
      code: 'PAYMENT_REPLAYED',
    });
    expect(inputs.map((input) => input.requestId)).toEqual(['req-1']);
  });

  it('a free resource', async () => {
    const { pipeline, inputs } = setup({ free: true });

    expect((await pipeline.execute(paidRequest())).kind).toBe('delivered');
    expect(inputs).toEqual([]);
  });

  it('a payment through a provider without a scorer', async () => {
    const { pipeline, store, inputs } = setup({ scorerFor: 'mpp' });

    expect((await pipeline.execute(paidRequest())).kind).toBe('delivered');
    expect(inputs).toEqual([]);
    expect(verified(store.events)[0]).not.toHaveProperty('data');
  });
});
