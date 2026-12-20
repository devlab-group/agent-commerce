/**
 * Authorization is a gate on settlement, so these tests assert call counts and
 * ordering rather than return values: "the resource was refused" is worth
 * little if the payment settled on the way to refusing it
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthorizationMethodName } from '../../../../src/core/domain/common';
import type { CommerceEvent } from '../../../../src/core/domain/event';
import type {
  CanonicalRequest,
  DeliveredOutcome,
  PaymentRequiredOutcome,
} from '../../../../src/core/domain/request';
import {
  authorizationReceiptOf,
  toDeliverySummary,
  toErrorEnvelope,
} from '../../../../src/core/domain/wire';
import { CommerceError, isCommerceError } from '../../../../src/core/errors';
import {
  type CreateExecutionPipelineOptions,
  createExecutionPipeline,
} from '../../../../src/core/execution/pipeline';
import type {
  AuthorizationReceiptIssuer,
  IssuedAuthorizationReceipt,
  SettledPurchase,
} from '../../../../src/core/execution/pipeline/context';
import { runReconcile } from '../../../../src/core/execution/reconcile';
import { createResourceRegistry } from '../../../../src/core/execution/registry';
import { createSqliteReceiptStore } from '../../../../src/storage/receipts';
import {
  createCapturingLogger,
  createFakeAuthorizationProvider,
  createFakeBackendExecutor,
  createFakeClock,
  createFakeIdGenerator,
  createFakePaymentProvider,
  createFakeStore,
  type FakePaymentProviderOptions,
  type FakeStore,
  makeResource,
} from './helpers';

const PAID = {
  pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
  paymentMethods: ['x402'],
  authorization: { required: ['ap2'] },
} as const;

// Omits a key outright: `exactOptionalPropertyTypes` refuses an explicit undefined
function without(
  request: CanonicalRequest,
  ...keys: readonly ('payment' | 'authorization')[]
): CanonicalRequest {
  const copy = { ...request };
  for (const key of keys) delete copy[key];
  return copy;
}

function makeRequest(overrides: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    requestId: 'req-1',
    resourceId: 'res-1',
    input: { city: 'berlin' },
    protocol: 'http',
    receivedAt: '2026-01-01T00:00:00.000Z',
    payment: { method: 'x402', payload: 'proof' },
    authorization: { method: 'ap2', payload: 'mandate~disclosure~' },
    ...overrides,
  };
}

function buildPipeline(overrides: Partial<CreateExecutionPipelineOptions> & { store?: FakeStore }) {
  const store = overrides.store ?? createFakeStore();
  return {
    store,
    pipeline: createExecutionPipeline({
      resources: createResourceRegistry([makeResource({ ...PAID })]),
      paymentProviders: [createFakePaymentProvider()],
      backend: createFakeBackendExecutor(),
      logger: createCapturingLogger(),
      clock: createFakeClock(),
      ids: createFakeIdGenerator(),
      ...overrides,
      store,
      events: store,
    }),
  };
}

function codeOf(error: unknown): string {
  return isCommerceError(error) ? error.code : `not-a-commerce-error:${String(error)}`;
}

function types(store: FakeStore): string[] {
  return store.events.map((e: CommerceEvent) => e.type);
}

describe('execution pipeline authorization', () => {
  it('advertises the authorization requirement with the payment challenge', async () => {
    const auth = createFakeAuthorizationProvider({
      requirement: { method: 'ap2', version: '0.2.0', profile: 'agent-commerce/ap2/checkout/v1' },
    });
    const { pipeline } = buildPipeline({ authorizationProviders: [auth] });

    const outcome = (await pipeline.execute(
      without(makeRequest(), 'payment', 'authorization'),
    )) as PaymentRequiredOutcome;

    expect(outcome.kind).toBe('payment-required');
    expect(outcome.authorization).toEqual([
      { method: 'ap2', version: '0.2.0', profile: 'agent-commerce/ap2/checkout/v1' },
    ]);
    expect(auth.calls).toEqual([]);
  });

  it('leaves the challenge untouched for a paid resource that requires no authorization', async () => {
    const auth = createFakeAuthorizationProvider();
    const { pipeline } = buildPipeline({
      resources: createResourceRegistry([
        makeResource({ pricing: PAID.pricing, paymentMethods: ['x402'] }),
      ]),
      authorizationProviders: [auth],
    });

    const outcome = (await pipeline.execute(
      without(makeRequest(), 'payment', 'authorization'),
    )) as PaymentRequiredOutcome;

    expect(outcome.authorization).toBeUndefined();
  });

  it('settles, consumes and delivers in that order on the happy path', async () => {
    const order: string[] = [];
    const auth = createFakeAuthorizationProvider({
      onCall: (action) => order.push(`auth.${action}`),
    });
    const store = createFakeStore({
      reservePaymentAttempt: async (reservation) => {
        order.push('store.reservePaymentAttempt');
        return {
          id: 'attempt-1',
          requestId: reservation.requestId,
          resourceId: reservation.resourceId,
          provider: reservation.provider,
          replayKey: reservation.replayKey,
          status: 'reserved',
          amount: reservation.amount,
          currency: reservation.currency,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
      },
    });
    const payment = createFakePaymentProvider({
      verify: async () => {
        order.push('payment.verify');
        return {
          status: 'verified',
          provider: 'x402',
          amount: '0.01',
          currency: 'USDC',
          replayKey: 'replay-key-1',
        };
      },
      settle: async () => {
        order.push('payment.settle');
        return { status: 'settled', provider: 'x402', amount: '0.01', currency: 'USDC' };
      },
    });
    const { pipeline } = buildPipeline({
      store,
      paymentProviders: [payment],
      authorizationProviders: [auth],
      backend: createFakeBackendExecutor(async () => {
        order.push('backend.call');
        return { status: 200, headers: {}, body: { ok: true }, durationMs: 1 };
      }),
    });

    const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

    expect(outcome.kind).toBe('delivered');
    expect(order).toEqual([
      'payment.verify',
      'auth.verifyAndReserve',
      'store.reservePaymentAttempt',
      'payment.settle',
      'auth.consume',
      'backend.call',
    ]);
  });

  it('binds the proof to the validated input and the resolved price', async () => {
    const auth = createFakeAuthorizationProvider();
    const { pipeline } = buildPipeline({ authorizationProviders: [auth] });

    await pipeline.execute(makeRequest({ input: { city: 'berlin', _payment: 'proof' } }));

    const context = auth.contexts[0];
    expect(context?.resourceId).toBe('res-1');
    // Reserved wire fields stripped: the provider hashes this, and the backend
    // is called with the same bytes
    expect(context?.input).toEqual({ city: 'berlin' });
    expect(context?.requirement.amount).toBe('0.01');
    expect(context?.requirement.currency).toBe('USDC');
    expect(context?.submission).toEqual({ method: 'ap2', payload: 'mandate~disclosure~' });
  });

  it('records a digest on the receipt and never the reservation handle', async () => {
    const auth = createFakeAuthorizationProvider();
    const { pipeline, store } = buildPipeline({ authorizationProviders: [auth] });

    const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

    expect(outcome.receipt.authorization).toEqual({
      method: 'ap2',
      reference: 'sha256:REFERENCE',
      metadata: { checkoutId: 'checkout-1' },
    });
    expect(JSON.stringify(store.receipts[0])).not.toContain('reservation-1');
    expect(JSON.stringify(store.receipts[0])).not.toContain('mandate~disclosure~');
  });

  it('emits authorization.verified between payment verification and settlement', async () => {
    const auth = createFakeAuthorizationProvider();
    const { pipeline, store } = buildPipeline({ authorizationProviders: [auth] });

    await pipeline.execute(makeRequest());

    expect(types(store)).toEqual([
      'resource.requested',
      'authorization.verified',
      'payment.verified',
      'payment.settled',
      'backend.called',
      'resource.delivered',
    ]);
    const verified = store.events.find((e) => e.type === 'authorization.verified');
    expect(verified?.data).toEqual({ method: 'ap2', reference: 'sha256:REFERENCE' });
  });

  describe('refusals before any money moves', () => {
    it('refuses a request with no authorization at all', async () => {
      const auth = createFakeAuthorizationProvider();
      let settled = 0;
      let backendCalls = 0;
      const { pipeline, store } = buildPipeline({
        authorizationProviders: [auth],
        paymentProviders: [
          createFakePaymentProvider({
            settle: async () => {
              settled += 1;
              return { status: 'settled', provider: 'x402', amount: '0.01', currency: 'USDC' };
            },
          }),
        ],
        backend: createFakeBackendExecutor(async () => {
          backendCalls += 1;
          return { status: 200, headers: {}, body: {}, durationMs: 1 };
        }),
      });

      await expect(pipeline.execute(without(makeRequest(), 'authorization'))).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'AUTHORIZATION_REQUIRED',
      );
      expect(settled).toBe(0);
      expect(backendCalls).toBe(0);
      expect(auth.calls).toEqual([]);
      expect(store.attempts.size).toBe(0);
      expect(types(store)).toContain('authorization.rejected');
    });

    it('refuses a proof presented under a method the resource does not require', async () => {
      const auth = createFakeAuthorizationProvider();
      const { pipeline } = buildPipeline({ authorizationProviders: [auth] });

      await expect(
        pipeline.execute(
          makeRequest({
            authorization: { method: 'other' as 'ap2', payload: 'x' },
          }),
        ),
      ).rejects.toSatisfy((error: unknown) => codeOf(error) === 'AUTHORIZATION_REQUIRED');
      expect(auth.calls).toEqual([]);
    });

    it('refuses a resource requiring two methods, since one request carries one proof', async () => {
      // `AuthorizationMethodName` has one member, so the cast stands in for a
      // second method and pins that it is refused rather than skipped
      const second = 'mock' as AuthorizationMethodName;
      const ap2 = createFakeAuthorizationProvider();
      const other = createFakeAuthorizationProvider({ name: second });
      const { pipeline } = buildPipeline({
        resources: createResourceRegistry([
          makeResource({
            pricing: PAID.pricing,
            paymentMethods: ['x402'],
            authorization: { required: ['ap2', second] },
          }),
        ]),
        authorizationProviders: [ap2, other],
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'AUTHORIZATION_REQUIRED',
      );
      expect(ap2.calls).toEqual([]);
      expect(other.calls).toEqual([]);
    });

    it('names the unsatisfied methods, not the satisfied one', async () => {
      const second = 'mock' as AuthorizationMethodName;
      const { pipeline } = buildPipeline({
        resources: createResourceRegistry([
          makeResource({
            pricing: PAID.pricing,
            paymentMethods: ['x402'],
            authorization: { required: ['ap2', second] },
          }),
        ]),
        authorizationProviders: [
          createFakeAuthorizationProvider(),
          createFakeAuthorizationProvider({ name: second }),
        ],
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) =>
          isCommerceError(error) &&
          JSON.stringify(error.details?.['missing']) === JSON.stringify(['mock']),
      );
    });

    it('propagates an invalid proof as AUTHORIZATION_INVALID, with no settlement', async () => {
      let settled = 0;
      const auth = createFakeAuthorizationProvider({
        verifyAndReserve: async () => {
          throw new CommerceError('AUTHORIZATION_INVALID', 'mandate rejected');
        },
      });
      const { pipeline, store } = buildPipeline({
        authorizationProviders: [auth],
        paymentProviders: [
          createFakePaymentProvider({
            settle: async () => {
              settled += 1;
              return { status: 'settled', provider: 'x402', amount: '0.01', currency: 'USDC' };
            },
          }),
        ],
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'AUTHORIZATION_INVALID',
      );
      expect(settled).toBe(0);
      expect(store.attempts.size).toBe(0);
      expect(auth.calls).toEqual(['verifyAndReserve']);
      const rejected = store.events.find((e) => e.type === 'authorization.rejected');
      expect(rejected?.data).toEqual({ reason: 'AUTHORIZATION_INVALID', method: 'ap2' });
    });

    it('propagates a replayed proof as AUTHORIZATION_REPLAYED', async () => {
      const auth = createFakeAuthorizationProvider({
        verifyAndReserve: async () => {
          throw new CommerceError('AUTHORIZATION_REPLAYED', 'already spent');
        },
      });
      const { pipeline } = buildPipeline({ authorizationProviders: [auth] });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'AUTHORIZATION_REPLAYED',
      );
    });

    it('reports an untyped provider failure as unavailable, not as a bad proof', async () => {
      const auth = createFakeAuthorizationProvider({
        verifyAndReserve: async () => {
          throw new Error('sqlite: database is locked');
        },
      });
      const { pipeline } = buildPipeline({ authorizationProviders: [auth] });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'AUTHORIZATION_PROVIDER_UNAVAILABLE',
      );
    });

    it('never reserves a proof for a payment that failed verification', async () => {
      const auth = createFakeAuthorizationProvider();
      const { pipeline } = buildPipeline({
        authorizationProviders: [auth],
        paymentProviders: [
          createFakePaymentProvider({
            verify: async () => ({
              status: 'rejected',
              provider: 'x402',
              amount: '0.01',
              currency: 'USDC',
              // Without a replay key the missing-key guard would refuse it too
              replayKey: 'replay-rejected',
              rejectionReason: 'wrong amount',
            }),
          }),
        ],
      });

      await expect(pipeline.execute(makeRequest())).rejects.toMatchObject({
        code: 'PAYMENT_INVALID',
        message: 'wrong amount',
      });
      expect(auth.calls).toEqual([]);
    });

    it('refuses a resource requiring a method no provider implements', async () => {
      let createRequirementCalls = 0;
      const { pipeline } = buildPipeline({
        authorizationProviders: [],
        paymentProviders: [
          createFakePaymentProvider({
            createRequirement: async (ctx) => {
              createRequirementCalls += 1;
              return {
                id: 'r',
                requestId: ctx.requestId,
                resourceId: ctx.resource.id,
                provider: 'x402',
                amount: ctx.amount,
                currency: ctx.currency,
                destination: '0xM',
                challenge: { provider: 'x402', version: '1', accepts: [] },
              };
            },
          }),
        ],
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'CONFIG_INVALID',
      );
      expect(createRequirementCalls).toBe(0);
    });

    it('refuses a free resource that requires authorization rather than serving it unchecked', async () => {
      const auth = createFakeAuthorizationProvider();
      let backendCalls = 0;
      const { pipeline } = buildPipeline({
        resources: createResourceRegistry([
          makeResource({ pricing: { type: 'free' }, authorization: { required: ['ap2'] } }),
        ]),
        authorizationProviders: [auth],
        backend: createFakeBackendExecutor(async () => {
          backendCalls += 1;
          return { status: 200, headers: {}, body: {}, durationMs: 1 };
        }),
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'CONFIG_INVALID',
      );
      expect(backendCalls).toBe(0);
      expect(auth.calls).toEqual([]);
    });
  });

  describe('finalization', () => {
    it('releases the reservation when the payment replay key is already spent', async () => {
      let settled = 0;
      const auth = createFakeAuthorizationProvider();
      const { pipeline } = buildPipeline({
        authorizationProviders: [auth],
        store: createFakeStore({
          reservePaymentAttempt: async () => {
            throw new CommerceError('PAYMENT_REPLAYED', 'already reserved');
          },
        }),
        paymentProviders: [
          createFakePaymentProvider({
            settle: async () => {
              settled += 1;
              return { status: 'settled', provider: 'x402', amount: '0.01', currency: 'USDC' };
            },
          }),
        ],
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'PAYMENT_REPLAYED',
      );
      expect(auth.calls).toEqual(['verifyAndReserve', 'release']);
      expect(settled).toBe(0);
    });

    it('releases the reservation when settlement is definitively rejected', async () => {
      const auth = createFakeAuthorizationProvider();
      const { pipeline } = buildPipeline({
        authorizationProviders: [auth],
        paymentProviders: [
          createFakePaymentProvider({
            settle: async () => ({
              status: 'rejected',
              provider: 'x402',
              amount: '0.01',
              currency: 'USDC',
              rejectionReason: 'insufficient balance',
            }),
          }),
        ],
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'PAYMENT_SETTLEMENT_FAILED',
      );
      expect(auth.calls).toEqual(['verifyAndReserve', 'release']);
    });

    it('keeps the reservation when settlement throws with no hash and no verdict', async () => {
      const auth = createFakeAuthorizationProvider();
      let backendCalls = 0;
      const { pipeline } = buildPipeline({
        authorizationProviders: [auth],
        backend: createFakeBackendExecutor(async () => {
          backendCalls += 1;
          return { status: 200, body: {}, headers: {}, durationMs: 0 };
        }),
        paymentProviders: [
          createFakePaymentProvider({
            settle: async () => {
              throw new Error('facilitator refused the request');
            },
          }),
        ],
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'PAYMENT_SETTLEMENT_FAILED',
      );
      // A throw is not a verdict, hash or no hash. Releasing here would hand
      // back a mandate that a fresh payment authorization can spend again,
      // against a charge that may already have landed.
      expect(auth.calls).toEqual(['verifyAndReserve', 'markUncertain']);
      expect(backendCalls).toBe(0);
    });

    it('marks the reservation uncertain when a broadcast settlement was never confirmed', async () => {
      const auth = createFakeAuthorizationProvider();
      const { pipeline } = buildPipeline({
        authorizationProviders: [auth],
        paymentProviders: [
          createFakePaymentProvider({
            settle: async () => {
              throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'confirmation timed out', {
                details: { transactionHash: '0xabc' },
              });
            },
          }),
        ],
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'PAYMENT_SETTLEMENT_FAILED',
      );
      // Not released: the buyer's funds may already have moved, and a released
      // mandate is spendable again
      expect(auth.calls).toEqual(['verifyAndReserve', 'markUncertain']);
    });

    it('keeps the reservation consumed when the backend fails after settlement', async () => {
      const auth = createFakeAuthorizationProvider();
      const { pipeline, store } = buildPipeline({
        authorizationProviders: [auth],
        backend: createFakeBackendExecutor(async () => {
          throw new CommerceError('BACKEND_ERROR', 'merchant returned 500', {
            details: { status: 500 },
          });
        }),
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'BACKEND_ERROR',
      );
      expect(auth.calls).toEqual(['verifyAndReserve', 'consume']);
      expect(store.receipts[0]?.authorization?.reference).toBe('sha256:REFERENCE');
    });

    it('delivers even when consuming the reservation fails', async () => {
      const logger = createCapturingLogger();
      const auth = createFakeAuthorizationProvider({
        consume: async () => {
          throw new Error('sqlite: disk I/O error');
        },
      });
      const { pipeline } = buildPipeline({ authorizationProviders: [auth], logger });

      const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

      expect(outcome.kind).toBe('delivered');
      expect(logger.errors.some((e) => e.obj['action'] === 'consume')).toBe(true);
    });

    it('does not mask the original failure when releasing the reservation fails', async () => {
      const auth = createFakeAuthorizationProvider({
        release: async () => {
          throw new Error('sqlite: disk I/O error');
        },
      });
      const { pipeline } = buildPipeline({
        authorizationProviders: [auth],
        paymentProviders: [
          createFakePaymentProvider({
            settle: async () => ({
              status: 'rejected',
              provider: 'x402',
              amount: '0.01',
              currency: 'USDC',
            }),
          }),
        ],
      });

      await expect(pipeline.execute(makeRequest())).rejects.toSatisfy(
        (error: unknown) => codeOf(error) === 'PAYMENT_SETTLEMENT_FAILED',
      );
    });
  });

  it('leaves a paid resource without authorization exactly as it was', async () => {
    const auth = createFakeAuthorizationProvider();
    const { pipeline, store } = buildPipeline({
      resources: createResourceRegistry([
        makeResource({ pricing: PAID.pricing, paymentMethods: ['x402'] }),
      ]),
      authorizationProviders: [auth],
    });

    const outcome = (await pipeline.execute(
      without(makeRequest(), 'authorization'),
    )) as DeliveredOutcome;

    expect(outcome.kind).toBe('delivered');
    expect(auth.calls).toEqual([]);
    expect(outcome.receipt.authorization).toBeUndefined();
    expect(types(store)).not.toContain('authorization.verified');
  });
});

describe('execution pipeline offer selection', () => {
  it('selects the offer first, then binds the mandate, the reservation and settlement to it', async () => {
    const calls: string[] = [];
    const seen: Record<string, unknown> = {};
    const base = createFakePaymentProvider({
      createRequirement: async (ctx) => ({
        id: 'requirement-1',
        requestId: ctx.requestId,
        resourceId: ctx.resource.id,
        provider: 'x402',
        amount: ctx.amount,
        currency: ctx.currency,
        challenge: { provider: 'x402', version: '2', accepts: [{ offer: 0 }, { offer: 1 }] },
      }),
    });
    const provider = {
      ...base,
      async selectRequirement(ctx: Parameters<NonNullable<typeof base.selectRequirement>>[0]) {
        calls.push('select');
        return {
          ...ctx.requirement,
          destination: '0xSECOND',
          network: 'eip155:2',
          asset: '0xTOKEN2',
        };
      },
      async verify(ctx: Parameters<typeof base.verify>[0]) {
        calls.push('verify');
        seen['verify'] = ctx.requirement.destination;
        return base.verify(ctx);
      },
      async settle(ctx: Parameters<typeof base.settle>[0]) {
        calls.push('settle');
        seen['settle'] = ctx.requirement.destination;
        return base.settle(ctx);
      },
    };
    const auth = createFakeAuthorizationProvider();
    const { pipeline } = buildPipeline({
      paymentProviders: [provider],
      authorizationProviders: [auth],
    });

    const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

    expect(outcome.kind).toBe('delivered');
    expect(calls).toEqual(['select', 'verify', 'settle']);
    expect(seen).toEqual({ verify: '0xSECOND', settle: '0xSECOND' });
    // The mandate is checked against the chosen offer, not the full challenge
    expect(auth.contexts[0]?.requirement).toMatchObject({
      destination: '0xSECOND',
      network: 'eip155:2',
      asset: '0xTOKEN2',
    });
  });
});

type IssueAnswer = (purchase: SettledPurchase) => Promise<IssuedAuthorizationReceipt>;

const label = (purchase: SettledPurchase) => (purchase.delivered ? 'delivered' : 'undelivered');

const signed: IssueAnswer = async (purchase) => ({
  receipt: `jws-${label(purchase)}`,
  storeFailed: false,
});

function fakeIssuer(answer: IssueAnswer = signed) {
  const issued: unknown[][] = [];
  const issuer: AuthorizationReceiptIssuer = {
    async issue(reservationId, purchase) {
      issued.push([reservationId, purchase]);
      return answer(purchase);
    },
  };
  return { issuer, issued };
}

interface ReceiptSetup {
  readonly answer?: IssueAnswer;
  readonly settle?: FakePaymentProviderOptions['settle'];
  readonly backendFails?: boolean;
  readonly verifyAndReserve?: () => Promise<never>;
}

// Exercise both settlement flows with a provider that issues authorization receipts
function receiptPipeline(flow: 'upfront' | 'authorization', options: ReceiptSetup = {}) {
  const order: string[] = [];
  const { issuer, issued } = fakeIssuer(async (purchase) => {
    order.push(`issue.${label(purchase)}`);
    return (options.answer ?? signed)(purchase);
  });
  const auth = createFakeAuthorizationProvider({
    onCall: (action) => order.push(`auth.${action}`),
    ...(options.verifyAndReserve !== undefined
      ? { verifyAndReserve: options.verifyAndReserve }
      : {}),
  });
  const provider = { ...auth, receipts: issuer };
  const logger = createCapturingLogger();
  const built = buildPipeline({
    authorizationProviders: [provider],
    paymentProviders: [
      createFakePaymentProvider({
        ...(flow === 'authorization' ? { requirementMetadata: { settleAfterBackend: true } } : {}),
        ...(options.settle !== undefined ? { settle: options.settle } : {}),
      }),
    ],
    backend: createFakeBackendExecutor(async () => {
      order.push('backend');
      if (options.backendFails) {
        throw new CommerceError('BACKEND_ERROR', 'merchant returned 500', {
          details: { status: 500 },
        });
      }
      return { status: 200, body: { ok: true }, headers: {}, durationMs: 1 };
    }),
    logger,
  });
  return { ...built, auth, issued, order, logger };
}

async function refusal(run: Promise<unknown>): Promise<CommerceError> {
  try {
    await run;
  } catch (error) {
    if (isCommerceError(error)) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

const rejectedSettlement = async () =>
  ({ status: 'rejected', provider: 'x402', amount: '0.01', currency: 'USDC' }) as const;

describe('authorization receipts', () => {
  describe.each(['upfront', 'authorization'] as const)('%s flow', (flow) => {
    it('signs Success once after consuming, onto the delivered receipt the store keeps', async () => {
      const { pipeline, store, issued, order } = receiptPipeline(flow);

      const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

      expect(issued).toEqual([
        [
          'reservation-1',
          { requestId: 'req-1', transactionId: outcome.transactionId, delivered: true },
        ],
      ]);
      expect(authorizationReceiptOf(outcome)).toBe('jws-delivered');
      expect(outcome.receipt.authorization).toEqual({
        method: 'ap2',
        reference: 'sha256:REFERENCE',
        metadata: { checkoutId: 'checkout-1', signedReceipt: 'jws-delivered' },
      });
      expect(store.receipts).toEqual([outcome.receipt]);
      expect(order).toEqual(
        flow === 'upfront'
          ? ['auth.verifyAndReserve', 'auth.consume', 'backend', 'issue.delivered']
          : ['auth.verifyAndReserve', 'backend', 'auth.consume', 'issue.delivered'],
      );
      expect(outcome.persistenceFailures).toBeUndefined();
    });

    it.each([
      ['refused', rejectedSettlement, 'PAYMENT_SETTLEMENT_FAILED', 'release'],
      [
        'not submitted',
        async () => {
          throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'facilitator down', {
            details: { settlementNotSubmitted: true },
          });
        },
        'PAYMENT_PROVIDER_UNAVAILABLE',
        'release',
      ],
      [
        'uncertain',
        async () => {
          throw new Error('confirmation timed out');
        },
        'PAYMENT_SETTLEMENT_FAILED',
        'markUncertain',
      ],
    ] as const)('signs nothing when settlement is %s', async (_name, settle, code, action) => {
      const { pipeline, issued, auth } = receiptPipeline(flow, { settle });

      const error = await refusal(pipeline.execute(makeRequest()));

      expect(error.code).toBe(code);
      expect(authorizationReceiptOf(error)).toBeUndefined();
      expect(auth.calls).toEqual(['verifyAndReserve', action]);
      expect(issued).toEqual([]);
    });

    it.each([
      ['throws', async () => Promise.reject(new Error('receipt store locked'))],
      ['cannot sign', async () => ({ storeFailed: false })],
    ] as const)('delivers without a receipt when the issuer %s', async (name, answer) => {
      const { pipeline, store, logger } = receiptPipeline(flow, { answer });

      const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

      expect(outcome.kind).toBe('delivered');
      expect(authorizationReceiptOf(outcome)).toBeUndefined();
      // Writing `null` keeps redelivery from falling back to `metadata.receipt`
      expect(store.receipts[0]?.authorization?.metadata).toEqual({
        checkoutId: 'checkout-1',
        signedReceipt: null,
      });
      expect(outcome.persistenceFailures).toBeUndefined();
      expect(logger.errors.length).toBe(name === 'throws' ? 1 : 0);
    });

    it('delivers with the receipt and reports a failed receipt write', async () => {
      const { pipeline, store } = receiptPipeline(flow, {
        answer: async (purchase) => ({ receipt: `jws-${label(purchase)}`, storeFailed: true }),
      });

      const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

      expect(authorizationReceiptOf(outcome)).toBe('jws-delivered');
      expect(outcome.persistenceFailures).toEqual(['authorization-receipt']);
      // A failed authorization receipt write still allows the commerce receipt to be saved
      expect(toDeliverySummary(outcome).receiptCommitted).toBeUndefined();
      expect(store.events.find((e) => e.type === 'resource.delivered')?.data).toEqual({
        persistenceFailures: ['authorization-receipt'],
      });
    });
  });

  it('signs Success marked undelivered when the backend fails after upfront settlement', async () => {
    const { pipeline, store, issued } = receiptPipeline('upfront', { backendFails: true });

    const error = await refusal(pipeline.execute(makeRequest()));

    expect(error.code).toBe('BACKEND_ERROR');
    expect(issued).toEqual([
      [
        'reservation-1',
        { requestId: 'req-1', transactionId: store.receipts[0]?.transactionId, delivered: false },
      ],
    ]);
    expect(authorizationReceiptOf(error)).toBe('jws-undelivered');
    expect(store.receipts[0]?.metadata).toMatchObject({ delivered: false });
    expect(store.receipts[0]?.authorization?.metadata).toEqual({
      checkoutId: 'checkout-1',
      signedReceipt: 'jws-undelivered',
    });
    const envelope = toErrorEnvelope(error);
    expect(envelope.details).not.toHaveProperty('authorizationReceipt');
    expect(envelope.details).toHaveProperty('payment');
  });

  it('keeps BACKEND_ERROR when the issuer throws after upfront settlement', async () => {
    const { pipeline } = receiptPipeline('upfront', {
      backendFails: true,
      answer: async () => Promise.reject(new Error('receipt store locked')),
    });

    const error = await refusal(pipeline.execute(makeRequest()));

    expect(error.code).toBe('BACKEND_ERROR');
    expect(error.details).not.toHaveProperty('authorizationReceipt');
  });

  it('signs nothing when the backend fails before settlement in the authorization flow', async () => {
    const { pipeline, issued, auth } = receiptPipeline('authorization', { backendFails: true });

    const error = await refusal(pipeline.execute(makeRequest()));

    expect(error.code).toBe('BACKEND_ERROR');
    expect(authorizationReceiptOf(error)).toBeUndefined();
    expect(auth.calls).toEqual(['verifyAndReserve', 'release']);
    expect(issued).toEqual([]);
  });

  it('signs nothing for a challenge or a missing mandate', async () => {
    const { pipeline, issued } = receiptPipeline('upfront');

    const challenge = await pipeline.execute(without(makeRequest(), 'payment'));
    const missing = await refusal(pipeline.execute(without(makeRequest(), 'authorization')));

    expect(challenge.kind).toBe('payment-required');
    expect(missing.code).toBe('AUTHORIZATION_REQUIRED');
    expect(issued).toEqual([]);
  });

  it.each([
    ['AUTHORIZATION_PROVIDER_UNAVAILABLE', 'replay store locked'],
    ['AUTHORIZATION_REPLAYED', 'mandate already reserved'],
  ] as const)('passes a %s refusal through and signs nothing', async (code, message) => {
    const { pipeline, issued, auth } = receiptPipeline('upfront', {
      verifyAndReserve: async () => {
        throw new CommerceError(code, message);
      },
    });

    const error = await refusal(pipeline.execute(makeRequest()));

    expect(error.code).toBe(code);
    expect(authorizationReceiptOf(error)).toBeUndefined();
    expect(auth.calls).toEqual(['verifyAndReserve']);
    expect(issued).toEqual([]);
  });

  it("keeps a provider refusal's receipt for the adapter and out of the envelope body", async () => {
    const thrown = new CommerceError('AUTHORIZATION_INVALID', 'Mandate refused', {
      details: {
        method: 'ap2',
        reason: 'wrong_audience',
        ap2Error: 'invalid_credential',
        authorizationReceipt: 'jws-refusal',
      },
    });
    const { pipeline, issued } = receiptPipeline('upfront', {
      verifyAndReserve: async () => {
        throw thrown;
      },
    });

    const error = await refusal(pipeline.execute(makeRequest()));

    expect(error).toBe(thrown);
    expect(authorizationReceiptOf(error)).toBe('jws-refusal');
    expect(toErrorEnvelope(error).details).toEqual({
      method: 'ap2',
      reason: 'wrong_audience',
      ap2Error: 'invalid_credential',
    });
    expect(issued).toEqual([]);
  });

  it('signs nothing for a mandate on a resource that requires none', async () => {
    const { issuer, issued } = fakeIssuer();
    const provider = { ...createFakeAuthorizationProvider(), receipts: issuer };
    const { pipeline } = buildPipeline({
      resources: createResourceRegistry([
        makeResource({ pricing: PAID.pricing, paymentMethods: ['x402'] }),
      ]),
      authorizationProviders: [provider],
    });

    const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

    expect(authorizationReceiptOf(outcome)).toBeUndefined();
    expect(outcome.receipt.authorization).toBeUndefined();
    expect(issued).toEqual([]);
  });

  it.each([
    [
      'replaces',
      signed,
      { checkoutId: 'checkout-1', receipt: 'own', signedReceipt: 'jws-delivered' },
    ],
    [
      'nulls, with an issuer that signs nothing,',
      async () => ({ storeFailed: false }),
      { checkoutId: 'checkout-1', receipt: 'own', signedReceipt: null },
    ],
    ['drops, with no issuer,', undefined, { checkoutId: 'checkout-1', receipt: 'own' }],
  ] as const)(
    "%s the provider's value at signedReceipt and preserves its receipt field",
    async (_name, answer, metadata) => {
      const auth = createFakeAuthorizationProvider({
        verifyAndReserve: async () => ({
          status: 'verified',
          method: 'ap2',
          reference: 'sha256:REFERENCE',
          reservationId: 'reservation-1',
          metadata: { checkoutId: 'checkout-1', receipt: 'own', signedReceipt: 'forged' },
        }),
      });
      const provider =
        answer !== undefined ? { ...auth, receipts: fakeIssuer(answer).issuer } : auth;
      const { pipeline } = buildPipeline({ authorizationProviders: [provider] });

      const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

      expect(outcome.receipt.authorization?.metadata).toEqual(metadata);
      expect(authorizationReceiptOf(outcome)).toBe(answer === signed ? 'jws-delivered' : undefined);
    },
  );

  it.each([
    ['sets signedReceipt as the sole metadata field', true, { signedReceipt: 'jws-delivered' }],
    ['leaves metadata absent', false, undefined],
  ] as const)('with no provider metadata, %s', async (_name, withIssuer, metadata) => {
    const auth = createFakeAuthorizationProvider({
      verifyAndReserve: async () => ({
        status: 'verified',
        method: 'ap2',
        reference: 'sha256:REFERENCE',
        reservationId: 'reservation-1',
      }),
    });
    const provider = withIssuer ? { ...auth, receipts: fakeIssuer().issuer } : auth;
    const { pipeline } = buildPipeline({ authorizationProviders: [provider] });

    const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

    expect(outcome.receipt.authorization).toStrictEqual({
      method: 'ap2',
      reference: 'sha256:REFERENCE',
      ...(metadata !== undefined ? { metadata } : {}),
    });
  });
});

describe('the journal hold of an authorization with a receipt issuer', () => {
  const AT = '2026-01-01T00:00:00.000Z';
  // Advance beyond the default backend timeout and its scheduling margin
  const LATER = '2026-01-01T01:00:00.000Z';
  const opened: { close(): Promise<void> }[] = [];

  afterEach(async () => {
    for (const store of opened.splice(0)) await store.close();
  });

  async function journaled(
    answer: IssueAnswer,
    backend?: Parameters<typeof createFakeBackendExecutor>[0],
    flow: 'upfront' | 'authorization' = 'upfront',
  ) {
    const store = createSqliteReceiptStore({ path: ':memory:' });
    await store.init();
    opened.push(store);
    const { issuer, issued } = fakeIssuer(answer);
    const auth = createFakeAuthorizationProvider();
    const provider = { ...auth, receipts: issuer };
    const pipeline = createExecutionPipeline({
      resources: createResourceRegistry([makeResource({ ...PAID })]),
      paymentProviders: [
        createFakePaymentProvider(
          flow === 'authorization' ? { requirementMetadata: { settleAfterBackend: true } } : {},
        ),
      ],
      backend: createFakeBackendExecutor(backend),
      logger: createCapturingLogger(),
      clock: createFakeClock(AT),
      ids: createFakeIdGenerator(),
      authorizationProviders: [provider],
      store,
      events: { emit: async () => {} },
    });
    const reconcileAt = (at: string) =>
      runReconcile({
        store,
        providers: [],
        authorizationProviders: [provider],
        clock: createFakeClock(at),
        actor: 'ops',
      });
    const holdOf = async (transactionId: string | undefined) =>
      (await store.getTransaction(transactionId ?? ''))?.authorization?.hold;
    return { store, pipeline, auth, issued, reconcileAt, holdOf };
  }

  it.each(['upfront', 'authorization'] as const)(
    'records consumed once the receipt is stored (%s flow)',
    async (flow) => {
      const { pipeline, holdOf } = await journaled(signed, undefined, flow);

      const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;

      expect(await holdOf(outcome.transactionId)).toBe('consumed');
    },
  );

  it('records consumed once the undelivered receipt is stored after a backend failure', async () => {
    const { store, pipeline, issued, holdOf } = await journaled(signed, async () => {
      throw new CommerceError('BACKEND_ERROR', 'merchant returned 500', {
        details: { status: 500 },
      });
    });

    const error = await refusal(pipeline.execute(makeRequest()));

    expect(error.code).toBe('BACKEND_ERROR');
    const [transaction] = (await store.listTransactions({})).transactions;
    expect(issued).toEqual([
      ['reservation-1', { requestId: 'req-1', transactionId: transaction?.id, delivered: false }],
    ]);
    expect(await holdOf(transaction?.id)).toBe('consumed');
  });

  it('leaves the hold pending after a failed receipt write, for reconcile to retry', async () => {
    let storeFailed = true;
    const { pipeline, issued, reconcileAt, holdOf } = await journaled(async (purchase) => ({
      receipt: `jws-${label(purchase)}`,
      storeFailed,
    }));

    const outcome = (await pipeline.execute(makeRequest())) as DeliveredOutcome;
    expect(await holdOf(outcome.transactionId)).toBe('reserved');

    const failed = await reconcileAt(LATER);
    expect(failed.holds).toEqual([
      expect.objectContaining({ hold: 'consumed', written: false, reason: 'provider_error' }),
    ]);
    expect(await holdOf(outcome.transactionId)).toBe('reserved');

    storeFailed = false;
    const retried = await reconcileAt(LATER);
    expect(retried.holds).toEqual([expect.objectContaining({ hold: 'consumed', written: true })]);
    expect(await holdOf(outcome.transactionId)).toBe('consumed');
    expect(issued.at(-1)).toEqual([
      'reservation-1',
      { requestId: 'req-1', transactionId: outcome.transactionId, delivered: true },
    ]);
  });

  it('lets reconcile sign Success marked undelivered after a stop during the backend call', async () => {
    let dispatched!: () => void;
    const reached = new Promise<void>((resolve) => {
      dispatched = resolve;
    });
    const { store, pipeline, auth, issued, reconcileAt, holdOf } = await journaled(signed, () => {
      dispatched();
      // Leave the backend call unresolved to simulate a stopped gateway
      return new Promise(() => {});
    });

    void pipeline.execute(makeRequest());
    await reached;
    expect(auth.calls).toEqual(['verifyAndReserve', 'consume']);
    const [transaction] = (await store.listTransactions({})).transactions;
    if (transaction === undefined) throw new Error('the purchase journaled nothing');
    expect(await holdOf(transaction.id)).toBe('reserved');

    // While delivery is in progress, leave hold finalization to the purchase
    expect((await reconcileAt(AT)).holds).toEqual([]);
    expect(issued).toEqual([]);

    const report = await reconcileAt(LATER);
    expect(report.holds).toEqual([expect.objectContaining({ hold: 'consumed', written: true })]);
    expect(issued).toEqual([
      ['reservation-1', { requestId: 'req-1', transactionId: transaction.id, delivered: false }],
    ]);
    expect(await holdOf(transaction.id)).toBe('consumed');
  });
});
