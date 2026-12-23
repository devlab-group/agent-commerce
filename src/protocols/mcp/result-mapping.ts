/**
 * Maps pipeline outcomes and errors to MCP tool results through the core wire
 * helpers (`toErrorEnvelope`, `toPaymentRequiredEnvelope`,
 * `toDeliverySummary`). The A2A adapter uses all three and the HTTP route the
 * two envelopes, so each shape is defined once.
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  type CommerceError,
  DELIVERY_SUMMARY_META_KEY,
  type DeliveredOutcome,
  type ExecutionOutcome,
  type PaymentMethodName,
  type PaymentRequiredOutcome,
  toDeliverySummary,
  toErrorEnvelope,
  toPaymentRequiredEnvelope,
} from '../../core';
import { AUTHORIZATION_RECEIPT_META_KEY, authorizationReceiptOf } from '../../core/domain/wire';
import { isRecord } from '../../core/is-record';
import { carrierOf, type McpAnswer, mcpChallenge } from '../../payments/carriers';
import { proofInstructions } from './tool-mapping';

function toRecord(value: object): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function deliveredResult(outcome: DeliveredOutcome): CallToolResult {
  const body = outcome.body;
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? null);
  const payment = outcome.payment;
  const authorizationReceipt = authorizationReceiptOf(outcome);
  return {
    content: [{ type: 'text', text }],
    ...(isRecord(body) ? { structuredContent: body } : {}),
    _meta: {
      [DELIVERY_SUMMARY_META_KEY]: toRecord(toDeliverySummary(outcome)),
      ...(payment !== undefined ? carrierOf(payment.provider)?.mcp.paid(payment) : {}),
      ...(authorizationReceipt !== undefined
        ? { [AUTHORIZATION_RECEIPT_META_KEY]: authorizationReceipt }
        : {}),
    },
  };
}

// The x402 MCP transport requires the first text block to repeat
// `structuredContent` as JSON; the second gives readers a short explanation
function structuredError(
  structured: Record<string, unknown>,
  sentence: string,
  meta?: Record<string, unknown>,
): CallToolResult {
  return {
    isError: true,
    content: [
      { type: 'text', text: JSON.stringify(structured) },
      { type: 'text', text: sentence },
    ],
    structuredContent: structured,
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
}

function paymentRequiredResult(outcome: PaymentRequiredOutcome): CallToolResult {
  const envelope = toPaymentRequiredEnvelope(outcome);
  const { payment: p, offers } = envelope;
  const answer = mcpChallenge(envelope);
  // Leave the destination out of the message when the buyer has several offers
  const to = offers === undefined && p.destination !== undefined ? ` to ${p.destination}` : '';
  const rails = (offers ?? [p]).map(({ provider }) => provider);
  return structuredError(
    toRecord(answer.structured),
    `Payment required: ${p.amount} ${p.currency}${to} for resource "${outcome.resourceId}". Retry with ${proofInstructions(rails)}.`,
    answer.meta,
  );
}

/** A tool result for an error; `rail` is the payment method the call used, if any */
export function errorResult(error: CommerceError, rail?: PaymentMethodName): CallToolResult {
  const envelope = toErrorEnvelope(error);
  // Let the carrier format any replacement challenge or settlement data
  const answer: McpAnswer = carrierOf(rail)?.mcp.refusal(error) ?? { structured: envelope };
  let meta = answer.meta;
  const authorizationReceipt = authorizationReceiptOf(error);
  if (authorizationReceipt !== undefined) {
    meta = { ...meta, [AUTHORIZATION_RECEIPT_META_KEY]: authorizationReceipt };
  }
  return structuredError(
    toRecord(answer.structured),
    `${envelope.code}: ${envelope.message}`,
    meta,
  );
}

export function mapOutcome(outcome: ExecutionOutcome): CallToolResult {
  return outcome.kind === 'delivered' ? deliveredResult(outcome) : paymentRequiredResult(outcome);
}
