// What the pipeline's stages share: its options, and event and persistence writes that never fail a flow
import type { AuthorizationProvider, AuthorizationRecord } from '../../domain/authorization';
import type { PaymentMethodName } from '../../domain/common';
import type { CommerceEvent, EventSink } from '../../domain/event';
import type {
  PaymentProvider,
  PaymentRequirement,
  PaymentResult,
  PaymentSubmission,
} from '../../domain/payment';
import type { CanonicalRequest } from '../../domain/request';
import type { CommerceResource, ResourceRegistry } from '../../domain/resource';
import type { AuthorizationHoldState, PersistenceFailure } from '../../domain/transaction';
import { describeError, redactedErrorText } from '../../errors';
import type { BackendExecutor } from '../../interfaces/backend';
import type { Logger } from '../../interfaces/logger';
import type { Clock, IdGenerator } from '../../interfaces/runtime';
import type { ReceiptStore, TransactionStep } from '../../interfaces/store';
import { isRecord } from '../../is-record';
import type { Flow } from '../journal';
import type { RetryTicket } from './retry';

export interface CreateExecutionPipelineOptions {
  readonly resources: ResourceRegistry;
  readonly paymentProviders: readonly PaymentProvider[];
  /** Defaults to none */
  readonly authorizationProviders?: readonly AuthorizationProvider[];
  readonly store: ReceiptStore;
  readonly backend: BackendExecutor;
  readonly events: EventSink;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /**
   * Gateway public base URL (`merchant.publicBaseUrl`) used in merchant keys
   * and retry scopes. Required when `merchantKey` is true or `redelivery` is configured.
   */
  readonly deployment?: string;
  /** Optional advisory scorers keyed by payment provider name */
  readonly scorers?: Readonly<Partial<Record<PaymentMethodName, PaymentScorer>>>;
}

/** Scoring input for a verified payment with a reserved replay key */
export interface PaymentScoreInput {
  readonly payment: PaymentSubmission;
  readonly requirement: PaymentRequirement;
  readonly verification: PaymentResult;
  readonly transactionId: string;
  readonly requestId: string;
}

/**
 * The pipeline calls the provider's scorer once after verification and replay
 * reservation, before either settlement or the backend call begins. It adds
 * any entry to `payment.verified` as advisory data.
 */
export interface PaymentScorer {
  /** Recorded as `scorer` on every entry */
  readonly name: string;
  /**
   * Return an entry, or `undefined` if the scorer skips the payment. The pipeline
   * records a thrown error with reason `hook-error`.
   */
  score(input: PaymentScoreInput): Promise<Readonly<Record<string, unknown>> | undefined>;
  /** Receive events from the gateway sink. Return promptly and handle errors internally */
  observe(event: CommerceEvent): void;
  /** Wait for outstanding scorer work during gateway shutdown */
  close(): Promise<void>;
}

export type HoldAction = 'consume' | 'release' | 'markUncertain';

/** A settled purchase, and whether the buyer received its response */
export interface SettledPurchase {
  readonly requestId: string;
  readonly transactionId: string;
  readonly delivered: boolean;
}

/** The signed receipt, if available, and whether the write failed */
export interface IssuedAuthorizationReceipt {
  readonly receipt?: string;
  readonly storeFailed: boolean;
}

/**
 * Signs and attempts to store the receipt for a reserved authorization
 * whose payment settled. Core discovers it through a provider's `receipts`
 * member, an extension to the frozen provider interface.
 */
export interface AuthorizationReceiptIssuer {
  issue(reservationId: string, purchase: SettledPurchase): Promise<IssuedAuthorizationReceipt>;
}

/** Find the provider's receipt issuer when it exposes a callable `issue` method */
export function receiptIssuerOf(
  provider: AuthorizationProvider,
): AuthorizationReceiptIssuer | undefined {
  const receipts: unknown = (provider as { readonly receipts?: unknown }).receipts;
  return isRecord(receipts) && typeof receipts['issue'] === 'function'
    ? (receipts as unknown as AuthorizationReceiptIssuer)
    : undefined;
}

/**
 * Issue a final receipt while preserving the purchase outcome. If the
 * issuer throws, log the exception when a logger is available and return
 * without a receipt.
 */
export async function issueFinalReceipt(
  issuer: AuthorizationReceiptIssuer,
  reservationId: string,
  purchase: SettledPurchase,
  logger: Logger | undefined,
): Promise<IssuedAuthorizationReceipt> {
  try {
    return await issuer.issue(reservationId, purchase);
  } catch (error) {
    logger?.error(
      { err: redactedErrorText(error), ...purchase },
      'Authorization receipt issuer threw; the outcome stands without a receipt',
    );
    return { storeFailed: false };
  }
}

/**
 * An authorization reservation and its receipt summary. `finalize` returns
 * false on provider errors; journal state changes only after it returns true.
 */
export interface AuthorizationHold {
  readonly record: AuthorizationRecord;
  /** Handle used to consume, release or mark the reservation uncertain */
  readonly reservationId: string;
  finalize(action: HoldAction): Promise<boolean>;
  /** Optional issuer for this hold's final receipt */
  readonly receipts?: AuthorizationReceiptIssuer;
}

/** Journal step data before the pipeline adds its transaction ID and timestamp */
export type StepBody = TransactionStep extends infer S
  ? S extends TransactionStep
    ? Omit<S, 'transactionId' | 'at'>
    : never
  : never;

const HOLD_STATES: Readonly<Record<HoldAction, AuthorizationHoldState>> = {
  consume: 'consumed',
  release: 'released',
  markUncertain: 'uncertain',
};

/** A verified, reserved payment and everything its settlement needs */
export interface SettleArgs {
  readonly flow: Flow;
  readonly request: CanonicalRequest;
  readonly resource: CommerceResource;
  readonly provider: PaymentProvider;
  readonly requirement: PaymentRequirement;
  readonly payment: PaymentSubmission;
  readonly verification: PaymentResult;
  readonly replayKey: string;
  readonly hold: AuthorizationHold | undefined;
  /** Derived backend key for a resource with `idempotency.merchantKey` enabled */
  readonly merchantKey?: string;
  /** Retry claim to finalize after delivery or failure */
  readonly retry?: RetryTicket;
}

export interface PipelineContext {
  readonly options: CreateExecutionPipelineOptions;
  /** Emits an event; a failing sink is logged, never thrown */
  readonly safeEmit: (event: CommerceEvent) => Promise<void>;
  /**
   * Run a store write, returning true on success and false on failure.
   * Write errors are logged at error level; a supplied `failure` label is
   * recorded once in `flow.persistenceFailures`.
   */
  readonly safePersist: (
    flow: Flow,
    op: () => Promise<void>,
    label: string,
    failure?: PersistenceFailure,
  ) => Promise<boolean>;
  /** Record a journal step when enabled, logging store errors instead of aborting */
  readonly recordStep: (flow: Flow, step: StepBody) => Promise<void>;
  /** Apply a hold action and attempt its journal step only after provider success */
  readonly finalizeHold: (
    flow: Flow,
    hold: AuthorizationHold | undefined,
    action: HoldAction,
  ) => Promise<void>;
  readonly buildEvent: (
    flow: Flow,
    partial: Omit<CommerceEvent, 'id' | 'at' | 'requestId' | 'transactionId'>,
  ) => CommerceEvent;
}

export function createPipelineContext(options: CreateExecutionPipelineOptions): PipelineContext {
  async function safeEmit(event: CommerceEvent): Promise<void> {
    try {
      await options.events.emit(event);
    } catch (error) {
      options.logger.error(
        { err: describeError(error), eventType: event.type, requestId: event.requestId },
        'Event sink failed; commerce flow continues',
      );
    }
  }

  async function safePersist(
    flow: Flow,
    op: () => Promise<void>,
    label: string,
    failure?: PersistenceFailure,
  ): Promise<boolean> {
    try {
      await op();
      return true;
    } catch (error) {
      options.logger.error(
        {
          err: describeError(error),
          requestId: flow.request.requestId,
          transactionId: flow.transactionId,
        },
        `Persistence failed: ${label}`,
      );
      if (failure !== undefined && !flow.persistenceFailures.includes(failure)) {
        flow.persistenceFailures.push(failure);
      }
      return false;
    }
  }

  async function recordStep(flow: Flow, step: StepBody): Promise<void> {
    const record = options.store.recordTransactionStep;
    if (!flow.journaled || record === undefined) return;
    const full = {
      ...step,
      transactionId: flow.transactionId,
      at: options.clock.nowIso(),
    } as TransactionStep;
    await safePersist(
      flow,
      () => record.call(options.store, full),
      `recordTransactionStep(${step.kind})`,
      'journal',
    );
  }

  async function finalizeHold(
    flow: Flow,
    hold: AuthorizationHold | undefined,
    action: HoldAction,
  ): Promise<void> {
    if (hold === undefined || !(await hold.finalize(action))) return;
    // Defer the journal's consumed state until the final receipt attempt.
    // A failed write leaves the hold pending for reconciliation.
    if (action === 'consume' && hold.receipts !== undefined) {
      flow.receiptPending = true;
      return;
    }
    await recordStep(flow, { kind: 'hold', hold: HOLD_STATES[action] });
  }

  function buildEvent(
    flow: Flow,
    partial: Omit<CommerceEvent, 'id' | 'at' | 'requestId' | 'transactionId'>,
  ): CommerceEvent {
    return {
      id: options.ids.next('evt'),
      at: options.clock.nowIso(),
      requestId: flow.request.requestId,
      transactionId: flow.transactionId,
      ...partial,
    };
  }

  return { options, safeEmit, safePersist, recordStep, finalizeHold, buildEvent };
}
