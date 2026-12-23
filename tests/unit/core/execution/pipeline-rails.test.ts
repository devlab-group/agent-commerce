// Challenge construction, proof routing, and retries on resources with several payment rails
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AuthorizationProvider,
  CanonicalRequest,
  CommerceEvent,
  CommerceResource,
  Logger,
  PaymentMethodName,
  PaymentProvider,
  PaymentRequiredOutcome,
} from '../../../../src/core';
import { CommerceError, isCommerceError } from '../../../../src/core';
import { createExecutionPipeline } from '../../../../src/core/execution/pipeline';
import { createResourceRegistry } from '../../../../src/core/execution/registry';
import {
  createSqliteReceiptStore,
  type SqliteReceiptStore,
} from '../../../../src/storage/receipts';
import {
  createFakeAuthorizationProvider,
  createFakeBackendExecutor,
  createFakeClock,
  createFakeIdGenerator,
  createFakePaymentProvider,
  makeResource,
} from './helpers';

const stores: SqliteReceiptStore[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

interface Setup {
  readonly methods?: readonly PaymentMethodName[];
  readonly providers?: readonly PaymentMethodName[];
  // Overrides for a rail's fake provider
  readonly rails?: Partial<Record<PaymentMethodName, Partial<PaymentProvider>>>;
  readonly resource?: Partial<CommerceResource>;
  readonly authorization?: AuthorizationProvider;
}

// Each fake provider has a distinct recipient and records calls from the pipeline.
// By default, verification reports `alice` as the payer and uses the proof payload as the replay key.
function setup(options: Setup = {}) {
  const calls: string[] = [];
  const events: CommerceEvent[] = [];
  const warnings: { readonly obj: Record<string, unknown>; readonly msg?: string }[] = [];
  const clock = createFakeClock();
  const store = createSqliteReceiptStore({ path: ':memory:', clock });
  stores.push(store);

  const provider = (name: PaymentMethodName): PaymentProvider => {
    const terms = { provider: name, amount: '0.01', currency: 'USDC', payer: 'alice' } as const;
    const rail: PaymentProvider = {
      ...createFakePaymentProvider({ name }),
      createRequirement: async (ctx) => ({
        id: `requirement-${name}`,
        requestId: ctx.requestId,
        resourceId: ctx.resource.id,
        provider: name,
        amount: ctx.amount,
        currency: ctx.currency,
        destination: `payee-${name}`,
        challenge: { provider: name, version: '1', accepts: [{ rail: name }], envelope: { name } },
      }),
      verify: async ({ submission }) => ({
        status: 'verified',
        ...terms,
        replayKey: submission.payload,
      }),
      settle: async () => ({ status: 'settled', ...terms, externalReference: `tx-${name}` }),
      ...options.rails?.[name],
    };
    return {
      ...rail,
      createRequirement: (ctx) => {
        calls.push(`${name}.createRequirement`);
        return rail.createRequirement(ctx);
      },
      verify: (ctx) => {
        calls.push(`${name}.verify`);
        return rail.verify(ctx);
      },
      settle: (ctx) => {
        calls.push(`${name}.settle`);
        return rail.settle(ctx);
      },
    };
  };

  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (obj, msg) => {
      warnings.push({ obj, ...(msg !== undefined ? { msg } : {}) });
    },
    error: () => {},
    child: () => logger,
  };
  const pipeline = createExecutionPipeline({
    resources: createResourceRegistry([
      makeResource({
        pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
        paymentMethods: options.methods ?? ['x402', 'mpp'],
        ...options.resource,
      }),
    ]),
    paymentProviders: (options.providers ?? ['x402', 'mpp']).map(provider),
    ...(options.authorization !== undefined
      ? { authorizationProviders: [options.authorization] }
      : {}),
    store,
    backend: createFakeBackendExecutor(async () => {
      calls.push('backend');
      return { status: 200, headers: {}, body: { report: 'paid' }, durationMs: 1 };
    }),
    events: {
      async emit(event) {
        events.push(event);
      },
    },
    logger,
    clock,
    ids: createFakeIdGenerator(),
    deployment: 'https://gateway.example',
  });
  return { pipeline, store, calls, events, warnings };
}

let requestCounter = 0;
function request(overrides: Partial<CanonicalRequest> = {}): CanonicalRequest {
  requestCounter += 1;
  return {
    requestId: `req-${requestCounter}`,
    resourceId: 'res-1',
    input: {},
    protocol: 'http',
    receivedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const proof = (method: PaymentMethodName, payload = `proof-${method}`) =>
  request({ payment: { method, payload } });

async function challenged(run: Promise<unknown>): Promise<PaymentRequiredOutcome> {
  const outcome = (await run) as PaymentRequiredOutcome;
  expect(outcome.kind).toBe('payment-required');
  return outcome;
}

async function refusal(run: Promise<unknown>): Promise<CommerceError> {
  const error = await run.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (isCommerceError(error)) return error;
  return expect.unreachable(`expected a CommerceError, got ${String(error)}`);
}

const down = async () => {
  throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'Rail is down');
};

describe('a challenge on a resource with several rails', () => {
  it.each([[['x402', 'mpp']], [['mpp', 'x402']]] as const)(
    'offers every enabled rail in the listed order %j',
    async (methods) => {
      const { pipeline, events, calls } = setup({ methods });

      const outcome = await challenged(pipeline.execute(request()));

      expect(outcome.offers?.map((offer) => [offer.provider, offer.destination])).toEqual(
        methods.map((name) => [name, `payee-${name}`]),
      );
      expect(outcome.requirement).toEqual(outcome.offers?.[0]);
      expect(outcome).not.toHaveProperty('reason');
      expect(events.at(-1)).toMatchObject({
        type: 'payment.required',
        paymentProvider: methods[0],
        data: { paymentProviders: methods },
      });
      expect(calls).not.toContain('backend');
    },
  );

  it('carries no offer list when only one listed rail has a provider', async () => {
    const { pipeline, events, warnings } = setup({ providers: ['mpp'] });

    const outcome = await challenged(pipeline.execute(request()));

    expect(outcome.requirement.provider).toBe('mpp');
    expect(outcome).not.toHaveProperty('offers');
    expect(events.at(-1)).not.toHaveProperty('data');
    expect(warnings).toEqual([]);
  });

  it('leaves out a rail that cannot build its offer, and logs which one', async () => {
    const { pipeline, events, warnings } = setup({ rails: { x402: { createRequirement: down } } });

    const outcome = await challenged(pipeline.execute(request()));

    expect(outcome.requirement.provider).toBe('mpp');
    expect(outcome).not.toHaveProperty('offers');
    expect(events.at(-1)).toMatchObject({ type: 'payment.required', paymentProvider: 'mpp' });
    expect(warnings).toEqual([
      {
        obj: expect.objectContaining({
          provider: 'x402',
          resourceId: 'res-1',
          err: expect.objectContaining({ code: 'PAYMENT_PROVIDER_UNAVAILABLE' }),
        }),
        msg: 'Payment rail could not build its offer',
      },
    ]);
  });

  it('leaves out a rail that has built no offer after 3 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { pipeline, warnings } = setup({
      rails: { x402: { createRequirement: () => new Promise(() => {}) } },
    });
    const answered = vi.fn();
    const running = challenged(pipeline.execute(request()));
    void running.then(answered);

    await vi.advanceTimersByTimeAsync(2_999);
    expect(answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    const outcome = await running;
    expect(outcome.requirement.provider).toBe('mpp');
    expect(outcome).not.toHaveProperty('offers');
    expect(warnings).toEqual([
      {
        obj: expect.objectContaining({
          provider: 'x402',
          err: expect.objectContaining({ code: 'PAYMENT_PROVIDER_UNAVAILABLE' }),
        }),
        msg: 'Payment rail could not build its offer',
      },
    ]);
  });

  it('leaves no timer behind when every rail answers in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { pipeline } = setup();

    await challenged(pipeline.execute(request()));

    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers with the first rail's error when no rail can build an offer", async () => {
    const { pipeline } = setup({
      rails: {
        x402: { createRequirement: down },
        mpp: {
          createRequirement: async () => {
            throw new Error('second rail');
          },
        },
      },
    });

    const error = await refusal(pipeline.execute(request()));

    expect([error.code, error.message, error.httpStatus]).toEqual([
      'PAYMENT_PROVIDER_UNAVAILABLE',
      'Rail is down',
      503,
    ]);
  });
});

describe('a proof on a resource with several rails', () => {
  it.each([
    ['x402', 'mpp'],
    ['mpp', 'x402'],
  ] as const)('charges %s when its proof is sent, and never touches %s', async (rail, other) => {
    const { pipeline, store, calls, events } = setup();

    const outcome = await pipeline.execute(proof(rail));

    expect(outcome).toMatchObject({
      kind: 'delivered',
      payment: { externalReference: `tx-${rail}` },
    });
    expect(calls.filter((call) => call.startsWith(other))).toEqual([]);
    expect(calls.filter((call) => /settle|backend/.test(call))).toEqual([
      `${rail}.settle`,
      'backend',
    ]);
    const [receipt, ...moreReceipts] = await store.listReceipts();
    expect([receipt?.payment?.provider, moreReceipts]).toEqual([rail, []]);
    const [attempt, ...moreAttempts] = await store.listPaymentAttempts();
    expect([attempt?.provider, attempt?.status, moreAttempts]).toEqual([rail, 'settled', []]);
    const named = events.flatMap(({ paymentProvider }) => paymentProvider ?? []);
    expect(new Set(named)).toEqual(new Set([rail]));
  });

  it.each([
    ['a single-rail resource', { methods: ['x402'] }, ['x402']],
    ['a rail listed without a provider', { providers: ['x402'] }, ['x402']],
  ] as const)(
    'answers a proof for a rail not offered with the challenge and a reason: %s',
    async (_name, options, rails) => {
      const { pipeline, store, calls, events } = setup(options);

      const outcome = await challenged(pipeline.execute(proof('mpp')));

      expect(outcome.reason).toBe('payment_method_not_offered');
      expect(outcome.requirement.provider).toBe('x402');
      expect(outcome).not.toHaveProperty('offers');
      expect(calls).toEqual(rails.map((name) => `${name}.createRequirement`));
      expect(await store.listPaymentAttempts()).toEqual([]);
      expect(events.at(-1)).toMatchObject({
        type: 'payment.required',
        data: { reason: 'payment_method_not_offered' },
      });
    },
  );

  it('answers a proof for an unknown method with every offer, and verifies nothing', async () => {
    const { pipeline, calls } = setup();

    const outcome = await challenged(pipeline.execute(proof('cash' as PaymentMethodName)));

    expect(outcome.reason).toBe('payment_method_not_offered');
    expect(outcome.offers?.map((offer) => offer.provider)).toEqual(['x402', 'mpp']);
    expect(calls).toEqual(['x402.createRequirement', 'mpp.createRequirement']);
  });

  it.each([
    ['the only rail of a resource', { methods: ['x402'] }, undefined, 'payment-required'],
    ['the rail the proof selects', {}, proof('x402').payment, 'delivered'],
  ] as const)('waits longer than 3 seconds for %s', async (_name, options, payment, kind) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { pipeline } = setup({
      ...options,
      rails: {
        x402: {
          createRequirement: async (ctx) => {
            await new Promise((resolve) => setTimeout(resolve, 9_000));
            return createFakePaymentProvider({ name: 'x402' }).createRequirement(ctx);
          },
        },
      },
    });

    const running = pipeline.execute(request(payment !== undefined ? { payment } : {}));
    await vi.advanceTimersByTimeAsync(9_000);

    expect((await running).kind).toBe(kind);
  });

  it('does not fall back to another rail when the chosen one is unavailable', async () => {
    const { pipeline, calls } = setup({ rails: { x402: { createRequirement: down } } });

    const error = await refusal(pipeline.execute(proof('x402')));

    expect([error.code, error.details]).toEqual([
      'PAYMENT_PROVIDER_UNAVAILABLE',
      { provider: 'x402' },
    ]);
    expect(calls).toEqual(['x402.createRequirement']);
  });

  it('binds the authorization to the chosen rail', async () => {
    const authorization = createFakeAuthorizationProvider();
    const { pipeline } = setup({
      authorization,
      resource: { authorization: { required: ['ap2'] } },
    });

    await pipeline.execute({
      ...proof('mpp'),
      authorization: { method: 'ap2', payload: 'mandate' },
    });

    expect(authorization.contexts.map(({ requirement }) => requirement)).toMatchObject([
      { provider: 'mpp', destination: 'payee-mpp' },
    ]);
  });
});

describe('a refused payment on a resource with several rails', () => {
  const rejected = {
    verify: async () =>
      ({
        status: 'rejected',
        provider: 'mpp',
        amount: '0.01',
        currency: 'USDC',
        rejectionReason: 'invalid_signature',
      }) as const,
  };

  it("names the chosen rail and carries only that rail's challenge", async () => {
    const { pipeline } = setup({ rails: { mpp: rejected } });

    const error = await refusal(pipeline.execute(proof('mpp')));

    expect([error.code, error.httpStatus, error.details]).toEqual([
      'PAYMENT_INVALID',
      402,
      { provider: 'mpp', challenge: { name: 'mpp' }, reason: 'invalid_signature' },
    ]);
  });

  it('names no rail when the resource offers one', async () => {
    const { pipeline } = setup({ methods: ['mpp'], rails: { mpp: rejected } });

    const error = await refusal(pipeline.execute(proof('mpp')));

    expect(error.details).toEqual({ challenge: { name: 'mpp' }, reason: 'invalid_signature' });
  });

  it('keeps the cause of an unconfirmed settlement when it names the rail', async () => {
    const cause = new Error('node unreachable');
    const { pipeline } = setup({
      rails: {
        x402: {
          settle: async () => {
            throw cause;
          },
        },
      },
    });

    const error = await refusal(pipeline.execute(proof('x402')));

    expect([
      error.code,
      error.details?.['provider'],
      error.details?.['settlementUncertain'],
    ]).toEqual(['PAYMENT_SETTLEMENT_FAILED', 'x402', true]);
    expect(error.cause).toBe(cause);
  });

  it('adds no rail to an error that is not about payment', async () => {
    const { pipeline } = setup({
      authorization: createFakeAuthorizationProvider(),
      resource: { authorization: { required: ['ap2'] } },
    });

    const error = await refusal(pipeline.execute(proof('x402')));

    expect(error.code).toBe('AUTHORIZATION_REQUIRED');
    expect(error.details ?? {}).not.toHaveProperty('provider');
  });
});

describe('one purchase across two rails', () => {
  const uncertain = {
    settle: async () => {
      throw new Error('no receipt from the node');
    },
  };
  const REDELIVERY = { idempotency: { redelivery: { retentionHours: 24, required: false } } };
  const settlements = (calls: readonly string[]) => calls.filter((call) => call.endsWith('settle'));

  it('refuses the same authorization on the other rail once it has settled', async () => {
    const { pipeline, calls } = setup();
    await pipeline.execute(proof('x402', 'nonce-1'));

    const error = await refusal(pipeline.execute(proof('mpp', 'nonce-1')));

    expect([error.code, error.httpStatus, error.details?.['provider']]).toEqual([
      'PAYMENT_REPLAYED',
      402,
      'mpp',
    ]);
    expect(settlements(calls)).toEqual(['x402.settle']);
  });

  it('refuses it without a challenge while the first settlement is unresolved', async () => {
    const { pipeline, calls } = setup({ rails: { x402: uncertain } });
    await refusal(pipeline.execute(proof('x402', 'nonce-1')));

    const error = await refusal(pipeline.execute(proof('mpp', 'nonce-1')));

    expect([error.code, error.httpStatus]).toEqual(['PAYMENT_REPLAYED', 409]);
    expect(error.details).not.toHaveProperty('challenge');
    expect(settlements(calls)).toEqual(['x402.settle']);
  });

  it('answers a retry key with the stored response when the retry pays on the other rail', async () => {
    const { pipeline, calls } = setup({ resource: REDELIVERY });
    await pipeline.execute({ ...proof('x402'), retryKey: 'purchase-1' });

    const retried = await pipeline.execute({ ...proof('mpp'), retryKey: 'purchase-1' });

    expect(retried).toMatchObject({
      kind: 'delivered',
      redelivered: true,
      body: { report: 'paid' },
      payment: { provider: 'x402', externalReference: 'tx-x402' },
    });
    expect(calls.filter((call) => /settle|backend/.test(call))).toEqual(['x402.settle', 'backend']);
  });

  it('tells a retry on the other rail to wait while the first charge is in flight', async () => {
    let started = () => {};
    let finish = () => {};
    const charging = new Promise<void>((resolve) => {
      started = resolve;
    });
    const settled = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { pipeline, calls } = setup({
      resource: REDELIVERY,
      rails: {
        x402: {
          settle: async () => {
            started();
            await settled;
            return { status: 'settled', provider: 'x402', amount: '0.01', currency: 'USDC' };
          },
        },
      },
    });
    const first = pipeline.execute({ ...proof('x402'), retryKey: 'purchase-1' });
    await charging;

    const error = await refusal(pipeline.execute({ ...proof('mpp'), retryKey: 'purchase-1' }));
    finish();
    await first;

    expect([error.code, error.httpStatus, error.retryable]).toEqual([
      'PAYMENT_REPLAYED',
      409,
      true,
    ]);
    expect(error.details).toMatchObject({
      provider: 'mpp',
      reason: 'payment_identifier_in_flight',
    });
    expect(settlements(calls)).toEqual(['x402.settle']);
  });

  it('refuses a retry key on the other rail while the first charge is unresolved', async () => {
    const { pipeline, calls } = setup({ resource: REDELIVERY, rails: { x402: uncertain } });
    await refusal(pipeline.execute({ ...proof('x402'), retryKey: 'purchase-1' }));

    const error = await refusal(pipeline.execute({ ...proof('mpp'), retryKey: 'purchase-1' }));

    expect([error.code, error.httpStatus, error.retryable, error.details]).toEqual([
      'PAYMENT_REPLAYED',
      409,
      false,
      { provider: 'mpp', reason: 'payment_identifier_unresolved' },
    ]);
    expect(settlements(calls)).toEqual(['x402.settle']);
  });
});
