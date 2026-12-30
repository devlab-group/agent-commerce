/**
 * SQLite enforces one payment per invoice even when the payer, authorization
 * or rail changes. The fake providers accept `payer/nonce` proofs.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { CommerceEvent } from '../../../../src/core/domain/event';
import type { PaymentProvider } from '../../../../src/core/domain/payment';
import type { CanonicalRequest, DeliveredOutcome } from '../../../../src/core/domain/request';
import type { CommerceResource } from '../../../../src/core/domain/resource';
import { type CommerceError, isCommerceError } from '../../../../src/core/errors';
import { createExecutionPipeline } from '../../../../src/core/execution/pipeline';
import { assertUniquePurchaseSupport } from '../../../../src/core/execution/pipeline/purchase';
import { resolveManually, runReconcile } from '../../../../src/core/execution/reconcile';
import { createResourceRegistry } from '../../../../src/core/execution/registry';
import { NOOP_LOGGER } from '../../../../src/core/interfaces/logger';
import type { ReceiptStore } from '../../../../src/core/interfaces/store';
import {
  createSqliteReceiptStore,
  type SqliteReceiptStore,
} from '../../../../src/storage/receipts';
import {
  createFakeAuthorizationProvider,
  createFakeBackendExecutor,
  createFakeIdGenerator,
  createFakePaymentProvider,
  createFakeStore,
  makeResource,
} from './helpers';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const HOUR_MS = 3_600_000;
const INVOICE = { invoiceId: 'INV-1' };
const LONE_SURROGATE = String.fromCharCode(0xd800);

type Rail = 'x402' | 'mpp';
type Idempotency = CommerceResource['idempotency'];

const stores: SqliteReceiptStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

interface Setup {
  readonly idempotency?: Idempotency;
  readonly resources?: readonly Partial<CommerceResource>[];
  readonly settleAfterBackend?: boolean;
  readonly provider?: Partial<PaymentProvider>;
  readonly authorization?: boolean;
  readonly backend?: () => Promise<void>;
  readonly store?: ReceiptStore;
}

function setup(options: Setup = {}) {
  let now = T0;
  let tick = 0;
  const clock = {
    now: () => new Date(now),
    nowIso: () => new Date(now).toISOString(),
    monotonicMs: () => ++tick,
  };
  const sqlite = createSqliteReceiptStore({ path: ':memory:', clock });
  stores.push(sqlite);
  const calls = { createRequirement: 0, verify: 0, settle: 0, backend: 0 };
  const events: CommerceEvent[] = [];
  const auth = createFakeAuthorizationProvider();
  const provider = (name: Rail): PaymentProvider => {
    const base = createFakePaymentProvider({
      name,
      ...(options.settleAfterBackend ? { requirementMetadata: { settleAfterBackend: true } } : {}),
    });
    const amounts = { provider: name, amount: '0.01', currency: 'USDC' } as const;
    return {
      ...base,
      createRequirement: (ctx) => {
        calls.createRequirement += 1;
        return base.createRequirement(ctx);
      },
      verify: async ({ submission }) => {
        calls.verify += 1;
        const payer = submission.payload.split('/')[0] as string;
        return {
          status: 'verified',
          ...amounts,
          payer,
          replayKey: `${name}-${submission.payload}`,
        };
      },
      settle: async () => {
        calls.settle += 1;
        return { status: 'settled', ...amounts, externalReference: `tx-${calls.settle}` };
      },
      ...options.provider,
    };
  };
  const providers = [provider('x402'), provider('mpp')];
  const base: Partial<CommerceResource> = {
    id: 'pay_invoice',
    pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
    paymentMethods: ['x402', 'mpp'],
    idempotency: options.idempotency ?? { uniquePurchase: { fields: ['invoiceId'] } },
  };
  const pipeline = createExecutionPipeline({
    resources: createResourceRegistry(
      (options.resources ?? [{}]).map((resource) => makeResource({ ...base, ...resource })),
    ),
    paymentProviders: providers,
    authorizationProviders: options.authorization ? [auth] : [],
    store: options.store ?? sqlite,
    backend: createFakeBackendExecutor(async () => {
      calls.backend += 1;
      await options.backend?.();
      return { status: 200, headers: {}, body: { call: calls.backend }, durationMs: 5 };
    }),
    events: {
      async emit(event) {
        events.push(event);
      },
    },
    logger: NOOP_LOGGER,
    clock,
    ids: createFakeIdGenerator(),
    deployment: 'https://gw.example',
  });
  let requests = 0;
  const pay = (
    payload: string | undefined,
    input: unknown = INVOICE,
    overrides: Partial<CanonicalRequest> & { readonly rail?: Rail } = {},
  ) => {
    requests += 1;
    const { rail = 'x402', ...rest } = overrides;
    return pipeline.execute({
      requestId: `req-${requests}`,
      resourceId: 'pay_invoice',
      input,
      protocol: 'http',
      receivedAt: clock.nowIso(),
      ...(payload !== undefined ? { payment: { method: rail, payload } } : {}),
      ...rest,
    });
  };
  return {
    pay,
    calls,
    events,
    auth,
    clock,
    providers,
    store: sqlite,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function delivered(run: Promise<unknown>): Promise<DeliveredOutcome> {
  const outcome = (await run) as DeliveredOutcome;
  expect(outcome.kind).toBe('delivered');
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

// The buyer sees the reason, without a new challenge or the earlier attempt's ID
function expectRepeat(error: CommerceError, reason: string): void {
  expect(error).toMatchObject({ code: 'PAYMENT_REPLAYED', httpStatus: 409, retryable: false });
  expect(error.details).toEqual({ provider: expect.any(String), reason });
}

const statuses = async (store: SqliteReceiptStore) =>
  (await store.listPaymentAttempts()).map(({ status }) => status);

describe('a second payment for one purchase', () => {
  it.each([
    ['the same payer with a fresh authorization', 'alice/2', 'x402'],
    ['another payer', 'bob/1', 'x402'],
    ['another rail', 'alice/1', 'mpp'],
  ] as const)('is refused without a charge from %s', async (_name, payload, rail) => {
    const { pay, calls, events, store } = setup();
    await delivered(pay('alice/1'));

    const error = await refusal(pay(payload, INVOICE, { rail }));

    expectRepeat(error, 'purchase_already_paid');
    expect(error.requestId).toBe('req-2');
    expect(calls).toMatchObject({ settle: 1, backend: 1 });
    const [attempt, ...others] = await store.listPaymentAttempts();
    expect(others).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      type: 'payment.rejected',
      requestId: 'req-2',
      data: { reason: 'purchase_already_paid', attemptId: attempt?.id },
    });
  });

  it('is refused for a resend of the settled authorization, without a new challenge', async () => {
    const { pay, calls } = setup();
    await delivered(pay('alice/1'));

    expectRepeat(await refusal(pay('alice/1')), 'purchase_already_paid');
    expect(calls.settle).toBe(1);
  });

  it('charges one of two concurrent payers', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { pay, calls } = setup({ settleAfterBackend: true, backend: () => held });

    const runs = [pay('alice/1'), pay('bob/1')];
    const error = await refusal(Promise.race(runs));
    release();
    const results = await Promise.allSettled(runs);

    expectRepeat(error, 'purchase_payment_pending');
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(calls).toMatchObject({ settle: 1, backend: 1 });
  });

  it('leaves other invoices, other resources and unnamed fields alone', async () => {
    const { pay, calls } = setup({ resources: [{}, { id: 'pay_deposit' }] });

    await delivered(pay('alice/1'));
    await delivered(pay('alice/2', { invoiceId: 'inv-1' }));
    await delivered(pay('alice/3', { invoiceId: 1 }));
    await delivered(pay('alice/4', INVOICE, { resourceId: 'pay_deposit' }));
    const error = await refusal(pay('alice/5', { ...INVOICE, note: 'again' }));

    expectRepeat(error, 'purchase_already_paid');
    expect(calls.settle).toBe(4);
  });

  it('needs every named field to match, nested ones too, in any configured order', async () => {
    const fields = (...names: string[]) => ({ uniquePurchase: { fields: names } });
    const input = (invoiceId: string, year: number) => ({ path: { invoiceId }, year });
    const first = setup({ idempotency: fields('path.invoiceId', 'year') });

    await delivered(first.pay('alice/1', input('INV-1', 2025)));
    await delivered(first.pay('alice/2', input('INV-1', 2026)));
    await delivered(first.pay('alice/3', input('INV-2', 2025)));
    expectRepeat(
      await refusal(first.pay('alice/4', input('INV-1', 2025))),
      'purchase_already_paid',
    );

    const reordered = setup({
      idempotency: fields('year', 'path.invoiceId'),
      store: first.store,
    });
    const error = await refusal(reordered.pay('bob/1', input('INV-1', 2025)));
    expectRepeat(error, 'purchase_already_paid');
  });

  it('still offers a price for a paid invoice, which tells an unpaid caller nothing', async () => {
    const { pay } = setup();
    await delivered(pay('alice/1'));

    expect((await pay(undefined)).kind).toBe('payment-required');
  });

  it('is allowed on a resource without the option', async () => {
    const { pay, calls } = setup({ idempotency: { merchantKey: true } });

    await delivered(pay('alice/1'));
    await delivered(pay('alice/2'));

    expect(calls.settle).toBe(2);
  });

  it('releases the mandate it presented', async () => {
    const { pay, auth } = setup({
      authorization: true,
      resources: [{ authorization: { required: ['ap2'] } }],
    });
    const mandate = (payload: string) => ({ authorization: { method: 'ap2' as const, payload } });
    await delivered(pay('alice/1', INVOICE, mandate('mandate-1')));

    const error = await refusal(pay('bob/1', INVOICE, mandate('mandate-2')));

    expectRepeat(error, 'purchase_already_paid');
    expect(auth.calls).toEqual(['verifyAndReserve', 'consume', 'verifyAndReserve', 'release']);
  });
});

describe('the outcome of the first payment', () => {
  it('frees the invoice after a backend failure that charged nothing', async () => {
    let failing = true;
    const { pay, calls, store } = setup({
      settleAfterBackend: true,
      backend: async () => {
        if (failing) throw new Error('merchant is down');
      },
    });
    await refusal(pay('alice/1'));
    failing = false;

    await delivered(pay('bob/1'));

    expect(calls.settle).toBe(1);
    expect((await statuses(store)).sort()).toEqual(['rejected', 'settled']);
  });

  it('keeps the invoice after a backend failure that followed the charge', async () => {
    const { pay, calls } = setup({
      backend: async () => {
        throw new Error('merchant is down');
      },
    });
    expect(await refusal(pay('alice/1'))).toMatchObject({ code: 'BACKEND_ERROR' });

    expectRepeat(await refusal(pay('alice/2')), 'purchase_already_paid');
    expect(calls.settle).toBe(1);
  });

  // Simulate a settlement error that leaves the first attempt `settlement-uncertain`
  async function uncertain(reconcile?: PaymentProvider['reconcile']) {
    let failing = true;
    const base = createFakePaymentProvider();
    const env = setup({
      provider: {
        settle: async (ctx) => {
          if (failing) throw new Error('socket hang up');
          return base.settle(ctx);
        },
        ...(reconcile !== undefined ? { reconcile } : {}),
      },
    });
    expect(await refusal(env.pay('alice/1'))).toMatchObject({ code: 'PAYMENT_SETTLEMENT_FAILED' });
    failing = false;
    expect(await statuses(env.store)).toEqual(['settlement-uncertain']);
    // An unresolved payment still blocks the invoice a year later
    env.advance(365 * 24 * HOUR_MS);
    expectRepeat(await refusal(env.pay('bob/1')), 'purchase_payment_pending');
    const [attempt] = await env.store.listPaymentAttempts();
    return { ...env, attemptId: attempt?.id as string };
  }

  it.each([
    ['settled', 'purchase_already_paid'],
    ['rejected', undefined],
  ] as const)('follows a manual verdict of %s on an uncertain payment', async (status, reason) => {
    const { pay, store, clock, attemptId } = await uncertain();

    const resolved = await resolveManually({
      store,
      authorizationProviders: [],
      clock,
      attemptId,
      status,
      actor: 'operator',
      reason: 'checked the explorer',
      confirmExpired: true,
    });

    expect(resolved.resolved).toBe(true);
    if (reason === undefined) await delivered(pay('bob/2'));
    else expectRepeat(await refusal(pay('bob/2')), reason);
  });

  it.each([
    ['settled', 'purchase_already_paid'],
    ['not-settled', undefined],
    ['unknown', 'purchase_payment_pending'],
  ] as const)('follows a reconcile result of %s', async (outcome, reason) => {
    const { pay, store, clock, providers } = await uncertain(async () => ({
      outcome,
      reason: 'chain_evidence',
    }));

    const report = await runReconcile({ store, providers, clock, actor: 'cron' });

    expect(report.entries).toMatchObject([{ outcome, written: outcome !== 'unknown' }]);
    if (reason === undefined) await delivered(pay('bob/2'));
    else expectRepeat(await refusal(pay('bob/2')), reason);
  });

  it('allows another payment once windowHours have passed since settlement', async () => {
    const { pay, advance, calls } = setup({
      idempotency: { uniquePurchase: { fields: ['invoiceId'], windowHours: 24 } },
    });
    await delivered(pay('alice/1'));

    advance(24 * HOUR_MS - 1);
    expectRepeat(await refusal(pay('alice/2')), 'purchase_already_paid');
    advance(1);
    await delivered(pay('alice/3'));

    expect(calls.settle).toBe(2);
  });
});

describe('with stored responses', () => {
  const idempotency: Idempotency = {
    redelivery: { retentionHours: 24, required: false },
    uniquePurchase: { fields: ['invoiceId'] },
  };

  it('returns the stored response to a retry with the original key', async () => {
    const { pay, calls } = setup({ idempotency });
    const first = await delivered(pay('alice/1', INVOICE, { retryKey: 'key-1' }));

    const retry = await delivered(pay('alice/2', INVOICE, { retryKey: 'key-1' }));

    expect(retry).toMatchObject({ redelivered: true, body: first.body });
    expect(calls).toMatchObject({ settle: 1, backend: 1 });
  });

  it('refuses a second payment under a new key and leaves that key unused', async () => {
    const { pay } = setup({ idempotency });
    await delivered(pay('alice/1', INVOICE, { retryKey: 'key-1' }));

    const error = await refusal(pay('bob/1', INVOICE, { retryKey: 'key-2' }));

    expectRepeat(error, 'purchase_already_paid');
    await delivered(pay('bob/2', { invoiceId: 'INV-2' }, { retryKey: 'key-2' }));
  });
});

describe('a purchase that cannot be identified', () => {
  it.each([
    ['without the named field', { note: 'no invoice' }],
    ['with only an inherited field of that name', Object.create({ invoiceId: 'INV-1' })],
    ['that is not I-JSON', { invoiceId: LONE_SURROGATE }],
  ])('refuses input %s before any provider call', async (_name, input) => {
    const { pay, calls } = setup();

    for (const payload of ['alice/1', undefined]) {
      expect(await refusal(pay(payload, input))).toMatchObject({ code: 'INPUT_INVALID' });
    }
    expect(calls).toEqual({ createRequirement: 0, verify: 0, settle: 0, backend: 0 });
  });

  it('refuses a store that does not enforce unique purchases before any provider call', async () => {
    const { pay, calls } = setup({ store: createFakeStore() });

    expect(await refusal(pay('alice/1'))).toMatchObject({
      code: 'CONFIG_INVALID',
      requestId: 'req-1',
    });
    expect(calls).toEqual({ createRequirement: 0, verify: 0, settle: 0, backend: 0 });
  });

  it.each([
    ['no fields', { fields: [] }],
    ['a window of 0', { fields: ['invoiceId'], windowHours: 0 }],
    ['a fractional window', { fields: ['invoiceId'], windowHours: 1.5 }],
    ['a window over one year', { fields: ['invoiceId'], windowHours: 8761 }],
  ])('refuses a resource with %s', (_name, uniquePurchase) => {
    const { store } = setup();

    expect(() =>
      assertUniquePurchaseSupport(makeResource({ idempotency: { uniquePurchase } }), store),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
});
