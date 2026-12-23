/**
 * MPP's HTTP and MCP payment carrier. The MCP metadata matches what the
 * `mppx` client reads. Keep this module free of optional peer imports for
 * the main entry and `./mcp`.
 */

import { createHash } from 'node:crypto';
import { CommerceError, toErrorEnvelope } from '../../core';
import { isUsableIdempotencyKey } from '../../core/idempotency-key';
import { isRecord } from '../../core/is-record';
import type { RailCarrier } from '../carriers';
import { MPP_PROFILE } from './constants';
import { mppProblem, mppProblemDetail } from './problems';

/**
 * `CanonicalRequest.metadata` key for the digest of an HTTP request body. The
 * MPP provider binds it into the challenge when present, so a credential
 * cannot pay for a different body.
 */
export const CONTENT_DIGEST_METADATA_KEY = 'contentDigest';

/** RFC 9530 `sha-256` digest of a request body, the form of the MPP `digest` parameter */
export function contentDigest(body: Uint8Array): string {
  return `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
}

/** MCP `_meta` key of a tool call's credential object */
export const MPP_MCP_CREDENTIAL_META_KEY = 'org.paymentauth/credential';

/** MCP `_meta` key of a tool result's challenges */
export const MPP_MCP_PAYMENT_REQUIRED_META_KEY = 'org.paymentauth/payment-required';

/** MCP `_meta` key of a paid tool result's receipt object */
export const MPP_MCP_RECEIPT_META_KEY = 'org.paymentauth/receipt';

/**
 * Build payment-required metadata from the provider's challenge objects.
 * Return undefined if the envelope has none. The draft uses JSON-RPC error
 * -32042; this gateway puts the data in a tool result's `_meta`, which
 * `mppx` also reads. A refusal adds its Problem Details, with the provider's
 * reason token in the `reason` member.
 */
export function mcpPaymentRequired(
  envelope: unknown,
  refusal?: { readonly code: string; readonly reason?: unknown; readonly detail: string },
): Record<string, unknown> | undefined {
  const challenges = isRecord(envelope) ? envelope['challenges'] : undefined;
  if (!Array.isArray(challenges) || challenges.length === 0) return undefined;
  const reason = typeof refusal?.reason === 'string' ? refusal.reason : undefined;
  return {
    httpStatus: 402,
    challenges,
    ...(refusal !== undefined
      ? {
          problem: {
            ...mppProblem(refusal.code, 402, reason),
            status: 402,
            detail: mppProblemDetail(reason, refusal.detail),
            ...(reason !== undefined ? { reason } : {}),
          },
        }
      : {}),
  };
}

/** The receipt object from a serialized `Payment-Receipt` value, base64url JSON */
export function receiptObject(serialized: unknown): Record<string, unknown> | undefined {
  if (typeof serialized !== 'string') return undefined;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(serialized, 'base64url').toString('utf8'));
    return isRecord(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

// Use MPP Problem Details for these codes and reasons prefixed with `payment_identifier_`
const MPP_PROBLEM_CODES: ReadonlySet<string> = new Set([
  'PAYMENT_INVALID',
  'PAYMENT_REPLAYED',
  'PAYMENT_SETTLEMENT_FAILED',
  'PAYMENT_PROVIDER_UNAVAILABLE',
]);

const PROBLEM_JSON = { 'content-type': 'application/problem+json' };

// RFC 9651 section 4.2.5 allows quoted printable ASCII with escapes for `"` and `\`
const SF_STRING = /^"((?:[\x20\x21\x23-\x5b\x5d-\x7e]|\\["\\])*)"$/;

// An `Accept-Payment` method/intent range with an optional RFC 9110 weight
const PAYMENT_RANGE =
  /^(\*|[a-z0-9-]+)\/(\*|[a-z0-9-]+)(?:\s*;\s*[qQ]=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/;

// Use the most specific `Accept-Payment` match, breaking ties by weight as
// `mppx` does. A malformed header gives MPP no preference. See
// draft-httpauth-payment-01 §7.4.
function acceptsCharge(header: string | string[] | undefined): boolean {
  let best = { specificity: -1, q: 0 };
  for (const element of [header ?? []].flat().join(',').split(',')) {
    const range = element.trim();
    if (range === '') continue;
    const [, method, intent, weight = '1'] = PAYMENT_RANGE.exec(range) ?? [];
    if (method === undefined) return false;
    if (method !== '*' && method !== MPP_PROFILE.method) continue;
    if (intent !== '*' && intent !== MPP_PROFILE.intent) continue;
    const specificity = Number(method !== '*') + Number(intent !== '*');
    const q = Number(weight);
    if (specificity > best.specificity || (specificity === best.specificity && q > best.q)) {
      best = { specificity, q };
    }
  }
  return best.q > 0;
}

/**
 * Read MPP credentials and retry keys over HTTP. Derive the body digest the
 * provider binds into the challenge. Format challenges, receipts and refusals
 * for HTTP and MCP.
 */
export const MPP_CARRIER: RailCarrier = {
  // Recognize a JSON credential object or a `Payment` authorization value
  claims: (proof) => /^\s*(?:\{|Payment\s)/i.test(proof),
  http: {
    // Use `headersDistinct` to keep repeated `Authorization` fields visible.
    // Split comma-joined `Payment` credentials because their base64url
    // payloads contain no commas.
    proofs({ headers, headersDistinct }) {
      return [headersDistinct?.authorization ?? headers.authorization ?? []]
        .flat()
        .filter((value) => /^Payment\s+\S/i.test(value))
        .flatMap((value) => value.split(/,\s*(?=Payment\s+\S)/i));
    },
    preferred: (headers) => acceptsCharge(headers['accept-payment']),
    // Accept a quoted Structured Field String or a bare key from ACP or Stripe
    // clients. Both forms identify the same key. Keep it out of validation
    // errors because the gateway uses it to retrieve a stored response.
    retryKey(headers, ids) {
      const value = headers['idempotency-key'];
      if (value === undefined) return undefined;
      if (typeof value === 'string') {
        const trimmed = value.trim();
        const key = trimmed.startsWith('"')
          ? SF_STRING.exec(trimmed)?.[1]?.replace(/\\(["\\])/g, '$1')
          : trimmed;
        if (key !== undefined && isUsableIdempotencyKey(key)) return key;
      }
      throw new CommerceError(
        'INPUT_INVALID',
        'The Idempotency-Key header must be 1 to 255 printable ASCII characters',
        { ...ids, details: { reason: 'payment_identifier_invalid' } },
      );
    },
    requestMetadata: (body) => ({ [CONTENT_DIGEST_METADATA_KEY]: contentDigest(body) }),
    // Use the same Problem Details format for the initial payment challenge
    challenge(envelope) {
      const challenge = envelope.payment.envelope?.['wwwAuthenticate'];
      const { status: _envelopeStatus, ...members } = envelope;
      return {
        status: 402,
        headers: {
          ...(typeof challenge === 'string' ? { 'www-authenticate': challenge } : {}),
          ...PROBLEM_JSON,
        },
        body: {
          ...mppProblem(envelope.code, 402),
          status: 402,
          detail: envelope.message,
          ...members,
        },
      };
    },
    paid(payment, outcome) {
      const receipt = payment.metadata?.['receipt'];
      // Redeliver `Payment-Receipt` only with a 2xx backend status. For
      // compatibility, original deliveries include it regardless of status.
      const success = outcome.backendStatus >= 200 && outcome.backendStatus < 300;
      return typeof receipt === 'string' && (success || outcome.redelivered !== true)
        ? { 'payment-receipt': receipt }
        : {};
    },
    refusal(error) {
      const details = error.details;
      const reason = typeof details?.['reason'] === 'string' ? details['reason'] : undefined;
      const challenge = details?.['challenge'];
      const headers =
        error.httpStatus === 402 &&
        isRecord(challenge) &&
        typeof challenge['wwwAuthenticate'] === 'string'
          ? { 'www-authenticate': challenge['wwwAuthenticate'] }
          : {};
      const envelope = toErrorEnvelope(error);
      if (
        !MPP_PROBLEM_CODES.has(error.code) &&
        reason?.startsWith('payment_identifier_') !== true
      ) {
        return { status: error.httpStatus, headers, body: envelope };
      }
      // Use the HTTP status for RFC 9457 `status` and keep the other envelope
      // fields as extension members
      const { status: _envelopeStatus, ...members } = envelope;
      // Use 422 for key conflicts (draft-ietf-httpapi-idempotency-key-header-08,
      // section 2.7). A client could retry a 409 unchanged indefinitely.
      const status = reason === 'payment_identifier_conflict' ? 422 : error.httpStatus;
      return {
        status,
        headers: { ...headers, ...PROBLEM_JSON },
        body: {
          ...mppProblem(error.code, status, reason),
          status,
          // Keep the reason token in `message` and `details.reason` for clients
          detail: mppProblemDetail(reason, error.message),
          ...members,
        },
      };
    },
  },
  mcp: {
    proofMetaKey: MPP_MCP_CREDENTIAL_META_KEY,
    proofDescription:
      'MPP credential (the full "Authorization: Payment ..." value) for the challenge in a previous payment-required response.',
    proof(meta) {
      const credential = meta?.[MPP_MCP_CREDENTIAL_META_KEY];
      // Pass JSON to the MPP provider, which converts it to an `Authorization` value
      return isRecord(credential) ? JSON.stringify(credential) : undefined;
    },
    paid(payment) {
      const receipt = receiptObject(payment.metadata?.['receipt']);
      return receipt !== undefined ? { [MPP_MCP_RECEIPT_META_KEY]: receipt } : {};
    },
    challenge(envelope) {
      const required = mcpPaymentRequired(envelope.payment.envelope);
      return {
        structured: envelope,
        ...(required !== undefined
          ? { meta: { [MPP_MCP_PAYMENT_REQUIRED_META_KEY]: required } }
          : {}),
      };
    },
    refusal(error) {
      const details = error.details;
      const challenge = details?.['challenge'];
      // Include replacement challenges in the metadata for 402 refusals
      const required =
        error.httpStatus === 402 && isRecord(challenge)
          ? mcpPaymentRequired(challenge, {
              code: error.code,
              reason: details?.['reason'],
              detail: error.message,
            })
          : undefined;
      return {
        structured: toErrorEnvelope(error),
        ...(required !== undefined
          ? { meta: { [MPP_MCP_PAYMENT_REQUIRED_META_KEY]: required } }
          : {}),
      };
    },
  },
};
