// Settles a verified, reserved payment, or records that the backend failed before it could
import type { PaymentRequirement, PaymentResult } from '../../domain/payment';
import { CommerceError } from '../../errors';
import { failuresOf } from '../journal';
import { retryChallenge } from './challenge';
import type { PipelineContext, SettleArgs } from './context';
import { chargeWith } from './lifecycle';

export interface Settlement {
  /** Settles and finalizes the authorization; a refusal or unknown outcome throws */
  readonly settle: (args: SettleArgs) => Promise<PaymentResult>;
  /** Records a backend failure before settlement and releases the authorization */
  readonly abandonSettlement: (args: SettleArgs, backendErrorCode: string) => Promise<void>;
}

export function createSettlement(ctx: PipelineContext): Settlement {
  const { options, safeEmit, safePersist, recordStep, finalizeHold, buildEvent } = ctx;

  // Charge a verified, reserved payment and update its authorization hold.
  // Only a settled verdict lets the pipeline continue to delivery.
  async function settle(args: SettleArgs): Promise<PaymentResult> {
    const {
      flow,
      request,
      resource,
      provider,
      requirement,
      payment,
      verification,
      replayKey,
      hold,
    } = args;
    await recordStep(flow, { kind: 'settling' });
    flow.chargeRisk = true;
    const charged = await chargeWith(provider, {
      requestId: request.requestId,
      resource,
      requirement,
      submission: payment,
      verification,
    });
    const ids = { requestId: request.requestId, resourceId: resource.id };
    const rejected = (data: Record<string, unknown>) =>
      safeEmit(
        buildEvent(flow, {
          type: 'payment.rejected',
          resourceId: resource.id,
          adapter: request.protocol,
          paymentProvider: provider.name,
          status: 'error',
          data: { ...data, ...failuresOf(flow) },
        }),
      );

    if (charged.status === 'not-submitted') {
      // Release the hold because the provider confirmed it submitted nothing
      flow.chargeRisk = false;
      await finalizeHold(flow, hold, 'release');
      await safePersist(
        flow,
        () =>
          options.store.updatePaymentAttempt({
            replayKey,
            status: 'rejected',
            rejectionReason: charged.reason,
          }),
        'updatePaymentAttempt(not-submitted)',
        'payment-attempt',
      );
      await rejected({ reason: 'settlement-not-submitted', providerReason: charged.reason });
      throw new CommerceError(
        'PAYMENT_PROVIDER_UNAVAILABLE',
        'The payment provider could not settle the payment; nothing was charged',
        { ...ids, ...(charged.cause !== undefined ? { cause: charged.cause } : {}) },
      );
    }

    if (charged.status === 'unconfirmed' || charged.status === 'pending') {
      // Funds may have moved, so keep the hold uncertain and withhold the backend response
      const pending = charged.status === 'pending';
      const reference = charged.externalReference;
      const reason = charged.status === 'unconfirmed' ? charged.reason : undefined;
      await finalizeHold(flow, hold, 'markUncertain');
      await safePersist(
        flow,
        () =>
          options.store.updatePaymentAttempt({
            replayKey,
            status: 'settlement-uncertain',
            ...(reference !== undefined ? { externalReference: reference } : {}),
            ...(reason !== undefined ? { rejectionReason: reason } : {}),
          }),
        'updatePaymentAttempt(settlement-uncertain)',
        'payment-attempt',
      );
      await rejected({
        reason: pending ? 'settlement-pending' : 'settlement-uncertain',
        ...(reference !== undefined ? { transactionHash: reference } : {}),
      });
      // Keep the replay key reserved to block another charge. Expose the
      // reference if present and keep the provider error in `cause`.
      const cause = charged.status === 'unconfirmed' ? charged.cause : undefined;
      throw new CommerceError(
        'PAYMENT_SETTLEMENT_FAILED',
        pending ? 'Settlement is pending confirmation' : 'Settlement could not be confirmed',
        {
          ...ids,
          ...(cause !== undefined ? { cause } : {}),
          details: {
            settlementUncertain: true,
            ...(pending ? { settlementPending: true } : {}),
            ...(reference !== undefined ? { transactionHash: reference } : {}),
            ...settlementParties(requirement, verification),
          },
        },
      );
    }

    const settlement = charged.result;
    if (charged.status === 'rejected') {
      flow.chargeRisk = false;
      await finalizeHold(flow, hold, 'release');
      await safePersist(
        flow,
        () =>
          options.store.updatePaymentAttempt({
            replayKey,
            status: 'rejected',
            ...(settlement.rejectionReason !== undefined
              ? { rejectionReason: settlement.rejectionReason }
              : {}),
            ...(settlement.externalReference !== undefined
              ? { externalReference: settlement.externalReference }
              : {}),
          }),
        'updatePaymentAttempt(rejected)',
        'payment-attempt',
      );
      await rejected(settlement.rejectionReason ? { reason: settlement.rejectionReason } : {});
      // A returned rejection confirms no settlement. Both rails return 402.
      const rejectionDetails = retryChallenge(requirement, settlement.rejectionReason).details;
      throw new CommerceError(
        'PAYMENT_SETTLEMENT_FAILED',
        settlement.rejectionReason ?? 'Settlement was rejected',
        {
          ...ids,
          httpStatus: 402,
          details: {
            ...rejectionDetails,
            ...settlementParties(requirement, settlement, verification),
          },
        },
      );
    }

    await finalizeHold(flow, hold, 'consume');
    await safePersist(
      flow,
      () =>
        options.store.updatePaymentAttempt({
          replayKey,
          status: 'settled',
          ...(settlement.externalReference !== undefined
            ? { externalReference: settlement.externalReference }
            : {}),
        }),
      'updatePaymentAttempt(settled)',
      'payment-attempt',
    );
    await safeEmit(
      buildEvent(flow, {
        type: 'payment.settled',
        resourceId: resource.id,
        adapter: request.protocol,
        paymentProvider: provider.name,
        status: 'ok',
      }),
    );

    return settlement;
  }

  // Treat a backend failure before charging as a rejected attempt and release
  // its hold. The rail's rejected-attempt retry policy still applies.
  async function abandonSettlement(args: SettleArgs, backendErrorCode: string): Promise<void> {
    const { flow, request, resource, provider, replayKey, hold } = args;
    await finalizeHold(flow, hold, 'release');
    await safePersist(
      flow,
      () =>
        options.store.updatePaymentAttempt({
          replayKey,
          status: 'rejected',
          rejectionReason: 'backend_failed',
        }),
      'updatePaymentAttempt(backend-failed)',
      'payment-attempt',
    );
    await safeEmit(
      buildEvent(flow, {
        type: 'payment.rejected',
        resourceId: resource.id,
        adapter: request.protocol,
        paymentProvider: provider.name,
        status: 'error',
        data: { reason: 'backend-failed', backendErrorCode, ...failuresOf(flow) },
      }),
    );
  }

  return { settle, abandonSettlement };
}

// Prefer the network and payer reported by settlement or verification, then
// fall back to the requirement's network
function settlementParties(
  requirement: PaymentRequirement,
  ...results: readonly PaymentResult[]
): { network?: string; payer?: string } {
  const network = results.find((r) => r.network !== undefined)?.network ?? requirement.network;
  const payer = results.find((r) => r.payer !== undefined)?.payer;
  return {
    ...(network !== undefined ? { network } : {}),
    ...(payer !== undefined ? { payer } : {}),
  };
}
