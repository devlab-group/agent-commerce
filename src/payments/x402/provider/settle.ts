import type { PaymentRequired, PaymentRequirements, SettleResponse } from '@x402/core/types';
import type {
  PaymentChargeOutcome,
  PaymentLifecycle,
  PaymentResult,
  PaymentSettlementContext,
} from '../../../core';
import { CommerceError, isCommerceError } from '../../../core';
import { redactedErrorText } from '../../../core/errors';
import { isTransactionReference } from '../addresses';
import { decodePaymentSubmission, forFacilitator } from '../payload';
import type { BazaarForwarding } from './bazaar-forwarding';
import { HEALTH_TIMEOUT_MS } from './constants';
import {
  isNearVerdict,
  isOnChainRevertError,
  isProviderUnavailableError,
  isTransactionFailedReason,
  NO_VERDICT_REASONS,
  ON_CHAIN_FAILURE_REASONS,
  SETTLEMENT_PENDING_REASON,
  sanitizeReason,
  UNKNOWN_OUTCOME_REASONS,
} from './reasons';
import { offerIndexOf } from './requirement';
import { readTransfer } from './transfer';
import type { ProviderContext } from './types';

type Charge = (context: PaymentSettlementContext) => Promise<PaymentChargeOutcome>;

/**
 * x402 verifies without moving funds, then charges in a separate facilitator
 * call. It reports `not-submitted` only for recognized NEAR pre-submission
 * failures and for a Nano node that could not be read (a Nano buyer already
 * sent the block, so nothing is submitted). Each chain still enforces its
 * replay rules on reclaimed attempts.
 */
export const X402_LIFECYCLE: PaymentLifecycle = Object.freeze({
  verification: 'separate',
  settlement: 'synchronous',
  committed: 'on-charge',
  final: 'on-settled',
  uncertainOutcomes: Object.freeze(['not-submitted', 'unconfirmed'] as const),
  retryAfterRejection: true,
});

const NOT_SUBMITTED_MESSAGE =
  'x402 provider: the facilitator could not check the payment before submitting it';
const UNCLASSIFIED_MESSAGE =
  'x402 provider: settlement failed with an unclassified error; outcome unknown';

// Build the error that legacy `settle` throws, with any facilitator exception
// nested in its cause chain for logging
function unconfirmed(
  message: string,
  transactionHash?: string,
  cause?: unknown,
): PaymentChargeOutcome {
  return {
    status: 'unconfirmed',
    reason: message,
    ...(transactionHash ? { externalReference: transactionHash } : {}),
    cause: new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', message, {
      ...(transactionHash ? { details: { transactionHash } } : {}),
      ...(cause !== undefined ? { cause } : {}),
    }),
  };
}

/**
 * Submit a verified proof and classify the facilitator's response. A call
 * with invalid input can throw before reaching the facilitator. The pipeline
 * treats throws as `unconfirmed`.
 */
export function createCharge(ctx: ProviderContext, bazaar: BazaarForwarding): Charge {
  const { offersFor, clock, logger, nano } = ctx;

  async function charge(context: PaymentSettlementContext): Promise<PaymentChargeOutcome> {
    const { requirement, submission, verification } = context;

    if (verification.status !== 'verified') {
      throw new CommerceError(
        'PAYMENT_INVALID',
        'x402 provider: settle() called without a successful verify()',
      );
    }

    const index = offerIndexOf(requirement);
    const offer = index === undefined ? undefined : offersFor(requirement.resourceId)[index];
    const requirements =
      index === undefined
        ? undefined
        : (requirement.challenge.accepts[index] as PaymentRequirements | undefined);
    if (!offer || !requirements) {
      throw new CommerceError(
        'PAYMENT_INVALID',
        'x402 provider: settle() found no payment requirements to settle against',
      );
    }

    const payload = decodePaymentSubmission(submission.payload);
    const transfer = payload && offer.family === 'evm' ? readTransfer(payload, offer) : undefined;
    if (!payload || typeof transfer === 'string') {
      throw new CommerceError(
        'PAYMENT_INVALID',
        'x402 provider: settle() received an undecodable payment payload',
      );
    }
    const reference = (value: string) => isTransactionReference(offer.profile, value);

    const rejectedSettlement = (rejectionReason: string): PaymentResult => ({
      status: 'rejected',
      provider: 'x402',
      amount: verification.amount,
      currency: verification.currency,
      ...(verification.network !== undefined ? { network: verification.network } : {}),
      ...(verification.asset !== undefined ? { asset: verification.asset } : {}),
      ...(verification.replayKey !== undefined ? { replayKey: verification.replayKey } : {}),
      rejectionReason,
    });

    // Nano: the buyer already sent the payment. Settling reads the block again
    // under the replay reservation the pipeline now holds; nothing is sent.
    if (offer.family === 'nano') {
      const nanoModule = await nano();
      const inspected = nanoModule.inspectNanoPayload(payload.payload, offer.network);
      if (typeof inspected === 'string') {
        return { status: 'rejected', result: rejectedSettlement(inspected) };
      }
      let sent: Awaited<ReturnType<typeof nanoModule.checkNanoSend>>;
      try {
        sent = await nanoModule.checkNanoSend(
          nanoModule.createNanoRpc(offer.rpcUrl, HEALTH_TIMEOUT_MS),
          {
            blockHash: inspected.blockHash,
            payTo: offer.payTo,
            amount: BigInt(requirements.amount),
          },
        );
      } catch (err) {
        // Nothing was submitted, so the attempt is released for a retry
        return {
          status: 'not-submitted',
          reason: 'nano_rpc_unavailable',
          cause: new CommerceError(
            'PAYMENT_PROVIDER_UNAVAILABLE',
            'x402 provider: the Nano node could not be read during settle()',
            {
              cause: err,
              details: { settlementNotSubmitted: true, reason: 'nano_rpc_unavailable' },
            },
          ),
        };
      }
      if (typeof sent === 'string') return { status: 'rejected', result: rejectedSettlement(sent) };
      const settledNano: PaymentResult = {
        status: 'settled',
        provider: 'x402',
        externalReference: inspected.blockHash,
        payer: sent.payer,
        payee: offer.payTo,
        amount: verification.amount,
        currency: verification.currency,
        network: offer.network,
        ...(verification.asset !== undefined ? { asset: verification.asset } : {}),
        replayKey: inspected.replayKey,
        settledAt: clock.nowIso(),
        metadata: {
          // What the block sent: exactly the offer, checked above
          amountBaseUnits: sent.amount.toString(),
          ...(verification.currency !== requirement.currency
            ? { quote: { amount: requirement.amount, currency: requirement.currency } }
            : {}),
        },
      };
      return { status: 'settled', result: settledNano };
    }

    const issued = await bazaar.issuedFor(
      requirement.challenge.envelope as PaymentRequired | undefined,
    );
    const scope = offer.binding.open();
    let sdkResult: SettleResponse;
    try {
      sdkResult = await scope.settle(forFacilitator(payload, issued), requirements);
    } catch (err) {
      if (isProviderUnavailableError(err) || scope.transportFailed()) {
        return unconfirmed(
          `x402 provider: ${offer.binding.kind} facilitator unreachable during settle()`,
          undefined,
          err,
        );
      }
      // The local SDK reports broadcast failures as results, so a thrown
      // revert here indicates a failed check before submission. Treat other
      // exceptions as `unconfirmed`.
      if (!isOnChainRevertError(err)) {
        logger.warn(
          { err: redactedErrorText(err) },
          'x402 settle(): settlement failed with an unclassified error; outcome unknown',
        );
        return unconfirmed(UNCLASSIFIED_MESSAGE, undefined, err);
      }
      logger.warn(
        { err: redactedErrorText(err), rejectionReason: 'transaction_reverted' },
        'x402 settle(): settlement transaction reverted on chain',
      );
      return { status: 'rejected', result: rejectedSettlement('transaction_reverted') };
    }

    bazaar.report(requirement.resourceId, sdkResult.extensionResponses);

    // verify() established the payer. The Solana scheme's settlement example
    // names the fee payer there, while x402 v2 defines the payer's wallet.
    const payer = verification.payer ?? sdkResult.payer;

    if (!sdkResult.success) {
      // A broadcast failure without a valid reference may follow a transfer.
      // viem can report an RPC error while sending as a revert.
      if (isTransactionFailedReason(sdkResult.errorReason) && !reference(sdkResult.transaction)) {
        // The appended message can carry an RPC URL
        logger.warn(
          { reportedReason: redactedErrorText(sdkResult.errorReason) },
          'x402 settle(): the broadcast failed without a transaction hash; outcome unknown',
        );
        return unconfirmed(UNCLASSIFIED_MESSAGE);
      }
      // These NEAR SDK checks fail before submission, so the pipeline can
      // release the hold and let a retry reclaim the same replay key
      if (
        offer.family === 'near' &&
        NO_VERDICT_REASONS.has(sdkResult.errorReason ?? '') &&
        !sdkResult.transaction
      ) {
        const reason = sanitizeReason(sdkResult.errorReason, 'facilitator_unavailable');
        return {
          status: 'not-submitted',
          reason,
          cause: new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', NOT_SUBMITTED_MESSAGE, {
            details: { settlementNotSubmitted: true, reason },
          }),
        };
      }
      // The SDK can return a generic failure with a `settlement_pending` message
      // after broadcast. Keep any reference so reconciliation has it.
      if (
        sdkResult.errorReason === SETTLEMENT_PENDING_REASON ||
        sdkResult.errorMessage?.startsWith(SETTLEMENT_PENDING_REASON) === true ||
        UNKNOWN_OUTCOME_REASONS.has(sdkResult.errorReason ?? '') ||
        NO_VERDICT_REASONS.has(sdkResult.errorReason ?? '') ||
        scope.transportFailed()
      ) {
        logger.warn(
          { reportedReason: redactedErrorText(sdkResult.errorReason ?? '') },
          'x402 settle(): settlement was broadcast but could not be confirmed; outcome unknown',
        );
        return unconfirmed(
          'x402 provider: settlement was broadcast but could not be confirmed',
          sdkResult.transaction,
        );
      }
      // For a failure with a reference, require a chain-specific failure reason
      // before treating the payment as rejected
      if (
        sdkResult.transaction &&
        sdkResult.errorReason !== ON_CHAIN_FAILURE_REASONS[offer.family]
      ) {
        logger.warn(
          { reportedReason: redactedErrorText(sdkResult.errorReason ?? '') },
          'x402 settle(): the facilitator reported a failure with a transaction; outcome unknown',
        );
        return unconfirmed(
          'x402 provider: the facilitator reported a failed settlement with a transaction; outcome unknown',
          sdkResult.transaction,
        );
      }
      // A `settlement_failed` that reaches here carries its hash
      if (offer.family === 'near' && !isNearVerdict(sdkResult.errorReason)) {
        logger.warn(
          { reportedReason: redactedErrorText(sdkResult.errorReason ?? '') },
          'x402 settle(): NEAR facilitator failure reason is not a verdict; outcome unknown',
        );
        return unconfirmed(UNCLASSIFIED_MESSAGE);
      }
      if (sdkResult.errorReason !== undefined) {
        logger.debug(
          { reportedReason: redactedErrorText(sdkResult.errorReason) },
          'x402 settle(): facilitator failure reason',
        );
      }
      return {
        status: 'rejected',
        result: {
          ...rejectedSettlement(sanitizeReason(sdkResult.errorReason, 'settlement_failed')),
          network: sdkResult.network,
          ...(payer !== undefined ? { payer } : {}),
          // Keep the failed transaction's reference for the attempt record
          ...(sdkResult.transaction ? { externalReference: sdkResult.transaction } : {}),
        },
      };
    }

    // Confirm settlement only when the reference matches the chain's format
    // and the facilitator reports the offer's network
    if (!reference(sdkResult.transaction) || sdkResult.network !== offer.network) {
      logger.warn(
        { network: sdkResult.network },
        'x402 settle(): the facilitator reported a success it did not identify; outcome unknown',
      );
      return unconfirmed(
        'x402 provider: the facilitator reported a settlement without a valid transaction; outcome unknown',
      );
    }

    const settled: PaymentResult = {
      status: 'settled',
      provider: 'x402',
      externalReference: sdkResult.transaction,
      ...(payer !== undefined ? { payer } : {}),
      payee: requirements.payTo,
      amount: verification.amount,
      currency: verification.currency,
      network: sdkResult.network,
      ...(verification.asset !== undefined ? { asset: verification.asset } : {}),
      ...(verification.replayKey !== undefined ? { replayKey: verification.replayKey } : {}),
      settledAt: clock.nowIso(),
      // `amount` is the display value; x402's settlement response reports base
      // units. verify() matched an EVM authorization's value to the offer.
      metadata: {
        amountBaseUnits: transfer?.value ?? requirements.amount,
        // The resource's own price, when it names a currency other than the token
        ...(verification.currency !== requirement.currency
          ? { quote: { amount: requirement.amount, currency: requirement.currency } }
          : {}),
      },
    };
    return { status: 'settled', result: settled };
  }

  return charge;
}

/** Return the result for a verdict and throw the legacy error for an uncertain outcome */
export function settleThrough(
  charge: Charge,
): (context: PaymentSettlementContext) => Promise<PaymentResult> {
  return async (context) => {
    const outcome = await charge(context);
    if (outcome.status === 'settled' || outcome.status === 'rejected') return outcome.result;
    const cause = 'cause' in outcome ? outcome.cause : undefined;
    throw isCommerceError(cause)
      ? cause
      : new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', UNCLASSIFIED_MESSAGE);
  };
}
