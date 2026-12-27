// Single-use challenge claims: prevents a second payer from settling one challenge
import type { IsoTimestamp, PaymentMethodName } from '../../domain/common';
import type { PaymentResult } from '../../domain/payment';
import type { IdempotencyScope } from '../../domain/store-records';
import { describeError } from '../../errors';
import { isRecord } from '../../is-record';
import { hasMethodGroup } from '../../store-method-groups';
import type { PipelineContext } from './context';

/**
 * Internal `PaymentResult.metadata` key carrying a provider's single-use
 * challenge claim. Distinct from `PaymentResult.replayKey` (which stays
 * authorization-bound for same-payer and cross-rail replay detection).
 */
export const CHALLENGE_CLAIM_METADATA_KEY = 'challengeClaim';

/**
 * Endpoint prefix in `idempotency_keys` for single-use challenge claims.
 * Distinct from `payment:` (client retry keys) and `/` (ACP endpoints).
 */
export const CHALLENGE_CLAIM_ENDPOINT_PREFIX = 'challenge:';

/**
 * Keep claimed challenges past their stated expiry so a second payer who passed
 * `verify()` just before expiry with a later `validBefore` cannot settle after
 * the first payer's claim expires during the facilitator call.
 */
export const CHALLENGE_CLAIM_GRACE_MS = 10 * 60 * 1000;

export interface ChallengeClaim {
  /** Opaque, fixed-length identifier for one single-use challenge (never a secret) */
  readonly key: string;
  /** ISO timestamp after which the provider rejects the challenge as expired */
  readonly expiresAt: IsoTimestamp;
  /** Machine-readable refusal reason when another authorization already claimed it */
  readonly reason: string;
}

export type ChallengeClaimOutcome = 'admitted' | 'conflict';

export interface ChallengeClaimGate {
  readonly reserve: (
    provider: PaymentMethodName,
    claim: ChallengeClaim,
    replayKey: string,
  ) => Promise<ChallengeClaimOutcome>;
}

export function readChallengeClaim(result: PaymentResult): ChallengeClaim | undefined {
  const raw = result.metadata?.[CHALLENGE_CLAIM_METADATA_KEY];
  if (!isRecord(raw)) return undefined;
  const { key, expiresAt, reason } = raw;
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    typeof expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(expiresAt)) ||
    typeof reason !== 'string' ||
    reason.length === 0
  ) {
    return undefined;
  }
  return { key, expiresAt, reason };
}

interface MemoryClaim {
  readonly fingerprint: string;
  readonly expiresAtMs: number;
}

/**
 * Atomically claim a single-use challenge for `replayKey`.
 *
 * Uses the receipt store's `idempotency_claims` table when available so claims
 * survive restarts and expire cleanly `CHALLENGE_CLAIM_GRACE_MS` past
 * `claim.expiresAt`. Newly reserved claims are marked `completed` immediately
 * and never released: the same `replayKey` is always admitted (so the original
 * payer can still retry after a transient storage error), while no crash or
 * parallel storage error can leave a non-expiring `in_flight` row or clear a
 * claim another request relies on. Falls back to an in-memory map for minimal
 * stores that omit `idempotency_claims`.
 */
export function createChallengeClaimGate(ctx: PipelineContext): ChallengeClaimGate {
  const { options } = ctx;
  const memory = new Map<string, MemoryClaim>();

  function pruneExpired(nowMs: number): void {
    for (const [key, entry] of memory) {
      if (entry.expiresAtMs <= nowMs) memory.delete(key);
    }
  }

  return {
    async reserve(provider, claim, replayKey): Promise<ChallengeClaimOutcome> {
      const expiresAtMs = Date.parse(claim.expiresAt) + CHALLENGE_CLAIM_GRACE_MS;
      const { store } = options;
      if (hasMethodGroup(store, 'idempotency_claims')) {
        const scope: IdempotencyScope = {
          deployment: options.deployment ?? '',
          endpoint: `${CHALLENGE_CLAIM_ENDPOINT_PREFIX}${provider}`,
          key: claim.key,
        };
        const claimed = await store.claimIdempotencyKey(
          scope,
          replayKey,
          new Date(expiresAtMs).toISOString(),
        );
        if (claimed.kind === 'conflict') return 'conflict';
        if (claimed.kind === 'reserved') {
          try {
            await store.updateIdempotencyKey(scope, {
              kind: 'completed',
              status: 200,
              body: null,
            });
          } catch (error) {
            options.logger.error(
              { err: describeError(error), provider },
              'Failed to finalize single-use challenge claim',
            );
          }
        }
        return 'admitted';
      }

      const nowMs = options.clock.now().getTime();
      pruneExpired(nowMs);
      const mapKey = `${provider}\0${claim.key}`;
      const existing = memory.get(mapKey);
      if (existing !== undefined) {
        return existing.fingerprint === replayKey ? 'admitted' : 'conflict';
      }
      memory.set(mapKey, { fingerprint: replayKey, expiresAtMs });
      return 'admitted';
    },
  };
}
