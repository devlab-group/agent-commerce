// Check how optional receipt-store methods write and read their records
import assert from 'node:assert/strict';
import type {
  AuthorizationHoldReservation,
  AuthorizationReceiptRecord,
  IdempotencyScope,
  PendingTask,
  ReceiptStore,
  TaskRecord,
} from '../../core';
import { PAYMENT_KEY_ENDPOINT_PREFIX } from '../../core/domain/store-records';
import { STORE_METHOD_GROUPS, type StoreGroupMethods } from '../../core/store-method-groups';
import { type CaseSpec, isoAt } from './support';

const CLAIMS = STORE_METHOD_GROUPS.idempotency_claims;
const CLAIM_READS = [...CLAIMS, ...STORE_METHOD_GROUPS.response_redelivery];
const HOLDS = STORE_METHOD_GROUPS.authorization_holds;
const TASKS = STORE_METHOD_GROUPS.pending_tasks;
const RECORDS = STORE_METHOD_GROUPS.task_records;
const RECEIPTS = STORE_METHOD_GROUPS.authorization_receipts;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// Cases list these methods in `uses`; runners must skip cases missing them
type Claims = StoreGroupMethods<'idempotency_claims'>;
type ClaimReads = Claims & StoreGroupMethods<'response_redelivery'>;
type Holds = StoreGroupMethods<'authorization_holds'>;
type Tasks = StoreGroupMethods<'pending_tasks'>;
type Records = StoreGroupMethods<'task_records'>;
type Receipts = StoreGroupMethods<'authorization_receipts'>;
const claims = (store: ReceiptStore) => store as ReceiptStore & Claims;
const claimReads = (store: ReceiptStore) => store as ReceiptStore & ClaimReads;
const holds = (store: ReceiptStore) => store as ReceiptStore & Holds;
const tasks = (store: ReceiptStore) => store as ReceiptStore & Tasks;
const records = (store: ReceiptStore) => store as ReceiptStore & Records;
const receipts = (store: ReceiptStore) => store as ReceiptStore & Receipts;

const scope = (key: string, endpoint = '/acp/checkout_sessions'): IdempotencyScope => ({
  deployment: 'https://gateway.example',
  endpoint,
  key,
});

const hold = (
  reference: string,
  fields: Partial<AuthorizationHoldReservation> = {},
): AuthorizationHoldReservation => ({
  method: 'ap2',
  reference,
  bindingReference: `binding-of-${reference}`,
  resourceId: 'resource.report',
  requestId: `req-${reference}`,
  ...fields,
});

const task = (id: string, fields: Partial<PendingTask> = {}): PendingTask => ({
  id,
  protocol: 'a2a',
  resourceId: 'resource.report',
  input: { symbol: 'ETH' },
  expiresAt: isoAt(10 * MINUTE),
  ...fields,
});

const record = (id: string, fields: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  protocol: 'a2a',
  groupId: 'group-1',
  state: 'TASK_STATE_COMPLETED',
  updatedAt: isoAt(0),
  document: { id, status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ data: { ok: true } }] },
  expiresAt: isoAt(10 * MINUTE),
  ...fields,
});

const receipt = (
  reference: string,
  fields: Partial<AuthorizationReceiptRecord> = {},
): AuthorizationReceiptRecord => ({
  method: 'ap2',
  reference,
  status: 'success',
  receipt: `signed-receipt-for-${reference}`,
  transactionId: `tx-${reference}`,
  createdAt: isoAt(0),
  ...fields,
});

const count = <T>(values: readonly T[], predicate: (value: T) => boolean): number =>
  values.filter(predicate).length;

const CLAIM_CASES: readonly CaseSpec[] = [
  {
    name: 'a new idempotency scope is reserved and a repeat while it runs is in flight',
    uses: CLAIMS,
    async run({ store }) {
      const s = claims(store);
      assert.deepEqual(await s.claimIdempotencyKey(scope('k1'), 'fp', isoAt(DAY)), {
        kind: 'reserved',
      });
      assert.deepEqual(await s.claimIdempotencyKey(scope('k1'), 'fp', isoAt(DAY)), {
        kind: 'in-flight',
      });
    },
  },
  {
    name: 'a different fingerprint conflicts whatever the claim state',
    uses: CLAIMS,
    async run({ store }) {
      const s = claims(store);
      await s.claimIdempotencyKey(scope('running'), 'fp', isoAt(DAY));
      await s.claimIdempotencyKey(scope('done'), 'fp', isoAt(DAY));
      await s.updateIdempotencyKey(scope('done'), { kind: 'completed', status: 201, body: {} });
      await s.claimIdempotencyKey(scope('unknown'), 'fp', isoAt(DAY));
      await s.updateIdempotencyKey(scope('unknown'), { kind: 'unresolved' });
      for (const key of ['running', 'done', 'unknown']) {
        assert.deepEqual(
          await s.claimIdempotencyKey(scope(key), 'other', isoAt(DAY)),
          { kind: 'conflict' },
          key,
        );
      }
    },
  },
  {
    name: 'a completed claim replays its status and body',
    uses: CLAIMS,
    async run({ store }) {
      const s = claims(store);
      const body = { id: 'cs_1', line_items: [{ id: 'item', quantity: 2 }], note: null };
      await s.claimIdempotencyKey(scope('k1'), 'fp', isoAt(DAY));
      await s.updateIdempotencyKey(scope('k1'), { kind: 'completed', status: 201, body });
      assert.deepEqual(await s.claimIdempotencyKey(scope('k1'), 'fp', isoAt(DAY)), {
        kind: 'replay',
        status: 201,
        body,
      });
    },
  },
  {
    name: 'an unresolved claim refuses retries and a released one can be claimed again',
    uses: CLAIMS,
    async run({ store }) {
      const s = claims(store);
      await s.claimIdempotencyKey(scope('unknown'), 'fp', isoAt(DAY));
      await s.updateIdempotencyKey(scope('unknown'), { kind: 'unresolved' });
      assert.deepEqual(await s.claimIdempotencyKey(scope('unknown'), 'fp', isoAt(DAY)), {
        kind: 'unresolved',
      });
      await s.claimIdempotencyKey(scope('freed'), 'fp', isoAt(DAY));
      await s.updateIdempotencyKey(scope('freed'), { kind: 'released' });
      assert.deepEqual(await s.claimIdempotencyKey(scope('freed'), 'other', isoAt(DAY)), {
        kind: 'reserved',
      });
    },
  },
  {
    name: 'an idempotency scope is the deployment, endpoint and key together',
    uses: CLAIMS,
    async run({ store }) {
      const s = claims(store);
      const base = scope('k1');
      await s.claimIdempotencyKey(base, 'fp', isoAt(DAY));
      for (const other of [
        { ...base, deployment: 'https://other.example' },
        { ...base, endpoint: '/acp/checkout_sessions/cs_1' },
        { ...base, key: 'k2' },
      ]) {
        assert.deepEqual(await s.claimIdempotencyKey(other, 'fp', isoAt(DAY)), {
          kind: 'reserved',
        });
      }
    },
  },
  {
    name: 'only completed claims expire',
    uses: CLAIMS,
    async run({ store, clock }) {
      const s = claims(store);
      await s.claimIdempotencyKey(scope('done'), 'fp', isoAt(MINUTE));
      await s.updateIdempotencyKey(scope('done'), { kind: 'completed', status: 200, body: {} });
      await s.claimIdempotencyKey(scope('running'), 'fp', isoAt(MINUTE));
      await s.claimIdempotencyKey(scope('unknown'), 'fp', isoAt(MINUTE));
      await s.updateIdempotencyKey(scope('unknown'), { kind: 'unresolved' });

      clock.advance(MINUTE - 1);
      assert.equal((await s.claimIdempotencyKey(scope('done'), 'fp', isoAt(DAY))).kind, 'replay');

      clock.advance(2);
      assert.deepEqual(await s.claimIdempotencyKey(scope('done'), 'other', isoAt(DAY)), {
        kind: 'reserved',
      });
      assert.deepEqual(await s.claimIdempotencyKey(scope('running'), 'fp', isoAt(DAY)), {
        kind: 'in-flight',
      });
      assert.deepEqual(await s.claimIdempotencyKey(scope('unknown'), 'fp', isoAt(DAY)), {
        kind: 'unresolved',
      });
    },
  },
  {
    name: 'reading an idempotency scope answers as a claim would and creates nothing',
    uses: CLAIM_READS,
    async run({ store }) {
      const s = claimReads(store);
      assert.equal(await s.getIdempotencyKey(scope('k1'), 'fp'), undefined);
      assert.deepEqual(await s.claimIdempotencyKey(scope('k1'), 'fp', isoAt(DAY)), {
        kind: 'reserved',
      });

      assert.deepEqual(await s.getIdempotencyKey(scope('k1'), 'fp'), { kind: 'in-flight' });
      assert.deepEqual(await s.getIdempotencyKey(scope('k1'), 'other'), { kind: 'conflict' });

      await s.updateIdempotencyKey(scope('k1'), { kind: 'unresolved' });
      assert.deepEqual(await s.getIdempotencyKey(scope('k1'), 'fp'), { kind: 'unresolved' });
      assert.deepEqual(await s.getIdempotencyKey(scope('k1'), 'other'), { kind: 'conflict' });

      await s.claimIdempotencyKey(scope('k2'), 'fp', isoAt(DAY));
      await s.updateIdempotencyKey(scope('k2'), {
        kind: 'completed',
        status: 201,
        body: { id: 'cs_1' },
      });
      assert.deepEqual(await s.getIdempotencyKey(scope('k2'), 'fp'), {
        kind: 'replay',
        status: 201,
        body: { id: 'cs_1' },
      });
    },
  },
  {
    name: 'an expired completed claim reads as absent, and other checkout claims never expire',
    uses: CLAIM_READS,
    async run({ store, clock }) {
      const s = claimReads(store);
      await s.claimIdempotencyKey(scope('done'), 'fp', isoAt(MINUTE));
      await s.updateIdempotencyKey(scope('done'), { kind: 'completed', status: 200, body: {} });
      await s.claimIdempotencyKey(scope('running'), 'fp', isoAt(MINUTE));
      await s.claimIdempotencyKey(scope('unknown'), 'fp', isoAt(MINUTE));
      await s.updateIdempotencyKey(scope('unknown'), { kind: 'unresolved' });

      clock.advance(MINUTE - 1);
      assert.equal((await s.getIdempotencyKey(scope('done'), 'fp'))?.kind, 'replay');

      clock.advance(1);
      assert.equal(await s.getIdempotencyKey(scope('done'), 'fp'), undefined);
      assert.equal(await s.getIdempotencyKey(scope('done'), 'other'), undefined);
      assert.deepEqual(await s.getIdempotencyKey(scope('running'), 'fp'), { kind: 'in-flight' });
      assert.deepEqual(await s.getIdempotencyKey(scope('unknown'), 'fp'), { kind: 'unresolved' });
    },
  },
  {
    name: 'an expired unresolved payment key reads as absent and can be claimed again',
    uses: CLAIM_READS,
    async run({ store, clock }) {
      const s = claimReads(store);
      const paid = scope('paid', `${PAYMENT_KEY_ENDPOINT_PREFIX}report`);
      await s.claimIdempotencyKey(paid, 'fp', isoAt(MINUTE));
      await s.updateIdempotencyKey(paid, { kind: 'unresolved' });
      await s.claimIdempotencyKey(scope('acp'), 'fp', isoAt(MINUTE));
      await s.updateIdempotencyKey(scope('acp'), { kind: 'unresolved' });

      clock.advance(MINUTE - 1);
      assert.deepEqual(await s.getIdempotencyKey(paid, 'fp'), { kind: 'unresolved' });

      clock.advance(1);
      assert.equal(await s.getIdempotencyKey(paid, 'fp'), undefined);
      assert.deepEqual(await s.getIdempotencyKey(scope('acp'), 'fp'), { kind: 'unresolved' });
      assert.deepEqual(await s.claimIdempotencyKey(paid, 'fp', isoAt(DAY)), { kind: 'reserved' });
      assert.deepEqual(await s.claimIdempotencyKey(scope('acp'), 'fp', isoAt(DAY)), {
        kind: 'unresolved',
      });
    },
  },
  {
    name: 'an unfinished claim returns its owner until it completes, and a conflict never does',
    uses: CLAIM_READS,
    async run({ store }) {
      const s = claimReads(store);
      const owned = { kind: 'in-flight', owner: 'proof-1' } as const;
      assert.deepEqual(await s.claimIdempotencyKey(scope('k1'), 'fp', isoAt(DAY), 'proof-1'), {
        kind: 'reserved',
      });
      assert.deepEqual(
        await s.claimIdempotencyKey(scope('k1'), 'fp', isoAt(DAY), 'proof-2'),
        owned,
      );
      assert.deepEqual(await s.getIdempotencyKey(scope('k1'), 'fp'), owned);
      assert.deepEqual(await s.getIdempotencyKey(scope('k1'), 'other'), { kind: 'conflict' });

      assert.equal(await s.recoverIdempotencyKeys({ release: false }), 1);
      assert.deepEqual(await s.getIdempotencyKey(scope('k1'), 'fp'), {
        kind: 'unresolved',
        owner: 'proof-1',
      });

      await s.claimIdempotencyKey(scope('k2'), 'fp', isoAt(DAY), 'proof-3');
      await s.updateIdempotencyKey(scope('k2'), { kind: 'completed', status: 200, body: 'ok' });
      assert.deepEqual(await s.getIdempotencyKey(scope('k2'), 'fp'), {
        kind: 'replay',
        status: 200,
        body: 'ok',
      });
    },
  },
  {
    name: 'recovery marks in-flight claims unresolved and counts them',
    uses: CLAIMS,
    async run({ store }) {
      const s = claims(store);
      await s.claimIdempotencyKey(scope('a'), 'fp', isoAt(DAY));
      await s.claimIdempotencyKey(scope('b'), 'fp', isoAt(DAY));
      await s.claimIdempotencyKey(scope('done'), 'fp', isoAt(DAY));
      await s.updateIdempotencyKey(scope('done'), { kind: 'completed', status: 200, body: 1 });

      assert.equal(await s.recoverIdempotencyKeys({ release: false }), 2);
      assert.deepEqual(await s.claimIdempotencyKey(scope('a'), 'fp', isoAt(DAY)), {
        kind: 'unresolved',
      });
      assert.equal((await s.claimIdempotencyKey(scope('done'), 'fp', isoAt(DAY))).kind, 'replay');
      assert.equal(await s.recoverIdempotencyKeys({ release: false }), 0);
    },
  },
  {
    name: 'recovery with release deletes in-flight claims only',
    uses: CLAIMS,
    async run({ store }) {
      const s = claims(store);
      await s.claimIdempotencyKey(scope('a'), 'fp', isoAt(DAY));
      await s.claimIdempotencyKey(scope('unknown'), 'fp', isoAt(DAY));
      await s.updateIdempotencyKey(scope('unknown'), { kind: 'unresolved' });

      assert.equal(await s.recoverIdempotencyKeys({ release: true }), 1);
      assert.deepEqual(await s.claimIdempotencyKey(scope('a'), 'fp', isoAt(DAY)), {
        kind: 'reserved',
      });
      assert.deepEqual(await s.claimIdempotencyKey(scope('unknown'), 'fp', isoAt(DAY)), {
        kind: 'unresolved',
      });
    },
  },
  {
    name: 'recovery without an endpoint prefix reaches every endpoint',
    uses: CLAIMS,
    async run({ store }) {
      const s = claims(store);
      const paid = scope('b', 'payment:report');
      await s.claimIdempotencyKey(scope('a'), 'fp', isoAt(DAY));
      await s.claimIdempotencyKey(paid, 'fp', isoAt(DAY));

      assert.equal(await s.recoverIdempotencyKeys({ release: false }), 2);
      assert.deepEqual(await s.claimIdempotencyKey(scope('a'), 'fp', isoAt(DAY)), {
        kind: 'unresolved',
      });
      assert.deepEqual(await s.claimIdempotencyKey(paid, 'fp', isoAt(DAY)), {
        kind: 'unresolved',
      });
    },
  },
  {
    name: 'recovery with an endpoint prefix leaves other endpoints alone',
    uses: CLAIM_READS,
    async run({ store }) {
      const s = claimReads(store);
      const checkout = scope('a');
      const paid = scope('b', 'payment:report');
      const running = scope('c', 'payment:report');
      await s.claimIdempotencyKey(checkout, 'fp', isoAt(DAY));
      await s.claimIdempotencyKey(paid, 'fp', isoAt(DAY));

      const marked = { release: false, endpointPrefix: 'payment:' };
      assert.equal(await s.recoverIdempotencyKeys(marked), 1);
      assert.deepEqual(await s.getIdempotencyKey(paid, 'fp'), { kind: 'unresolved' });
      assert.deepEqual(await s.getIdempotencyKey(checkout, 'fp'), { kind: 'in-flight' });

      await s.claimIdempotencyKey(running, 'fp', isoAt(DAY));
      assert.equal(await s.recoverIdempotencyKeys({ release: true, endpointPrefix: '/' }), 1);
      assert.equal(await s.getIdempotencyKey(checkout, 'fp'), undefined);
      assert.deepEqual(await s.getIdempotencyKey(running, 'fp'), { kind: 'in-flight' });
      assert.deepEqual(await s.getIdempotencyKey(paid, 'fp'), { kind: 'unresolved' });
    },
  },
  {
    name: 'an endpoint prefix is literal text',
    uses: CLAIM_READS,
    async run({ store }) {
      const s = claimReads(store);
      const paid = scope('a', 'payment:report_1');
      await s.claimIdempotencyKey(paid, 'fp', isoAt(DAY));

      const misses = ['%', 'payment%', 'pay_ent:', 'PAYMENT:', 'report', 'payment:report_12'];
      for (const endpointPrefix of misses) {
        const changed = await s.recoverIdempotencyKeys({ release: true, endpointPrefix });
        assert.equal(changed, 0, endpointPrefix);
      }
      assert.deepEqual(await s.getIdempotencyKey(paid, 'fp'), { kind: 'in-flight' });

      const whole = { release: true, endpointPrefix: 'payment:report_1' };
      assert.equal(await s.recoverIdempotencyKeys(whole), 1);
    },
  },
  {
    name: 'concurrent claims of one idempotency scope reserve it once',
    uses: CLAIMS,
    async run({ store }) {
      const s = claims(store);
      const results = await Promise.all(
        Array.from({ length: 8 }, () => s.claimIdempotencyKey(scope('k1'), 'fp', isoAt(DAY))),
      );
      assert.equal(
        count(results, (r) => r.kind === 'reserved'),
        1,
      );
      assert.equal(
        count(results, (r) => r.kind === 'in-flight'),
        7,
      );
    },
  },
  {
    name: 'idempotency claims survive a reopen',
    uses: CLAIMS,
    needsReopen: true,
    async run({ store, reopen }) {
      const s = claims(store);
      await s.claimIdempotencyKey(scope('done'), 'fp', isoAt(DAY));
      await s.updateIdempotencyKey(scope('done'), { kind: 'completed', status: 201, body: [1] });
      await s.claimIdempotencyKey(scope('unknown'), 'fp', isoAt(DAY));
      await s.updateIdempotencyKey(scope('unknown'), { kind: 'unresolved' });

      const reopened = claims(await reopen());
      assert.deepEqual(await reopened.claimIdempotencyKey(scope('done'), 'fp', isoAt(DAY)), {
        kind: 'replay',
        status: 201,
        body: [1],
      });
      assert.deepEqual(await reopened.claimIdempotencyKey(scope('unknown'), 'fp', isoAt(DAY)), {
        kind: 'unresolved',
      });
    },
  },
];

const HOLD_CASES: readonly CaseSpec[] = [
  {
    name: 'a new authorization hold is reserved',
    uses: HOLDS,
    async run({ store }) {
      const s = holds(store);
      assert.equal(await s.getAuthorizationHoldState('ref1'), undefined);
      assert.deepEqual(await s.reserveAuthorizationHold(hold('ref1')), { kind: 'reserved' });
      assert.equal(await s.getAuthorizationHoldState('ref1'), 'reserved');
    },
  },
  {
    name: 'a held reference is refused with its state',
    uses: HOLDS,
    async run({ store }) {
      const s = holds(store);
      for (const to of ['consumed', 'uncertain'] as const) {
        const ref = `ref-${to}`;
        await s.reserveAuthorizationHold(hold(ref));
        assert.deepEqual(await s.reserveAuthorizationHold(hold(ref, { requestId: 'req-2' })), {
          kind: 'replayed',
          state: 'reserved',
        });
        assert.equal(await s.transitionAuthorizationHold(ref, to), true);
        assert.deepEqual(await s.reserveAuthorizationHold(hold(ref, { requestId: 'req-3' })), {
          kind: 'replayed',
          state: to,
        });
      }
    },
  },
  {
    name: 'a binding takes a second reference only after the first is released',
    uses: HOLDS,
    async run({ store }) {
      const s = holds(store);
      const shared = { bindingReference: 'checkout-jti' };
      await s.reserveAuthorizationHold(hold('ref1', shared));
      assert.deepEqual(await s.reserveAuthorizationHold(hold('ref2', shared)), {
        kind: 'replayed',
        state: 'reserved',
      });
      assert.equal(await s.getAuthorizationHoldState('ref2'), undefined);

      await s.transitionAuthorizationHold('ref1', 'released');
      assert.deepEqual(await s.reserveAuthorizationHold(hold('ref2', shared)), {
        kind: 'reserved',
      });
      // ref1 is released, but its binding is held again, now by ref2
      assert.deepEqual(await s.reserveAuthorizationHold(hold('ref1', shared)), {
        kind: 'replayed',
        state: 'reserved',
      });
    },
  },
  {
    name: 'consumed and released holds are final',
    uses: HOLDS,
    async run({ store }) {
      const s = holds(store);
      await s.reserveAuthorizationHold(hold('spent'));
      await s.transitionAuthorizationHold('spent', 'consumed');
      assert.equal(await s.transitionAuthorizationHold('spent', 'released'), false);
      assert.equal(await s.transitionAuthorizationHold('spent', 'uncertain'), false);
      assert.equal(await s.getAuthorizationHoldState('spent'), 'consumed');

      await s.reserveAuthorizationHold(hold('freed'));
      await s.transitionAuthorizationHold('freed', 'released');
      assert.equal(await s.transitionAuthorizationHold('freed', 'consumed'), false);
      assert.equal(await s.getAuthorizationHoldState('freed'), 'released');
    },
  },
  {
    name: 'a repeated hold transition returns true, and a missing hold false',
    uses: HOLDS,
    async run({ store }) {
      const s = holds(store);
      await s.reserveAuthorizationHold(hold('ref1'));
      assert.equal(await s.transitionAuthorizationHold('ref1', 'consumed', 'req-ref1'), true);
      assert.equal(await s.transitionAuthorizationHold('ref1', 'consumed', 'req-ref1'), true);
      assert.equal(await s.transitionAuthorizationHold('missing', 'released'), false);
    },
  },
  {
    name: 'an uncertain hold can still be consumed or released',
    uses: HOLDS,
    async run({ store }) {
      const s = holds(store);
      for (const to of ['consumed', 'released'] as const) {
        await s.reserveAuthorizationHold(hold(to));
        assert.equal(await s.transitionAuthorizationHold(to, 'uncertain'), true);
        assert.equal(await s.transitionAuthorizationHold(to, to), true);
        assert.equal(await s.getAuthorizationHoldState(to), to);
      }
    },
  },
  {
    name: 'a former holder cannot change a hold reserved by a new request',
    uses: HOLDS,
    async run({ store }) {
      const s = holds(store);
      await s.reserveAuthorizationHold(hold('ref1', { requestId: 'req-a' }));
      assert.equal(await s.transitionAuthorizationHold('ref1', 'released', 'req-a'), true);
      assert.deepEqual(await s.reserveAuthorizationHold(hold('ref1', { requestId: 'req-b' })), {
        kind: 'reserved',
      });

      assert.equal(await s.transitionAuthorizationHold('ref1', 'consumed', 'req-a'), false);
      assert.equal(await s.transitionAuthorizationHold('ref1', 'uncertain', 'req-a'), false);
      // A late release from the old holder is acknowledged and changes nothing
      assert.equal(await s.transitionAuthorizationHold('ref1', 'released', 'req-a'), true);
      assert.equal(await s.getAuthorizationHoldState('ref1'), 'reserved');
      assert.equal(await s.transitionAuthorizationHold('ref1', 'consumed', 'req-b'), true);
    },
  },
  {
    name: 'orphan holds are old reserved holds whose request has no payment attempt',
    uses: HOLDS,
    async run({ store, clock }) {
      const s = holds(store);
      const attempt = (requestId: string, replayKey: string) => ({
        requestId,
        resourceId: 'resource.report',
        provider: 'x402',
        replayKey,
        amount: '0.01',
        currency: 'USDC',
      });
      const metadata = { mandateIssuer: 'https://issuer.example' };
      await s.reserveAuthorizationHold(hold('orphan', { requestId: 'req-orphan', metadata }));
      await s.reserveAuthorizationHold(hold('paying', { requestId: 'req-paying' }));
      await s.reservePaymentAttempt(attempt('req-paying', 'rk-paying'));
      await s.reserveAuthorizationHold(hold('spent', { requestId: 'req-spent' }));
      await s.transitionAuthorizationHold('spent', 'consumed');
      // Its attempt is rejected, then replaced when the store supports reclaim
      await s.reserveAuthorizationHold(hold('replaced', { requestId: 'req-replaced' }));
      await s.reservePaymentAttempt(attempt('req-replaced', 'rk-replaced'));
      await s.updatePaymentAttempt({ replayKey: 'rk-replaced', status: 'rejected' });
      await s
        .reservePaymentAttempt({ ...attempt('req-retry', 'rk-replaced'), reclaimRejected: true })
        .catch(() => undefined);
      clock.advance(10 * MINUTE);
      await s.reserveAuthorizationHold(hold('young', { requestId: 'req-young' }));
      clock.advance(MINUTE);

      const orphans = await s.listOrphanAuthorizationHolds({ updatedBefore: isoAt(5 * MINUTE) });
      assert.deepEqual(orphans, [
        {
          ...hold('orphan', { requestId: 'req-orphan', metadata }),
          state: 'reserved',
          createdAt: isoAt(0),
          updatedAt: isoAt(0),
        },
      ]);
      const all = await s.listOrphanAuthorizationHolds({ updatedBefore: isoAt(11 * MINUTE) });
      assert.deepEqual(
        all.map((h) => h.reference),
        ['orphan', 'young'],
      );
      const first = await s.listOrphanAuthorizationHolds({
        updatedBefore: isoAt(11 * MINUTE),
        limit: 1,
      });
      assert.deepEqual(
        first.map((h) => h.reference),
        ['orphan'],
      );
    },
  },
  {
    name: 'concurrent reservations of one reference reserve it once',
    uses: HOLDS,
    async run({ store }) {
      const s = holds(store);
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          s.reserveAuthorizationHold(hold('ref1', { requestId: `req-${i}` })),
        ),
      );
      assert.equal(
        count(results, (r) => r.kind === 'reserved'),
        1,
      );
      assert.equal(
        count(results, (r) => r.kind === 'replayed'),
        7,
      );
    },
  },
  {
    name: 'concurrent reservations of two references on one binding reserve one',
    uses: HOLDS,
    async run({ store }) {
      const s = holds(store);
      const shared = { bindingReference: 'checkout-jti' };
      const results = await Promise.all([
        s.reserveAuthorizationHold(hold('ref1', shared)),
        s.reserveAuthorizationHold(hold('ref2', shared)),
      ]);
      assert.equal(
        count(results, (r) => r.kind === 'reserved'),
        1,
      );
    },
  },
  {
    name: 'authorization holds survive a reopen',
    uses: HOLDS,
    needsReopen: true,
    async run({ store, reopen }) {
      const s = holds(store);
      await s.reserveAuthorizationHold(hold('spent'));
      await s.transitionAuthorizationHold('spent', 'consumed');
      await s.reserveAuthorizationHold(hold('held'));

      const reopened = holds(await reopen());
      assert.equal(await reopened.getAuthorizationHoldState('spent'), 'consumed');
      assert.deepEqual(await reopened.reserveAuthorizationHold(hold('spent')), {
        kind: 'replayed',
        state: 'consumed',
      });
      assert.deepEqual(
        await reopened.reserveAuthorizationHold(
          hold('other', { bindingReference: 'binding-of-held' }),
        ),
        { kind: 'replayed', state: 'reserved' },
      );
    },
  },
];

const TASK_CASES: readonly CaseSpec[] = [
  {
    name: 'a pending task reads back until it is taken, and only once',
    uses: TASKS,
    async run({ store }) {
      const s = tasks(store);
      const stored = task('task1', { adapterData: { contextId: 'ctx', network: 'eip155:8453' } });
      assert.equal(await s.putPendingTask(stored, { maxTasks: 10 }), true);
      assert.deepEqual(await s.getPendingTask('task1'), stored);
      assert.deepEqual(await s.takePendingTask('task1'), stored);
      assert.equal(await s.getPendingTask('task1'), undefined);
      assert.equal(await s.takePendingTask('task1'), undefined);

      const plain = task('task2');
      await s.putPendingTask(plain, { maxTasks: 10 });
      assert.deepEqual(await s.getPendingTask('task2'), plain);
    },
  },
  {
    name: 'a pending task with the same id replaces the earlier one',
    uses: TASKS,
    async run({ store }) {
      const s = tasks(store);
      await s.putPendingTask(task('task1'), { maxTasks: 10 });
      const replacement = task('task1', { input: { symbol: 'BTC' } });
      await s.putPendingTask(replacement, { maxTasks: 10 });
      assert.deepEqual(await s.getPendingTask('task1'), replacement);
    },
  },
  {
    name: 'an expired pending task cannot be read or taken',
    uses: TASKS,
    async run({ store, clock }) {
      const s = tasks(store);
      const stored = task('task1', { expiresAt: isoAt(MINUTE) });
      await s.putPendingTask(stored, { maxTasks: 10 });
      clock.advance(MINUTE - 1);
      assert.deepEqual(await s.getPendingTask('task1'), stored);
      clock.advance(2);
      assert.equal(await s.getPendingTask('task1'), undefined);
      assert.equal(await s.takePendingTask('task1'), undefined);
    },
  },
  {
    name: 'maxTasks refuses a task while that many are unexpired',
    uses: TASKS,
    async run({ store, clock }) {
      const s = tasks(store);
      const soon = { expiresAt: isoAt(MINUTE) };
      assert.equal(await s.putPendingTask(task('a', soon), { maxTasks: 2 }), true);
      assert.equal(await s.putPendingTask(task('b', soon), { maxTasks: 2 }), true);
      assert.equal(await s.putPendingTask(task('c'), { maxTasks: 2 }), false);
      assert.equal(await s.getPendingTask('c'), undefined);

      // Expired tasks free capacity for new tasks
      clock.advance(MINUTE + 1);
      assert.equal(await s.putPendingTask(task('c'), { maxTasks: 2 }), true);
      assert.equal(await s.putPendingTask(task('d'), { maxTasks: 2 }), true);
      assert.equal(await s.putPendingTask(task('e'), { maxTasks: 2 }), false);
    },
  },
  {
    name: 'concurrent takes of one pending task return it once',
    uses: TASKS,
    async run({ store }) {
      const s = tasks(store);
      await s.putPendingTask(task('task1'), { maxTasks: 10 });
      const results = await Promise.all(
        Array.from({ length: 8 }, () => s.takePendingTask('task1')),
      );
      assert.equal(
        count(results, (r) => r !== undefined),
        1,
      );
    },
  },
  {
    name: 'pending tasks survive a reopen',
    uses: TASKS,
    needsReopen: true,
    async run({ store, reopen }) {
      const s = tasks(store);
      const stored = task('task1', { adapterData: { contextId: 'ctx' } });
      await s.putPendingTask(stored, { maxTasks: 10 });
      const reopened = tasks(await reopen());
      assert.deepEqual(await reopened.takePendingTask('task1'), stored);
    },
  },
];

const ids = (list: readonly TaskRecord[]): string[] => list.map((r) => r.id);

const TASK_RECORD_CASES: readonly CaseSpec[] = [
  {
    name: 'a task record reads back by id and lists in its group',
    uses: RECORDS,
    async run({ store }) {
      const s = records(store);
      const stored = record('rec1');
      assert.equal(await s.putTaskRecord(stored, { maxRecords: 10 }), true);
      assert.deepEqual(await s.getTaskRecord('rec1'), stored);
      assert.deepEqual(await s.listTaskRecords({ protocol: 'a2a', groupId: 'group-1' }), [stored]);
      assert.equal(await s.getTaskRecord('rec2'), undefined);
    },
  },
  {
    name: 'a task record with the same id replaces the earlier one, even at maxRecords',
    uses: RECORDS,
    async run({ store }) {
      const s = records(store);
      assert.equal(
        await s.putTaskRecord(record('rec1', { state: 'TASK_STATE_WORKING' }), { maxRecords: 1 }),
        true,
      );
      const finished = record('rec1', { updatedAt: isoAt(MINUTE) });
      assert.equal(await s.putTaskRecord(finished, { maxRecords: 1 }), true);
      assert.deepEqual(await s.getTaskRecord('rec1'), finished);
      assert.equal(await s.putTaskRecord(record('rec2'), { maxRecords: 1 }), false);
      assert.deepEqual(ids(await s.listTaskRecords({ protocol: 'a2a', groupId: 'group-1' })), [
        'rec1',
      ]);
    },
  },
  {
    name: 'an expired task record cannot be read or listed',
    uses: RECORDS,
    async run({ store, clock }) {
      const s = records(store);
      const stored = record('rec1', { expiresAt: isoAt(MINUTE) });
      await s.putTaskRecord(stored, { maxRecords: 10 });
      clock.advance(MINUTE - 1);
      assert.deepEqual(await s.getTaskRecord('rec1'), stored);
      clock.advance(2);
      assert.equal(await s.getTaskRecord('rec1'), undefined);
      assert.deepEqual(await s.listTaskRecords({ protocol: 'a2a', groupId: 'group-1' }), []);
    },
  },
  {
    name: 'maxRecords refuses a new task record while that many are unexpired',
    uses: RECORDS,
    async run({ store, clock }) {
      const s = records(store);
      const soon = { expiresAt: isoAt(MINUTE) };
      assert.equal(await s.putTaskRecord(record('a', soon), { maxRecords: 2 }), true);
      assert.equal(await s.putTaskRecord(record('b', soon), { maxRecords: 2 }), true);
      assert.equal(await s.putTaskRecord(record('c'), { maxRecords: 2 }), false);
      assert.equal(await s.getTaskRecord('c'), undefined);

      // Expired records free capacity for new records
      clock.advance(MINUTE + 1);
      assert.equal(await s.putTaskRecord(record('c'), { maxRecords: 2 }), true);
      assert.equal(await s.putTaskRecord(record('d'), { maxRecords: 2 }), true);
      assert.equal(await s.putTaskRecord(record('e'), { maxRecords: 2 }), false);
    },
  },
  {
    name: 'at maxRecords, a new task record evicts the oldest evictable one',
    uses: RECORDS,
    async run({ store }) {
      const s = records(store);
      const put = (r: TaskRecord) => s.putTaskRecord(r, { maxRecords: 3 });
      const paid = record('paid', { updatedAt: isoAt(0) });
      const older = record('older', { updatedAt: isoAt(1), evictable: true });
      const newer = record('newer', { updatedAt: isoAt(2), evictable: true });
      assert.equal(await put(paid), true);
      assert.equal(await put(newer), true);
      assert.equal(await put(older), true);
      assert.deepEqual(await s.getTaskRecord('older'), older);

      assert.equal(await put(record('next', { updatedAt: isoAt(3) })), true);
      assert.equal(await s.getTaskRecord('older'), undefined);
      assert.equal(await put(record('last', { updatedAt: isoAt(4) })), true);
      assert.equal(await s.getTaskRecord('newer'), undefined);
      // No evictable record is left
      assert.equal(await put(record('refused', { evictable: true })), false);
      assert.deepEqual(ids(await s.listTaskRecords({ protocol: 'a2a', groupId: 'group-1' })), [
        'last',
        'next',
        'paid',
      ]);
    },
  },
  {
    name: 'a lower maxRecords evicts enough evictable task records for a new one to fit',
    uses: RECORDS,
    async run({ store }) {
      const s = records(store);
      for (const [i, id] of ['e1', 'e2', 'e3'].entries()) {
        await s.putTaskRecord(record(id, { updatedAt: isoAt(i), evictable: true }), {
          maxRecords: 10,
        });
      }
      await s.putTaskRecord(record('paid', { updatedAt: isoAt(0) }), { maxRecords: 10 });

      assert.equal(
        await s.putTaskRecord(record('new', { updatedAt: isoAt(5) }), { maxRecords: 2 }),
        true,
      );
      assert.deepEqual(ids(await s.listTaskRecords({ protocol: 'a2a', groupId: 'group-1' })), [
        'new',
        'paid',
      ]);
    },
  },
  {
    name: 'replacing a task record sets whether it is evictable',
    uses: RECORDS,
    async run({ store }) {
      const s = records(store);
      const put = (r: TaskRecord) => s.putTaskRecord(r, { maxRecords: 2 });
      await put(record('kept', { state: 'TASK_STATE_WORKING' }));
      await put(record('working', { state: 'TASK_STATE_WORKING', evictable: true }));
      await put(record('kept', { evictable: true }));
      await put(record('working'));

      assert.equal(await put(record('new')), true);
      assert.equal(await s.getTaskRecord('kept'), undefined);
      assert.notEqual(await s.getTaskRecord('working'), undefined);
    },
  },
  {
    name: 'task records list one protocol and group, by updatedAt then id, both descending',
    uses: RECORDS,
    async run({ store }) {
      const s = records(store);
      const put = (r: TaskRecord) => s.putTaskRecord(r, { maxRecords: 10 });
      await put(record('r1', { updatedAt: isoAt(1) }));
      await put(record('r2', { updatedAt: isoAt(3) }));
      await put(record('r3', { updatedAt: isoAt(3) }));
      await put(record('r4', { updatedAt: isoAt(2), groupId: 'group-2' }));
      await put(record('r5', { updatedAt: isoAt(2), protocol: 'mcp' }));
      assert.deepEqual(ids(await s.listTaskRecords({ protocol: 'a2a', groupId: 'group-1' })), [
        'r3',
        'r2',
        'r1',
      ]);
      assert.deepEqual(ids(await s.listTaskRecords({ protocol: 'a2a', groupId: 'group-2' })), [
        'r4',
      ]);
      assert.deepEqual(ids(await s.listTaskRecords({ protocol: 'mcp', groupId: 'group-1' })), [
        'r5',
      ]);
      assert.deepEqual(await s.listTaskRecords({ protocol: 'a2a', groupId: 'group-3' }), []);
    },
  },
  {
    name: 'concurrent task record puts at maxRecords store only as many as fit',
    uses: RECORDS,
    async run({ store }) {
      const s = records(store);
      await s.putTaskRecord(record('first'), { maxRecords: 3 });
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => s.putTaskRecord(record(`rec${i}`), { maxRecords: 3 })),
      );
      assert.equal(
        count(results, (r) => r),
        2,
      );
      const listed = await s.listTaskRecords({ protocol: 'a2a', groupId: 'group-1' });
      assert.equal(listed.length, 3);
    },
  },
  {
    name: 'task records survive a reopen',
    uses: RECORDS,
    needsReopen: true,
    async run({ store, reopen }) {
      const s = records(store);
      const stored = record('rec1');
      await s.putTaskRecord(stored, { maxRecords: 10 });
      const reopened = records(await reopen());
      assert.deepEqual(await reopened.getTaskRecord('rec1'), stored);
    },
  },
];

const RECEIPT_CASES: readonly CaseSpec[] = [
  {
    name: 'an authorization receipt reads back by reference with the fields it was stored with',
    uses: RECEIPTS,
    async run({ store }) {
      const s = receipts(store);
      const refusal = receipt('r1', {
        status: 'error',
        error: 'invalid_credential',
        reason: 'invalid_signature',
      });
      const bare: AuthorizationReceiptRecord = {
        method: 'ap2',
        reference: 'r2',
        status: 'success',
        receipt: 'signed-receipt-for-r2',
        createdAt: isoAt(0),
      };
      assert.deepEqual(await s.putAuthorizationReceipt(refusal), refusal);
      assert.deepEqual(await s.putAuthorizationReceipt(bare), bare);
      assert.deepEqual(await s.getAuthorizationReceipt('r1'), refusal);
      // Optional fields must stay absent on readback
      assert.deepEqual(await s.getAuthorizationReceipt('r2'), bare);
    },
  },
  {
    name: 'the first authorization receipt for a reference wins',
    uses: RECEIPTS,
    async run({ store, clock }) {
      const s = receipts(store);
      const first = receipt('r1');
      await s.putAuthorizationReceipt(first);
      clock.advance(MINUTE);
      const later = receipt('r1', {
        status: 'error',
        error: 'paid_not_delivered',
        receipt: 'another-signed-receipt',
        createdAt: isoAt(MINUTE),
      });
      assert.deepEqual(await s.putAuthorizationReceipt(later), first);
      assert.deepEqual(await s.getAuthorizationReceipt('r1'), first);
    },
  },
  {
    name: 'an unknown reference has no authorization receipt',
    uses: RECEIPTS,
    async run({ store }) {
      const s = receipts(store);
      await s.putAuthorizationReceipt(receipt('r1'));
      assert.equal(await s.getAuthorizationReceipt('r2'), undefined);
      assert.equal(await s.getAuthorizationReceipt(''), undefined);
    },
  },
  {
    name: 'concurrent puts of one reference store one authorization receipt',
    uses: RECEIPTS,
    async run({ store }) {
      const s = receipts(store);
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          s.putAuthorizationReceipt(receipt('r1', { receipt: `signed-${i}` })),
        ),
      );
      const stored = await s.getAuthorizationReceipt('r1');
      assert.ok(stored !== undefined);
      for (const result of results) assert.deepEqual(result, stored);
    },
  },
  {
    name: 'authorization receipts survive a reopen',
    uses: RECEIPTS,
    needsReopen: true,
    async run({ store, reopen }) {
      const s = receipts(store);
      const stored = receipt('r1', { status: 'error', error: 'invalid_mandate' });
      await s.putAuthorizationReceipt(stored);
      const reopened = receipts(await reopen());
      assert.deepEqual(await reopened.getAuthorizationReceipt('r1'), stored);
      assert.deepEqual(await reopened.putAuthorizationReceipt(receipt('r1')), stored);
    },
  },
];

export const RECORD_CASES: readonly CaseSpec[] = [
  ...CLAIM_CASES,
  ...HOLD_CASES,
  ...TASK_CASES,
  ...TASK_RECORD_CASES,
  ...RECEIPT_CASES,
];
