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
import { CommerceError, describeError, isCommerceError, toCommerceError } from '../../errors';
import { type Flow, inputDigest, newTransaction } from '../journal';
import { paidOperationKey } from '../merchant-key';
import { REUSE_REJECTED_AUTHORIZATION_METADATA_KEY } from '../settlement-order';
import { type AuthorizeAndReserve, resolveAuthorizationProviders } from './authorization';
import { isFinishedAttempt, replayError, retryChallenge } from './challenge';
import type { PaymentScoreInput, PaymentScorer, PipelineContext, SettleArgs } from './context';
import { assertSettlementOrder, lifecycleOf } from './lifecycle';
import { assertRetrySupport, type RetryGate } from './retry';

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
 * Build payment admission. Return a challenge, a stored retry response or
 * verified claims for delivery; failures throw.
 */
export function createPaymentAdmission(
  ctx: PipelineContext,
  authorizeAndReserve: AuthorizeAndReserve,
  retryGate: RetryGate,
): AdmitPayment {
  const { options, safeEmit, buildEvent } = ctx;

  return async function admitPayment(flow, request, resource, pricing, validInput, pipelineStart) {
    // Check retry dependencies before provider calls and before upfront settlement can charge
    const support = assertRetrySupport(
      resource,
      options.store,
      options.deployment,
      request.requestId,
    );
    const provider = pickProvider(options.paymentProviders, resource.paymentMethods);
    if (!provider) {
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

    const retry = await retryGate.open(
      flow,
      resource,
      provider,
      validInput,
      support,
      pipelineStart,
    );
    if (retry?.kind === 'delivered') return retry;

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
            requestId: request.requestId,
            resourceId: resource.id,
            cause: error,
          });
    }
    const ids = { requestId: request.requestId, resourceId: resource.id };
    assertSettlementOrder(provider, requirement, ids);

    if (!request.payment) {
      await safeEmit(
        buildEvent(flow, {
          type: 'payment.required',
          resourceId: resource.id,
          adapter: request.protocol,
          paymentProvider: provider.name,
        }),
      );
      return {
        kind: 'payment-required',
        requestId: request.requestId,
        transactionId: flow.transactionId,
        resourceId: resource.id,
        requirement,
        ...(authProviders.length > 0
          ? { authorization: authProviders.map((p) => p.requirement) }
          : {}),
      };
    }

    const payment = request.payment;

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
        throw replayError(mapped, requirement);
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

  // A spent authorization can fail verification before reaching the replay
  // reservation. If its key belongs to an unfinished attempt, return 409
  // without a challenge to avoid prompting another payment. A store without
  // the lookup keeps the 402 response.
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

function pickProvider(
  providers: readonly PaymentProvider[],
  methods: readonly PaymentMethodName[],
): PaymentProvider | undefined {
  for (const method of methods) {
    const found = providers.find((provider) => provider.name === method);
    if (found) return found;
  }
  return undefined;
}
