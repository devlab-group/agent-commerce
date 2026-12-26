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

export interface ChallengeClaim {
  /** Opaque, fixed-length identifier for one single-use challenge (never a secret) */
  readonly key: string;
  /** ISO timestamp after which the provider rejects the challenge as expired */
  readonly expiresAt: IsoTimestamp;
  /** Machine-readable refusal reason when another authorization already claimed it */
  readonly reason: string;
}

export interface AdmittedChallengeClaim {
  readonly kind: 'admitted';
  /** Mark a newly claimed challenge completed so it expires cleanly at `expiresAt` */
  readonly commit: () => Promise<void>;
  /** Release a newly claimed challenge when payment reservation failed without replay */
  readonly release: () => Promise<void>;
}

export type ChallengeClaimOutcome = { readonly kind: 'conflict' } | AdmittedChallengeClaim;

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

const noop = async (): Promise<void> => {};

interface MemoryClaim {
  readonly fingerprint: string;
  readonly expiresAtMs: number;
}

/**
 * Atomically claim a single-use challenge for `replayKey`.
 *
 * Uses the receipt store's `idempotency_claims` table when available so claims
 * survive restarts and expire at `claim.expiresAt`. Falls back to an in-memory
 * map for minimal stores that omit `idempotency_claims`.
 *
 * A different `replayKey` (e.g. a second payer signing the same challenge)
 * returns `conflict`. The same `replayKey` returns `admitted` without owning
 * the claim so the downstream `reservePaymentAttempt` keeps its exact
 * same-payer replay handling.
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
      const { store } = options;
      if (hasMethodGroup(store, 'idempotency_claims')) {
        const scope: IdempotencyScope = {
          deployment: options.deployment ?? '',
          endpoint: `${CHALLENGE_CLAIM_ENDPOINT_PREFIX}${provider}`,
          key: claim.key,
        };
        const claimed = await store.claimIdempotencyKey(scope, replayKey, claim.expiresAt);
        if (claimed.kind === 'conflict') return { kind: 'conflict' };
        if (claimed.kind !== 'reserved') {
          // Same replayKey already claimed this challenge; leave its claim intact
          return { kind: 'admitted', commit: noop, release: noop };
        }
        return {
          kind: 'admitted',
          async commit() {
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
          },
          async release() {
            try {
              await store.updateIdempotencyKey(scope, { kind: 'released' });
            } catch (error) {
              options.logger.error(
                { err: describeError(error), provider },
                'Failed to release single-use challenge claim',
              );
            }
          },
        };
      }

      const nowMs = options.clock.now().getTime();
      pruneExpired(nowMs);
      const mapKey = `${provider}\0${claim.key}`;
      const existing = memory.get(mapKey);
      if (existing !== undefined) {
        if (existing.fingerprint !== replayKey) return { kind: 'conflict' };
        return { kind: 'admitted', commit: noop, release: noop };
      }
      memory.set(mapKey, { fingerprint: replayKey, expiresAtMs: Date.parse(claim.expiresAt) });
      return {
        kind: 'admitted',
        commit: noop,
        async release() {
          if (memory.get(mapKey)?.fingerprint === replayKey) memory.delete(mapKey);
        },
      };
    },
  };
}
