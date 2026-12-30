// The payment phase: challenge, offer selection, verification, and the authorization and replay reservations

import type { PaymentMethodName } from '../../domain/common';
import type { PaymentProvider, PaymentRequirement, PaymentResult } from '../../domain/payment';
import type { PaymentAttempt } from '../../domain/receipt';
import type {
  CanonicalRequest,
  DeliveredOutcome,
  PaymentRequiredOutcome,
} from '../../domain/request';
import type { CommerceResource, Pricing } from '../../domain/resource';
import {
  CommerceError,
  describeError,
  isCommerceError,
  toCommerceError,
  toLogInfo,
} from '../../errors';
import { type Flow, inputDigest, newTransaction } from '../journal';
import { paidOperationKey } from '../merchant-key';
import { REUSE_REJECTED_AUTHORIZATION_METADATA_KEY } from '../settlement-order';
import { type AuthorizeAndReserve, resolveAuthorizationProviders } from './authorization';
import { isFinishedAttempt, replayError, retryChallenge } from './challenge';
import {
  type ChallengeClaimOutcome,
  createChallengeClaimGate,
  readChallengeClaim,
} from './challenge-claim';
import type { PaymentScoreInput, PaymentScorer, PipelineContext, SettleArgs } from './context';
import { assertSettlementOrder, lifecycleOf } from './lifecycle';
import { purchaseOf, purchaseRefusal } from './purchase';
import { assertRetrySupport, type RetryGate } from './retry';

// Time to wait for each offer when building a challenge for several rails
const OFFER_DEADLINE_MS = 3_000;

/** A verified payment whose authorization and replay identity are reserved */
export interface AdmittedPayment {
  readonly kind: 'admitted';
  readonly settleArgs: SettleArgs;
}

export type AdmitPayment = (
  flow: Flow,
  request: CanonicalRequest,
  resource: CommerceResource,
  pricing: Extract<Pricing, { type: 'fixed' }>,
  validInput: unknown,
  pipelineStart: number,
) => Promise<PaymentRequiredOutcome | DeliveredOutcome | AdmittedPayment>;

/**
 * Create the admission step for paid requests. It returns a challenge, a stored
 * retry response, or a verified payment ready for delivery. It throws on
 * failure. A proof for an offered rail uses that provider alone.
 */
export function createPaymentAdmission(
  ctx: PipelineContext,
  authorizeAndReserve: AuthorizeAndReserve,
  retryGate: RetryGate,
): AdmitPayment {
  const { options, safeEmit, buildEvent } = ctx;
  const challengeGate = createChallengeClaimGate(ctx);

  return async function admitPayment(flow, request, resource, pricing, validInput, pipelineStart) {
    // Check retry dependencies before provider calls and before upfront settlement can charge
    const support = assertRetrySupport(
      resource,
      options.store,
      options.deployment,
      request.requestId,
    );
    const purchase = purchaseOf(
      resource,
      options.store,
      options.clock,
      validInput,
      request.requestId,
    );
    const offered = offeredProviders(options.paymentProviders, resource.paymentMethods);
    if (offered.length === 0) {
      throw new CommerceError(
        'PAYMENT_PROVIDER_UNAVAILABLE',
        `No enabled payment provider for resource "${resource.id}"`,
        {
          requestId: request.requestId,
          resourceId: resource.id,
          details: { paymentMethods: resource.paymentMethods },
        },
      );
    }

    // Resolve authorization before building the challenge, so the 402 lists required
    // methods and unsupported methods fail before payment starts
    const authProviders = resolveAuthorizationProviders(
      options.authorizationProviders ?? [],
      resource,
      request.requestId,
    );

    const ids = { requestId: request.requestId, resourceId: resource.id };
    const createRequirement = async (provider: PaymentProvider): Promise<PaymentRequirement> => {
      let requirement: PaymentRequirement;
      try {
        requirement = await provider.createRequirement({
          requestId: request.requestId,
          resource,
          amount: pricing.amount,
          currency: pricing.currency,
          requestedAt: options.clock.nowIso(),
          input: validInput,
          protocol: request.protocol,
          // Transport facts a rail may bind into its challenge, such as a body digest
          ...(request.metadata !== undefined ? { metadata: request.metadata } : {}),
        });
      } catch (error) {
        throw isCommerceError(error)
          ? error
          : new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'Payment provider is unavailable', {
              ...ids,
              cause: error,
            });
      }
      assertSettlementOrder(provider, requirement, ids);
      return requirement;
    };

    const { payment } = request;
    const provider =
      payment !== undefined ? offered.find(({ name }) => name === payment.method) : undefined;
    // Return the available offers when the buyer needs to select a rail
    if (payment === undefined || provider === undefined) {
      const offers = await buildOffers(offered, createRequirement, ids);
      const reason = payment !== undefined ? { reason: 'payment_method_not_offered' } : {};
      const several = offers.length > 1;
      const data = {
        ...(several ? { paymentProviders: offers.map((offer) => offer.provider) } : {}),
        ...reason,
      };
      await safeEmit(
        buildEvent(flow, {
          type: 'payment.required',
          resourceId: resource.id,
          adapter: request.protocol,
          paymentProvider: offers[0].provider,
          ...(Object.keys(data).length > 0 ? { data } : {}),
        }),
      );
      return {
        kind: 'payment-required',
        requestId: request.requestId,
        transactionId: flow.transactionId,
        resourceId: resource.id,
        requirement: offers[0],
        ...(several ? { offers } : {}),
        ...reason,
        ...(authProviders.length > 0
          ? { authorization: authProviders.map((p) => p.requirement) }
          : {}),
      };
    }

    const retry = await retryGate.open(
      flow,
      resource,
      provider,
      validInput,
      support,
      pipelineStart,
    );
    if (retry?.kind === 'delivered') return retry;

    let requirement = await createRequirement(provider);

    let verification: PaymentResult;
    try {
      // Later steps, including authorization and settlement order, use the
      // selected requirement with its full retry challenge
      if (provider.selectRequirement) {
        requirement = await provider.selectRequirement({
          requestId: request.requestId,
          resource,
          requirement,
          submission: payment,
        });
      }
      verification = await provider.verify({
        requestId: request.requestId,
        resource,
        requirement,
        submission: payment,
      });
    } catch (error) {
      // A typed CommerceError is rethrown as is, keeping its code and its
      // possibly retryable status. Only an untyped throw is mapped, with a
      // fixed client-facing message.
      const mapped = isCommerceError(error)
        ? error
        : new CommerceError('PAYMENT_INVALID', 'Payment verification failed', {
            requestId: request.requestId,
            resourceId: resource.id,
            cause: error,
            ...retryChallenge(requirement),
          });
      await safeEmit(
        buildEvent(flow, {
          type: 'payment.rejected',
          resourceId: resource.id,
          adapter: request.protocol,
          paymentProvider: provider.name,
          status: 'error',
          data: { reason: mapped.code },
        }),
      );
      throw mapped;
    }

    if (verification.status !== 'verified') {
      const refusal = await refusalFor(verification, requirement, request, resource);
      await safeEmit(
        buildEvent(flow, {
          type: 'payment.rejected',
          resourceId: resource.id,
          adapter: request.protocol,
          paymentProvider: provider.name,
          status: 'error',
          data:
            refusal.code !== 'PAYMENT_INVALID'
              ? { reason: refusal.code }
              : verification.rejectionReason
                ? { reason: verification.rejectionReason }
                : {},
        }),
      );
      throw refusal;
    }

    if (!verification.replayKey) {
      await safeEmit(
        buildEvent(flow, {
          type: 'payment.rejected',
          resourceId: resource.id,
          adapter: request.protocol,
          paymentProvider: provider.name,
          status: 'error',
          data: { reason: 'missing-replay-key' },
        }),
      );
      throw new CommerceError('PAYMENT_INVALID', 'Payment provider did not return a replay key', {
        requestId: request.requestId,
        resourceId: resource.id,
      });
    }
    const replayKey = verification.replayKey;
    // Check again because the selected offer may change the settlement order
    assertSettlementOrder(provider, requirement, ids);
    const lifecycle = lifecycleOf(provider);
    // Reuse one input digest for the retry claim, journal and merchant key
    const digest = retry?.fingerprint ?? inputDigest(validInput);

    // Claim the retry key before authorization holds or replay reservations, so a losing
    // request has no new reservation to release
    if (retry !== undefined) {
      const stored = await retryGate.claim(
        flow,
        resource,
        provider,
        retry,
        verification,
        pipelineStart,
      );
      if (stored !== undefined) return stored;
    }

    try {
      const hold = await authorizeAndReserve(
        flow,
        request,
        resource,
        authProviders,
        requirement,
        validInput,
      );

      const challengeClaim = readChallengeClaim(verification);
      if (challengeClaim !== undefined) {
        let claimed: ChallengeClaimOutcome;
        try {
          claimed = await challengeGate.reserve(provider.name, challengeClaim, replayKey);
        } catch (error) {
          const mapped = toCommerceError(
            error,
            'STORAGE_ERROR',
            'Payment challenge claim could not be recorded',
          );
          await hold?.finalize('release');
          await safeEmit(
            buildEvent(flow, {
              type: 'payment.rejected',
              resourceId: resource.id,
              adapter: request.protocol,
              paymentProvider: provider.name,
              status: 'error',
              data: { reason: mapped.code },
            }),
          );
          throw mapped;
        }
        if (claimed === 'conflict') {
          await hold?.finalize('release');
          // Check whether this payer's earlier payment could still settle
          const refusal = await refusalFor(
            { ...verification, rejectionReason: challengeClaim.reason },
            requirement,
            request,
            resource,
          );
          await safeEmit(
            buildEvent(flow, {
              type: 'payment.rejected',
              resourceId: resource.id,
              adapter: request.protocol,
              paymentProvider: provider.name,
              status: 'error',
              data: {
                reason: refusal.code === 'PAYMENT_INVALID' ? challengeClaim.reason : refusal.code,
              },
            }),
          );
          throw refusal;
        }
      }

      try {
        const attempt = await options.store.reservePaymentAttempt({
          requestId: request.requestId,
          resourceId: resource.id,
          provider: provider.name,
          replayKey,
          amount: verification.amount,
          currency: verification.currency,
          ...(verification.payer !== undefined ? { payer: verification.payer } : {}),
          ...(verification.payee !== undefined ? { payee: verification.payee } : {}),
          ...(lifecycle.retryAfterRejection ||
          requirement.metadata?.[REUSE_REJECTED_AUTHORIZATION_METADATA_KEY] === true
            ? { reclaimRejected: true }
            : {}),
          ...(purchase !== undefined ? { uniquePurchase: purchase } : {}),
          transaction: newTransaction(
            flow,
            resource,
            requirement,
            verification,
            digest,
            hold !== undefined ? { ...hold.record, reservationId: hold.reservationId } : undefined,
          ),
        });
        // Require a matching transaction ID and recordTransactionStep before enabling
        // journaling; legacy stores can then ignore the transaction data
        flow.journaled =
          attempt.transactionId === flow.transactionId &&
          options.store.recordTransactionStep !== undefined;
      } catch (error) {
        // Preserve CommerceError codes, including PAYMENT_REPLAYED; map untyped
        // storage failures to STORAGE_ERROR
        const mapped = toCommerceError(
          error,
          'STORAGE_ERROR',
          'Payment attempt could not be recorded',
        );
        const repeated = purchaseRefusal(mapped);
        await hold?.finalize('release');
        await safeEmit(
          buildEvent(flow, {
            type: 'payment.rejected',
            resourceId: resource.id,
            adapter: request.protocol,
            paymentProvider: provider.name,
            status: 'error',
            data: repeated?.data ?? { reason: mapped.code },
          }),
        );
        throw replayError(repeated?.error ?? mapped, requirement);
      }

      // Score after verification, authorization and replay reservation.
      // Skip scoring on atomic rails, where `verify` only checks the proof locally.
      const atomic = lifecycle.verification === 'atomic';
      const score = atomic
        ? undefined
        : await scorePayment(options.scorers?.[provider.name], {
            payment,
            requirement,
            verification,
            transactionId: flow.transactionId,
            requestId: request.requestId,
          });
      const data = atomic
        ? { verification: 'atomic' }
        : score !== undefined
          ? { score }
          : undefined;
      await safeEmit(
        buildEvent(flow, {
          type: 'payment.verified',
          resourceId: resource.id,
          adapter: request.protocol,
          paymentProvider: provider.name,
          status: 'ok',
          ...(data !== undefined ? { data } : {}),
        }),
      );

      const merchantKey =
        support !== undefined && resource.idempotency?.merchantKey === true
          ? paidOperationKey({
              deployment: support.deployment,
              resourceId: resource.id,
              replayKey,
              inputDigest: digest,
              ...(retry !== undefined ? { clientKey: retry.clientKey } : {}),
              ...(verification.payer !== undefined ? { payer: verification.payer } : {}),
            })
          : undefined;

      return {
        kind: 'admitted',
        settleArgs: {
          flow,
          request,
          resource,
          provider,
          requirement,
          payment,
          verification,
          replayKey,
          hold,
          ...(merchantKey !== undefined ? { merchantKey } : {}),
          ...(retry !== undefined ? { retry } : {}),
        },
      };
    } catch (error) {
      if (retry !== undefined) await retryGate.finishFailed(flow, retry);
      throw error;
    }
  };

  // Keep offers that succeed in time, in the resource's declared order. If
  // every offer fails or times out, throw the first rail's error.
  async function buildOffers(
    offered: readonly PaymentProvider[],
    createRequirement: (provider: PaymentProvider) => Promise<PaymentRequirement>,
    ids: { readonly requestId: string; readonly resourceId: string },
  ): Promise<readonly [PaymentRequirement, ...PaymentRequirement[]]> {
    const results = await Promise.allSettled(
      offered.map((provider) => {
        const offer = createRequirement(provider);
        return offered.length > 1 ? withinOfferDeadline(offer, ids) : offer;
      }),
    );
    const offers: PaymentRequirement[] = [];
    const errors: unknown[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') {
        offers.push(result.value);
        continue;
      }
      errors.push(result.reason);
      if (offered.length > 1) {
        options.logger.warn(
          { ...ids, provider: offered[index]?.name, err: toLogInfo(result.reason) },
          'Payment rail could not build its offer',
        );
      }
    }
    const [first, ...rest] = offers;
    if (first === undefined) throw errors[0];
    return [first, ...rest];
  }

  // Keep the reserved payment attempt moving when the scorer throws
  async function scorePayment(
    scorer: PaymentScorer | undefined,
    input: PaymentScoreInput,
  ): Promise<Readonly<Record<string, unknown>> | undefined> {
    if (scorer === undefined) return undefined;
    const started = options.clock.monotonicMs();
    let entry: Readonly<Record<string, unknown>> | undefined;
    try {
      entry = await scorer.score(input);
    } catch (error) {
      options.logger.error(
        {
          err: describeError(error),
          scorer: scorer.name,
          requestId: input.requestId,
          transactionId: input.transactionId,
        },
        'Payment scorer failed; the payment continues',
      );
      entry = { outcome: 'failed', reason: 'hook-error' };
    }
    if (entry === undefined) return undefined;
    return {
      ...entry,
      scorer: scorer.name,
      durationMs: Math.round(options.clock.monotonicMs() - started),
    };
  }

  // Verification and challenge claims can fail before we reserve the replay key.
  // If the store finds an unfinished attempt for that key, return 409 without a
  // challenge so the buyer won't be prompted to pay again. Stores without the
  // lookup keep the 402 response.
  async function refusalFor(
    verification: PaymentResult,
    requirement: PaymentRequirement,
    request: CanonicalRequest,
    resource: CommerceResource,
  ): Promise<CommerceError> {
    const ids = { requestId: request.requestId, resourceId: resource.id };
    if (verification.replayKey !== undefined) {
      let attempt: PaymentAttempt | undefined;
      try {
        attempt = await options.store.findPaymentAttemptByReplayKey?.(verification.replayKey);
      } catch (error) {
        return new CommerceError('STORAGE_ERROR', 'Payment attempt could not be read', {
          ...ids,
          cause: error,
        });
      }
      if (attempt !== undefined && !isFinishedAttempt(attempt.status)) {
        return replayError(
          new CommerceError('PAYMENT_REPLAYED', 'Payment authorization has already been used', {
            ...ids,
            details: { attemptStatus: attempt.status },
          }),
          requirement,
        );
      }
    }
    return new CommerceError(
      'PAYMENT_INVALID',
      verification.rejectionReason ?? 'Payment was rejected',
      {
        ...ids,
        ...retryChallenge(requirement, verification.rejectionReason),
      },
    );
  }
}

// Stop waiting at the deadline and let the provider call finish. For x402,
// this lets later requests use the cached `/supported` response.
function withinOfferDeadline<T>(
  offer: Promise<T>,
  ids: { readonly requestId: string; readonly resourceId: string },
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new CommerceError(
          'PAYMENT_PROVIDER_UNAVAILABLE',
          `Payment rail built no offer within ${OFFER_DEADLINE_MS / 1000} s`,
          ids,
        ),
      );
    }, OFFER_DEADLINE_MS);
  });
  return Promise.race([offer, late]).finally(() => clearTimeout(timer));
}

/** Match distinct resource methods to providers in declared order */
export function offeredProviders(
  providers: readonly PaymentProvider[],
  methods: readonly PaymentMethodName[],
): readonly PaymentProvider[] {
  return [...new Set(methods)].flatMap(
    (method) => providers.find((provider) => provider.name === method) ?? [],
  );
}
