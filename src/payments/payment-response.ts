/**
 * Encode settlement summaries in x402's `SettleResponse` shape without an SDK
 * dependency. HTTP uses it for `PAYMENT-RESPONSE` across rails. The x402 MCP
 * and A2A bindings use it in their own response fields.
 */

import type { PaymentResult } from '../core';
import { isRecord } from '../core/is-record';

/** Encode UTF-8 JSON as base64 for x402 v2 payment headers */
export function encodeHeaderDocument(document: unknown): string {
  return Buffer.from(JSON.stringify(document), 'utf8').toString('base64');
}

interface SettledPayment {
  readonly status: string;
  readonly provider: string;
  readonly currency: string;
  readonly network?: string | undefined;
  readonly externalReference?: string | undefined;
  readonly payer?: string | undefined;
  readonly amountBaseUnits?: string | undefined;
}

// Use base units for `amount`. The gateway adds `status`, `provider`,
// `currency` and `externalReference` as fields x402 v2 clients can ignore.
function settlementDocument(payment: SettledPayment): Record<string, unknown> {
  return {
    success: payment.status === 'settled',
    transaction: payment.externalReference ?? '',
    network: payment.network ?? '',
    ...(payment.payer !== undefined ? { payer: payment.payer } : {}),
    ...(payment.amountBaseUnits !== undefined ? { amount: payment.amountBaseUnits } : {}),
    status: payment.status,
    provider: payment.provider,
    currency: payment.currency,
    ...(payment.externalReference !== undefined
      ? { externalReference: payment.externalReference }
      : {}),
  };
}

/** Build the settlement summary for a delivered payment */
export function settlementResponse(payment: PaymentResult): Record<string, unknown> {
  const amountBaseUnits = payment.metadata?.['amountBaseUnits'];
  return settlementDocument({
    ...payment,
    ...(typeof amountBaseUnits === 'string' ? { amountBaseUnits } : {}),
  });
}

/**
 * Recover the settlement summary from `details.payment` after a backend
 * failure. The payment record needs string values for `status`, `provider`
 * and `currency`.
 */
export function settlementResponseFromDetails(
  details: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  const payment = details?.['payment'];
  if (!isRecord(payment)) return undefined;
  const text = (key: string): string | undefined =>
    typeof payment[key] === 'string' ? payment[key] : undefined;
  const status = text('status');
  const provider = text('provider');
  const currency = text('currency');
  if (status === undefined || provider === undefined || currency === undefined) return undefined;
  return settlementDocument({
    status,
    provider,
    currency,
    network: text('network'),
    externalReference: text('externalReference'),
    payer: text('payer'),
    amountBaseUnits: text('amountBaseUnits'),
  });
}

/**
 * Build a failed `SettleResponse` for a refused or unconfirmed settlement.
 * Use `settlement_pending` when an uncertain outcome carries a transaction hash.
 */
export function settlementFailure(
  details: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const text = (key: string): string | undefined => {
    const value = details?.[key];
    return typeof value === 'string' ? value : undefined;
  };
  const transaction = text('transactionHash');
  const payer = text('payer');
  let errorReason = text('reason') ?? 'unexpected_settle_error';
  if (details?.['settlementUncertain'] === true) {
    errorReason = transaction !== undefined ? 'settlement_pending' : 'unexpected_settle_error';
  }
  return {
    success: false,
    errorReason,
    transaction: transaction ?? '',
    network: text('network') ?? '',
    ...(payer !== undefined ? { payer } : {}),
  };
}

/**
 * Recognize retry key and purchase errors. Reporting a bad proof or spent
 * nonce instead could prompt the buyer to pay again.
 */
export function isRepeatReason(reason: unknown): reason is string {
  return typeof reason === 'string' && /^(?:payment_identifier|purchase)_/.test(reason);
}
