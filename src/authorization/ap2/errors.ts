/**
 * Every failure the AP2 verifier can report.
 *
 * `CommerceError.message` reaches the client, and a mandate carries the
 * buyer's purchase and often personal data, so messages are fixed phrases from
 * the list below. The machine-readable code goes in `details.reason` and the
 * original exception on `cause`, which is never serialized.
 *
 * Three codes: AUTHORIZATION_INVALID when the buyer's mandate is bad,
 * AUTHORIZATION_REPLAYED when it is good but spent, and
 * AUTHORIZATION_PROVIDER_UNAVAILABLE when our verifier never reached a
 * verdict. Blaming the buyer for our outage refuses a good mandate.
 */
import { CommerceError } from '../../core';

/**
 * Coarse on purpose: a client learns roughly where its mandate was refused,
 * not which check failed. Finer detail is an oracle for probing trust policy,
 * so a mandate signed with a disallowed algorithm reports `invalid_signature`
 * and one declaring a digest other than sha-256 `malformed_presentation`.
 */
export const AP2_REJECTION_REASONS = [
  'malformed_presentation',
  'untrusted_issuer',
  'unknown_key',
  'invalid_signature',
  'invalid_claims',
  'expired',
  'wrong_audience',
  'unsupported_mandate_type',
  'checkout_binding_failed',
  'purchase_mismatch',
] as const;

export type Ap2RejectionReason = (typeof AP2_REJECTION_REASONS)[number];

const MESSAGES: Readonly<Record<Ap2RejectionReason, string>> = {
  malformed_presentation: 'The authorization is not a well-formed SD-JWT presentation.',
  untrusted_issuer: 'The mandate was issued by a party this merchant does not trust.',
  unknown_key: 'The mandate names a signing key this merchant does not trust.',
  invalid_signature: 'The mandate signature did not verify.',
  invalid_claims: 'The mandate is missing required claims or they are malformed.',
  expired: 'The mandate is expired or not yet valid.',
  wrong_audience: 'The mandate is addressed to a different audience.',
  unsupported_mandate_type: 'The mandate is not a closed Direct Checkout Mandate.',
  checkout_binding_failed: 'The merchant checkout document bound to the mandate did not verify.',
  purchase_mismatch: 'The mandate does not authorize this purchase.',
};

export function isAp2RejectionReason(value: unknown): value is Ap2RejectionReason {
  return (AP2_REJECTION_REASONS as readonly unknown[]).includes(value);
}

export interface Ap2ErrorContext {
  readonly requestId?: string;
  readonly resourceId?: string;
  readonly cause?: unknown;
  /**
   * True for failures in signed content. Trust, key and audience failures
   * remain eligible for verification under a later config.
   */
  readonly fromSignedContent?: boolean;
}

/**
 * AP2 refusal codes for Checkout Receipts on resources that require a
 * mandate. See `agent_authorization.md` for the full list.
 */
export type Ap2ReceiptError = 'invalid_credential' | 'unresolved_constraint' | 'invalid_mandate';

/**
 * A refusal eligible for a signed `Error` receipt. Only failures in signed
 * content qualify for storage. A config-dependent refusal can pass after
 * the operator changes the trust lists, verification keys or audience.
 */
export interface Ap2Refusal {
  readonly error: Ap2ReceiptError;
  readonly stored: boolean;
}

// Keep receipt classification internal, out of client error details
const REFUSALS = new WeakMap<CommerceError, Ap2Refusal>();

export function refusalOf(error: CommerceError): Ap2Refusal | undefined {
  return REFUSALS.get(error);
}

/**
 * Reject the mandate with a stable client reason. Pass a receipt code for
 * a final refusal. Use `none` if a later request with the same signed JWT
 * could pass.
 */
export function ap2Rejected(
  reason: Ap2RejectionReason,
  context: Ap2ErrorContext,
  receipt: Ap2ReceiptError | 'none',
): CommerceError {
  const error = new CommerceError('AUTHORIZATION_INVALID', MESSAGES[reason], {
    details: { method: 'ap2', reason },
    ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
    ...(context.resourceId !== undefined ? { resourceId: context.resourceId } : {}),
    ...(context.cause !== undefined ? { cause: context.cause } : {}),
  });
  if (receipt !== 'none') {
    REFUSALS.set(error, { error: receipt, stored: context.fromSignedContent === true });
  }
  return error;
}

/** Copy the error and merge `extra` into its details */
export function withDetails(
  error: CommerceError,
  extra: Readonly<Record<string, unknown>>,
): CommerceError {
  return new CommerceError(error.code, error.message, {
    details: { ...error.details, ...extra },
    httpStatus: error.httpStatus,
    retryable: error.retryable,
    ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
    ...(error.resourceId !== undefined ? { resourceId: error.resourceId } : {}),
    ...(error.cause !== undefined ? { cause: error.cause } : {}),
  });
}

/**
 * The mandate verified but has already been presented. A separate code from
 * a bad mandate: nothing is wrong with this mandate except that it is spent.
 */
export function ap2Replayed(state: string, context: Ap2ErrorContext = {}): CommerceError {
  return new CommerceError(
    'AUTHORIZATION_REPLAYED',
    'This mandate has already been presented and cannot authorize another purchase.',
    {
      details: { method: 'ap2', reason: 'replayed', state },
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
      ...(context.resourceId !== undefined ? { resourceId: context.resourceId } : {}),
    },
  );
}

/**
 * The check never ran (a configured key that will not import, say). Retryable,
 * and never recorded against the payer: the mandate may be perfectly good.
 */
export function ap2Unavailable(detail: string, context: Ap2ErrorContext = {}): CommerceError {
  return new CommerceError(
    'AUTHORIZATION_PROVIDER_UNAVAILABLE',
    'Authorization could not be verified right now. This is a merchant-side fault, not a problem with the presented mandate.',
    {
      details: { method: 'ap2', reason: 'verifier_unavailable', detail },
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
      ...(context.resourceId !== undefined ? { resourceId: context.resourceId } : {}),
      ...(context.cause !== undefined ? { cause: context.cause } : {}),
    },
  );
}
