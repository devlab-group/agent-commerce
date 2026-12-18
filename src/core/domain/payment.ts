/**
 * Canonical payment model. FROZEN CONTRACT.
 *
 * Core decides that a payment is required and for how much. Payment providers
 * decide how the challenge is encoded, verified and settled. No x402- or
 * EVM-specific type may appear in this file.
 */
import type {
  AdapterDescriptor,
  AdapterHealth,
  DecimalAmount,
  IsoTimestamp,
  PaymentMethodName,
  ProtocolName,
} from './common';
import type { PaymentAttempt } from './receipt';
import type { CommerceResource } from './resource';

/**
 * `PaymentResult.metadata` key for public coordinates returned by `verify`
 * for later provider reconciliation. Core must store the value unchanged and
 * interpret only `expiresAt`. Never include signatures, payloads or
 * transaction bytes. Experimental: may change in a minor release.
 */
export const RECONCILIATION_METADATA_KEY = 'reconciliation';

/**
 * Provider-native payment challenge, opaque to core. For x402 the `accepts`
 * entries are x402 `PaymentRequirements` objects, passed to protocol adapters
 * verbatim.
 */
export interface PaymentChallenge {
  readonly provider: PaymentMethodName;
  /** Provider protocol version, e.g. the x402 `x402Version` value as a string */
  readonly version: string;
  readonly accepts: readonly Readonly<Record<string, unknown>>[];
  /**
   * The provider's own challenge document, verbatim: for x402 v2 the
   * `PaymentRequired` object a buyer's client consumes, for MPP an object
   * carrying the serialized `WWW-Authenticate` challenge. Opaque to core.
   *
   * `accepts` alone is not that document: x402 v2 carries the resource
   * description and protocol version on the envelope. Adapters with a native
   * channel for it (x402's `PAYMENT-REQUIRED` header, MPP's `WWW-Authenticate`)
   * send it there as is, so every surface offers the same challenge.
   */
  readonly envelope?: Readonly<Record<string, unknown>>;
}

/**
 * What the buyer must pay, in canonical terms, plus the provider-native
 * challenge the buyer's client needs to construct a payment
 */
export interface PaymentRequirement {
  readonly id: string;
  readonly requestId: string;
  readonly resourceId: string;
  readonly provider: PaymentMethodName;
  readonly amount: DecimalAmount;
  readonly currency: string;
  /**
   * Merchant-controlled settlement destination, never a gateway-owned wallet.
   * Multi-offer challenges omit this, `network` and `asset`; selection
   * supplies the chosen offer's terms.
   */
  readonly destination?: string;
  readonly network?: string;
  readonly asset?: string;
  readonly expiresAt?: IsoTimestamp;
  readonly challenge: PaymentChallenge;
  /**
   * Settlement order for this requirement. Takes precedence over
   * `metadata.settleAfterBackend`. Atomic rails require `upfront`.
   */
  readonly paymentFlow?: PaymentFlow;
  /**
   * Provider data. The pipeline interprets only the two deprecated keys
   * scheduled for removal in 3.0.0. Use `paymentFlow` in place of
   * `settleAfterBackend: true` and `PaymentLifecycle.retryAfterRejection`
   * in place of `reuseRejectedAuthorization: true`.
   */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * With `upfront`, the pipeline charges before calling the backend. With
 * `authorization`, it charges only after the backend succeeds.
 */
export type PaymentFlow = 'upfront' | 'authorization';

/**
 * Outcomes of {@link PaymentProvider.charge} that report non-submission,
 * unknown settlement or pending confirmation
 */
export type PaymentUncertainOutcome = 'not-submitted' | 'unconfirmed' | 'pending';

/**
 * How a rail verifies, charges and settles a payment. `createExecutionPipeline`
 * validates the declaration, including whether `committed` and `final` agree
 * with the declared outcomes and available hooks.
 */
export interface PaymentLifecycle {
  /**
   * With `separate`, `verify` checks the proof and `charge` moves funds.
   * With `atomic`, `verify` checks the proof locally and `charge` verifies
   * and pays in one step. Atomic rails require `upfront` and forbid scorers.
   */
  readonly verification: 'separate' | 'atomic';
  /**
   * A charge can return a verdict or a declared uncertain outcome. Only an
   * `asynchronous` charge can return `pending`. The pipeline then
   * withholds the backend response, and reconciliation can resolve the attempt.
   */
  readonly settlement: 'synchronous' | 'asynchronous';
  /**
   * With `on-charge`, the rail commits funds on submission. With `on-settled`,
   * the rail commits funds only when it reports settlement and must omit
   * `unconfirmed` and `pending` from `uncertainOutcomes`.
   */
  readonly committed: 'on-charge' | 'on-settled';
  /**
   * With `on-settled`, a settled verdict is final. With `external`, the rail
   * determines finality outside the request and must implement `reconcile`.
   */
  readonly final: 'on-settled' | 'external';
  /**
   * The uncertain outcomes `charge` may return. List `pending` exactly when
   * `settlement` is `asynchronous`. The pipeline treats a throw or an
   * undeclared uncertain outcome as `unconfirmed`.
   */
  readonly uncertainOutcomes: readonly PaymentUncertainOutcome[];
  /**
   * Allows the pipeline to reserve a rejected attempt again. The rail still
   * enforces its nonce rules.
   */
  readonly retryAfterRejection: boolean;
}

/**
 * The outcome of {@link PaymentProvider.charge}. `settled` and `rejected`
 * carry the matching result. `not-submitted` means the provider sent nothing,
 * so the pipeline releases the authorization hold. With `unconfirmed`, funds
 * may have moved. `pending` means an asynchronous rail submitted the payment
 * and confirmation is still outstanding.
 *
 * `cause` on `not-submitted` and `unconfirmed` holds the error behind the
 * outcome. The pipeline makes it the cause of the error it raises, which
 * operator logs follow, and never sends it to the buyer or stores it.
 */
export type PaymentChargeOutcome =
  | { readonly status: 'settled'; readonly result: PaymentResult }
  | { readonly status: 'rejected'; readonly result: PaymentResult }
  | { readonly status: 'not-submitted'; readonly reason: string; readonly cause?: unknown }
  | {
      readonly status: 'unconfirmed';
      readonly reason?: string;
      readonly externalReference?: string;
      readonly cause?: unknown;
    }
  | { readonly status: 'pending'; readonly externalReference: string };

/**
 * Opaque payment proof supplied by the buyer's client. For x402 over HTTP it is
 * the base64 `PAYMENT-SIGNATURE` header value; over MCP and A2A it is the same
 * string in the reserved `_payment` input field.
 */
export interface PaymentSubmission {
  readonly method: PaymentMethodName;
  readonly payload: string;
}

/** Outcome of verification or settlement */
export interface PaymentResult {
  readonly status: 'verified' | 'settled' | 'rejected';
  readonly provider: PaymentMethodName;
  /** Settlement reference, e.g. an on-chain transaction hash */
  readonly externalReference?: string;
  readonly payer?: string;
  readonly payee?: string;
  readonly amount: DecimalAmount;
  readonly currency: string;
  readonly network?: string;
  readonly asset?: string;
  /**
   * Stable, provider-computed identity of the payment authorization.
   *
   * The pipeline reserves this key before settlement and rejects a second
   * request presenting it with `PAYMENT_REPLAYED`. Providers must derive it
   * only from the authorization (payer, nonce, asset, network), so the same
   * authorization always maps to the same key. A `rejected` result may also
   * carry it so a store lookup can identify an unfinished attempt even when
   * verification rejects the proof because its transfer has landed.
   */
  readonly replayKey?: string;
  /** Machine-readable rejection reason when status is `rejected` */
  readonly rejectionReason?: string;
  readonly settledAt?: IsoTimestamp;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Input to {@link PaymentProvider.createRequirement} */
export interface PaymentContext {
  readonly requestId: string;
  readonly resource: CommerceResource;
  readonly amount: DecimalAmount;
  readonly currency: string;
  readonly requestedAt: IsoTimestamp;
  /**
   * Validated resource input used to build the backend request. The pipeline
   * sets this field on every createRequirement call. A rail may bind its
   * challenge to the input but must not send it to a third party.
   */
  readonly input?: unknown;
  /**
   * The request's protocol, set by the pipeline on each createRequirement call.
   * Experimental: may change in a minor release.
   */
  readonly protocol?: ProtocolName;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Input to {@link PaymentProvider.verify} */
export interface PaymentVerificationContext {
  readonly requestId: string;
  readonly resource: CommerceResource;
  readonly requirement: PaymentRequirement;
  readonly submission: PaymentSubmission;
}

/** Input to {@link PaymentProvider.charge} and the deprecated {@link PaymentProvider.settle} */
export interface PaymentSettlementContext extends PaymentVerificationContext {
  readonly verification: PaymentResult;
}

/** Input to {@link PaymentProvider.reconcile}. Experimental: may change in a minor release */
export interface PaymentReconciliationContext {
  readonly attempt: PaymentAttempt;
  /** Coordinates from `verify`; optional for compatibility with pre-2.5.0 attempts */
  readonly locator?: Readonly<Record<string, unknown>>;
  readonly now: IsoTimestamp;
}

/** Chain evidence for resolving an attempt. Experimental: may change in a minor release */
export interface PaymentReconciliationResult {
  /**
   * Report `settled` only with a final transfer record for this authorization.
   * Report `not-settled` only when a state read proves it unused after it can
   * no longer land; missing logs or receipts are insufficient. Otherwise,
   * report `unknown`.
   */
  readonly outcome: 'settled' | 'not-settled' | 'unknown';
  /** A machine-readable token, such as `not_final` */
  readonly reason: string;
  readonly externalReference?: string;
  /** Public chain facts only */
  readonly evidence?: Readonly<Record<string, unknown>>;
  /** For `unknown`, the earliest time a different answer is possible, if known */
  readonly retryAfter?: IsoTimestamp;
}

/**
 * Contract every payment rail implements. Implementations must be
 * non-custodial: they orchestrate an external payment protocol and never hold
 * buyer or merchant production signing keys.
 */
export interface PaymentProvider {
  readonly name: PaymentMethodName;
  readonly descriptor: AdapterDescriptor;

  /**
   * Declare this with `charge`. Pipeline construction rejects a partial
   * declaration. Providers with neither member use `settle`. The 3.0.0 plan
   * requires both members.
   */
  readonly lifecycle?: PaymentLifecycle;

  /**
   * Build the requirement and its challenge. The pipeline calls it for every
   * paid request, including one that already carries a proof to verify.
   */
  createRequirement(context: PaymentContext): Promise<PaymentRequirement>;

  /**
   * Extract a client retry key from a proof without I/O. Return `undefined`
   * if the proof has no key; throw `INPUT_INVALID` if the key is malformed.
   * Experimental: may change in a minor release.
   */
  retryKey?(context: {
    readonly resource: CommerceResource;
    readonly submission: PaymentSubmission;
  }): string | undefined;

  /**
   * Selects a proof's offer before verification, returning its destination,
   * network, asset and metadata while preserving `id` and the full `challenge`.
   * Verification, authorization, replay reservation and settlement use the result.
   * This hook must not verify, reserve or settle. If no unique offer matches,
   * return the original requirement for `verify` to reject.
   */
  selectRequirement?(context: PaymentVerificationContext): Promise<PaymentRequirement>;

  /**
   * Validate a submitted proof against the requirement. Must return `rejected`
   * or throw a `CommerceError` rather than an untyped error, and must never
   * move funds.
   */
  verify(context: PaymentVerificationContext): Promise<PaymentResult>;

  /**
   * Charge a verified payment after the pipeline reserves its replay key.
   * The pipeline calls this once per attempt that reaches charging, before
   * or after the backend according to the requirement's flow. Return an
   * outcome for expected failures. The pipeline treats a throw or an undeclared
   * uncertain outcome as `unconfirmed`. The 3.0.0 plan makes this method required.
   */
  charge?(context: PaymentSettlementContext): Promise<PaymentChargeOutcome>;

  /**
   * Called only after `verify` returns `verified` and the replay key is reserved.
   * Return a settlement verdict, including rejection. The pipeline records a
   * throw as `settlement-uncertain`, unless a `CommerceError` has
   * `details.settlementNotSubmitted: true`; that records `rejected` and releases
   * the authorization hold.
   *
   * @deprecated Declare `lifecycle` and implement `charge` to switch the
   * pipeline to the new contract. The 3.0.0 plan removes `settle` and
   * `details.settlementNotSubmitted`.
   */
  settle(context: PaymentSettlementContext): Promise<PaymentResult>;

  /**
   * Read chain evidence for an attempt with an unknown outcome. Implementations
   * must not write, broadcast or call a facilitator. Providers without this
   * hook require manual resolution. Experimental: may change in a minor release.
   */
  reconcile?(context: PaymentReconciliationContext): Promise<PaymentReconciliationResult>;

  health(): Promise<AdapterHealth>;
}
