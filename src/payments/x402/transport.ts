/**
 * x402 v2 proof parsing and response mapping for HTTP and MCP. The main entry
 * and `./mcp` both load this carrier, so it must stay free of optional peers.
 */

import {
  type CommerceError,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  toErrorEnvelope,
} from '../../core';
import { isRecord } from '../../core/is-record';
import type { RailCarrier } from '../carriers';
import {
  encodeHeaderDocument,
  settlementFailure,
  settlementResponse,
  settlementResponseFromDetails,
} from '../payment-response';

/** MCP `_meta` key of a tool call's `PaymentPayload` (x402 MCP transport) */
export const X402_MCP_PAYMENT_META_KEY = 'x402/payment';

/** Challenge key read by the `cloudflare/agents` x402 MCP client */
export const X402_MCP_ERROR_META_KEY = 'x402/error';

/** Parse the proof's base64 or base64url JSON. Return `undefined` if parsing fails */
export function decodeProofJson(proof: string): unknown {
  try {
    return JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

/**
 * Pass nonblank `x402/payment` strings through to the provider and base64-encode
 * other non-null JSON values for validation. Null, missing, and blank values
 * return `undefined`.
 */
export function x402McpPaymentSubmission(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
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

// Detect the v1 proof header so the challenge can direct the client to v2
const X402_V1_PAYMENT_HEADER = 'x-payment';

// Add x402's `error` field to a 402 refusal's replacement challenge
function refusalChallenge(error: CommerceError): Record<string, unknown> | undefined {
  const details = error.details;
  const challenge = details?.['challenge'];
  if (error.httpStatus !== 402 || !isRecord(challenge)) return undefined;
  return {
    ...challenge,
    error: x402ErrorCode(error.code, details?.['reason'], details?.['network']),
  };
}

/** Handle x402's HTTP payment headers and MCP payment metadata */
export const X402_CARRIER: RailCarrier = {
  // Require `x402Version` in the decoded object to distinguish proofs from placeholders
  claims(proof) {
    const document = decodeProofJson(proof);
    return isRecord(document) && 'x402Version' in document;
  },
  http: {
    // Pass Node's combined header value to the provider if it has non-whitespace content
    proofs({ headers }) {
      const value = headers[PAYMENT_HEADER];
      const proof = Array.isArray(value) ? value[0] : value;
      return proof !== undefined && proof.trim() !== '' ? [proof] : [];
    },
    challenge(envelope, headers) {
      const document = envelope.payment.envelope;
      if (document === undefined) return { status: 402, headers: {}, body: envelope };
      // Mark `PAYMENT-REQUIRED` with `invalid_x402_version` when only the v1
      // header is present. The body keeps the canonical envelope.
      const v1Only =
        headers[X402_V1_PAYMENT_HEADER] !== undefined && headers[PAYMENT_HEADER] === undefined;
      return {
        status: 402,
        headers: {
          [PAYMENT_REQUIRED_HEADER]: encodeHeaderDocument(
            v1Only ? { ...document, error: 'invalid_x402_version' } : document,
          ),
        },
        body: envelope,
      };
    },
    refusal(error) {
      const challenge = refusalChallenge(error);
      return {
        // Keep any challenge when a missing Permit2 allowance changes 402 to 412
        status: x402RefusalStatus(error.code, error.httpStatus, error.details?.['reason']),
        // The HTTP route reports settlement failures in `PAYMENT-RESPONSE`
        headers:
          challenge !== undefined && error.code !== 'PAYMENT_SETTLEMENT_FAILED'
            ? { [PAYMENT_REQUIRED_HEADER]: encodeHeaderDocument(challenge) }
            : {},
        body: toErrorEnvelope(error),
      };
    },
  },
  mcp: {
    proofMetaKey: X402_MCP_PAYMENT_META_KEY,
    proofDescription:
      'x402 payment proof (base64 PAYMENT-SIGNATURE value) for a previous payment-required response.',
    proof: (meta) => x402McpPaymentSubmission(meta?.[X402_MCP_PAYMENT_META_KEY]),
    paid: (payment) => ({ [X402_MCP_PAYMENT_RESPONSE_META_KEY]: settlementResponse(payment) }),
    challenge(envelope) {
      const document = envelope.payment.envelope;
      if (document === undefined) return { structured: envelope };
      // Put the challenge beside the canonical envelope for x402 clients
      // that read it from `structuredContent`
      return {
        structured: { ...document, ...envelope },
        meta: { [X402_MCP_ERROR_META_KEY]: document },
      };
    },
    refusal(error) {
      const envelope = toErrorEnvelope(error);
      const challenge = refusalChallenge(error);
      const settlement =
        error.code === 'PAYMENT_SETTLEMENT_FAILED'
          ? settlementFailure(error.details)
          : settlementResponseFromDetails(error.details);
      if (challenge === undefined && settlement === undefined) return { structured: envelope };
      return {
        structured: challenge !== undefined ? { ...challenge, ...envelope } : envelope,
        meta: {
          ...(challenge !== undefined ? { [X402_MCP_ERROR_META_KEY]: challenge } : {}),
          ...(settlement !== undefined ? { [X402_MCP_PAYMENT_RESPONSE_META_KEY]: settlement } : {}),
        },
      };
    },
  },
};
