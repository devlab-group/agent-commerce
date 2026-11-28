// Build a Sharp Labs score request and parse its response for the event log
import type { PaymentRequirements } from '@x402/core/types';
import type { PaymentScoreInput } from '../../../core/execution/pipeline/context';
import { isRecord } from '../../../core/is-record';
import { decodePaymentSubmission, hasEip3009Fields, isExactEvmPayload } from '../payload';
import { offerCurrency } from '../provider/offers';
import { offerIndexOf } from '../provider/requirement';
import type { Offer } from '../provider/types';
import { type Answer, jsonInteger } from './transport';

// Limit the size of response fields copied into the event store
const MAX_REASON_CODES = 20;
const MAX_TEXT = 64;
const MAX_DECISION_ID = 128;

export interface ScoreRequest {
  readonly body: Readonly<Record<string, unknown>>;
  /** The selected offer's base-unit amount as a decimal string */
  readonly amountMinor: string;
  readonly currency: string;
}

export type ScoreEntry =
  | {
      readonly outcome: 'scored';
      readonly score: number | null;
      readonly decision: string;
      readonly decisionId: string;
      readonly payment?: string;
      readonly reasonCodes: readonly string[];
      readonly failOpen: boolean;
    }
  | {
      readonly outcome: 'failed';
      readonly reason: 'timeout' | 'network' | 'redirect' | 'status' | 'too-large' | 'malformed';
      readonly status?: number;
      readonly error?: string;
    };

/**
 * Build a stablecoin request for the selected EIP-3009 offer. Return
 * `undefined` when the offer or authorization is ineligible.
 */
export function scoreRequest(
  input: PaymentScoreInput,
  offersFor: (resourceId: string) => readonly Offer[],
): ScoreRequest | undefined {
  const { requirement, payment, transactionId } = input;
  const index = offerIndexOf(requirement);
  if (index === undefined) return undefined;
  const offer = offersFor(requirement.resourceId)[index];
  const accepted = requirement.challenge.accepts[index] as PaymentRequirements | undefined;
  if (offer?.family !== 'evm' || offer.method !== 'eip3009' || accepted === undefined) {
    return undefined;
  }
  const payload = decodePaymentSubmission(payment.payload);
  if (
    payload === undefined ||
    !isExactEvmPayload(payload) ||
    !hasEip3009Fields(payload.payload.authorization)
  ) {
    return undefined;
  }
  const amountMinor = accepted.amount;
  const currency = offerCurrency(offer, requirement.currency);
  const { from, to, value, validAfter, validBefore, nonce } = payload.payload.authorization;
  return {
    amountMinor,
    currency,
    body: {
      rail: 'stablecoin',
      cart: { total: { amount_minor: jsonInteger(amountMinor), currency } },
      settlement: {
        network: offer.network,
        asset: offer.asset,
        recipient: offer.payTo,
        payer: from,
      },
      payment_authorization: {
        scheme: 'x402-exact',
        authorization: { from, to, value, validAfter, validBefore, nonce },
        signature: payload.payload.signature,
      },
      psp_reference: transactionId,
    },
  };
}

/** Turn the response or transport failure into an advisory event entry */
export function readScore(answer: Answer): ScoreEntry {
  if (answer.kind !== 'answer') return { outcome: 'failed', reason: answer.kind };
  const { status, body } = answer;
  if (status >= 300 && status < 400) return { outcome: 'failed', reason: 'redirect', status };
  if (status !== 200) {
    // Keep the machine-readable error code for diagnostics
    const error = isRecord(body) && typeof body['error'] === 'string' ? body['error'] : undefined;
    return {
      outcome: 'failed',
      reason: 'status',
      status,
      ...(error !== undefined ? { error: error.slice(0, MAX_TEXT) } : {}),
    };
  }
  return readScored(body) ?? { outcome: 'failed', reason: 'malformed' };
}

// Read only the fields used in the event entry
function readScored(body: unknown): ScoreEntry | undefined {
  if (!isRecord(body)) return undefined;
  const { decision_id: decisionId, score, decision, reason_codes: reasonCodes } = body;
  if (
    typeof decisionId !== 'string' ||
    decisionId.length === 0 ||
    decisionId.length > MAX_DECISION_ID ||
    !(score === null || (typeof score === 'number' && Number.isFinite(score))) ||
    typeof decision !== 'string' ||
    !Array.isArray(reasonCodes) ||
    !reasonCodes.every((code) => typeof code === 'string')
  ) {
    return undefined;
  }
  const payment = body['payment'];
  const status = isRecord(payment) ? payment['status'] : undefined;
  return {
    outcome: 'scored',
    score,
    decision: decision.slice(0, MAX_TEXT),
    decisionId,
    ...(typeof status === 'string' ? { payment: status.slice(0, MAX_TEXT) } : {}),
    reasonCodes: reasonCodes.slice(0, MAX_REASON_CODES).map((code) => code.slice(0, MAX_TEXT)),
    failOpen: body['fail_open'] === true,
  };
}
