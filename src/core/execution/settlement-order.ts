import type { PaymentRequirement } from '../domain/payment';

/**
 * When `paymentFlow` is absent, `true` defers settlement until the backend succeeds.
 *
 * @deprecated Use `PaymentRequirement.paymentFlow`. Removal is planned for 3.0.0.
 */
export const SETTLE_AFTER_BACKEND_METADATA_KEY = 'settleAfterBackend';

/**
 * Set to `true` to let the pipeline reclaim a rejected attempt. The rail still
 * enforces its nonce rules. Without this key or `lifecycle.retryAfterRejection`,
 * the pipeline treats reuse of the replay key as a replay.
 *
 * @deprecated Use `PaymentLifecycle.retryAfterRejection`. Removal is planned for 3.0.0.
 */
export const REUSE_REJECTED_AUTHORIZATION_METADATA_KEY = 'reuseRejectedAuthorization';

/** Read the settlement order from `paymentFlow`, falling back to the legacy metadata key */
export function settlesAfterBackend(requirement: PaymentRequirement): boolean {
  return requirement.paymentFlow !== undefined
    ? requirement.paymentFlow === 'authorization'
    : requirement.metadata?.[SETTLE_AFTER_BACKEND_METADATA_KEY] === true;
}
