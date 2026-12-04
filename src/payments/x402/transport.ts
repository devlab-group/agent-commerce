/**
 * Build x402 v2 responses for the HTTP route and MCP adapter. This module
 * has no optional peer imports, so both entries can use it.
 */

import type { PaymentResult } from '../../core';
import { isRecord } from '../../core/is-record';

/** MCP `_meta` key of a tool call's `PaymentPayload` (x402 MCP transport) */
export const X402_MCP_PAYMENT_META_KEY = 'x402/payment';

/** Challenge key read by the `cloudflare/agents` x402 MCP client */
export const X402_MCP_ERROR_META_KEY = 'x402/error';

/**
 * Accept an object or base64 string from `x402/payment` and return the string
 * the provider decodes. An absent value returns undefined; other JSON
 * values are encoded for provider validation.
 */
export function x402McpPaymentSubmission(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

/** MCP `_meta` key of a tool result's settlement response (x402 MCP transport) */
export const X402_MCP_PAYMENT_RESPONSE_META_KEY = 'x402/payment-response';

// The code an SDK facilitator gives a spent authorization, by CAIP-2 namespace.
// The Solana scheme has none; its specification refuses a payload being
// settled again as `duplicate_settlement`.
const REPLAY_CODES: Readonly<Record<string, string>> = {
  near: 'invalid_exact_near_payload_delegate_action_nonce_already_used',
  solana: 'duplicate_settlement',
  nano: 'invalid_exact_nano_block_already_used',
};

/**
 * Preserve `payment_identifier_` refusal reasons: they do not indicate a spent
 * authorization. Other `PAYMENT_REPLAYED` errors use the network family's
 * replay code, defaulting to EVM for unknown networks. Otherwise use the
 * provider's reason, or `unexpected_verify_error` if it is not a string.
 */
export function x402ErrorCode(code: string, reason: unknown, network?: unknown): string {
  if (typeof reason === 'string' && reason.startsWith('payment_identifier_')) return reason;
  if (code === 'PAYMENT_REPLAYED') {
    const namespace = typeof network === 'string' ? network.split(':')[0] : undefined;
    return (
      (namespace !== undefined ? REPLAY_CODES[namespace] : undefined) ??
      'invalid_exact_evm_nonce_already_used'
    );
  }
  return typeof reason === 'string' ? reason : 'unexpected_verify_error';
}

/**
 * Returns 412 Precondition Failed for a missing Permit2 allowance: the buyer
 * must approve Permit2 before retrying. Other refusals keep their status.
 */
export function x402RefusalStatus(code: string, httpStatus: number, reason: unknown): number {
  return code === 'PAYMENT_INVALID' && reason === 'permit2_allowance_required' ? 412 : httpStatus;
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

// The `SettleResponse` shape. When present, `amount` uses base units.
// `status`, `provider`, `currency`, and `externalReference` are gateway
// extensions; an x402 v2 client ignores fields it does not know.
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

/** A delivered payment's settlement response */
export function settlementResponse(payment: PaymentResult): Record<string, unknown> {
  const amountBaseUnits = payment.metadata?.['amountBaseUnits'];
  return settlementDocument({
    ...payment,
    ...(typeof amountBaseUnits === 'string' ? { amountBaseUnits } : {}),
  });
}

/**
 * The settlement response for a backend failure after settlement, from the
 * error's `details.payment`; undefined when the error carries none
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
 * A refused or unconfirmed settlement as a failed `SettleResponse`. An
 * unconfirmed transfer with a hash uses x402's `settlement_pending` reason.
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
