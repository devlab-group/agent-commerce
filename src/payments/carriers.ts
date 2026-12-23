/**
 * Internal registry of HTTP and MCP payment carriers, keyed by payment method.
 * Both the main entry and `./mcp` load it, so carriers and their dependencies
 * must be free of optional peer imports.
 */

import type { IncomingHttpHeaders } from 'node:http';
import {
  CommerceError,
  type CommerceResource,
  type DeliveredOutcome,
  type PaymentMethodName,
  type PaymentRequiredEnvelope,
  type PaymentRequiredOutcome,
  type PaymentResult,
  type PaymentSubmission,
  toPaymentRequiredEnvelope,
} from '../core';
import { MPP_CARRIER } from './mpp/transport';
import { X402_CARRIER } from './x402/transport';

/** Carrier-supplied status, headers and body. The HTTP route adds shared headers */
export interface HttpAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** Headers for proof extraction. Injected requests provide only `headers` */
export interface HttpProofSource {
  readonly headers: IncomingHttpHeaders;
  readonly headersDistinct?: NodeJS.Dict<string[]>;
}

/** Structured content and payment `_meta` entries for an MCP tool result */
export interface McpAnswer {
  readonly structured: object;
  readonly meta?: Record<string, unknown>;
}

export interface RailCarrier {
  /**
   * Whether a `_payment` string has this rail's proof format. Keep the formats
   * disjoint. If several listed rails claim a proof, selection yields no match.
   */
  claims(proof: string): boolean;
  readonly http: {
    /** Extract the proofs this carrier recognizes in the request */
    proofs(request: HttpProofSource): readonly string[];
    /** Whether the request asks for this rail first in a multi-offer challenge */
    preferred?(headers: IncomingHttpHeaders): boolean;
    /**
     * Read a retry key sent separately from the proof. Throw `INPUT_INVALID`
     * if the supplied key is unusable.
     */
    retryKey?(
      headers: IncomingHttpHeaders,
      ids: { readonly requestId: string; readonly resourceId: string },
    ): string | undefined;
    /** Derive `CanonicalRequest.metadata` from the request body's original bytes */
    requestMetadata?(body: Uint8Array): Readonly<Record<string, unknown>>;
    challenge(envelope: PaymentRequiredEnvelope, headers: IncomingHttpHeaders): HttpAnswer;
    /** Extra headers for a paid response */
    paid?(payment: PaymentResult, outcome: DeliveredOutcome): Readonly<Record<string, string>>;
    refusal(error: CommerceError): HttpAnswer;
  };
  readonly mcp: {
    /** The `_meta` key of a tool call's proof */
    readonly proofMetaKey: string;
    /** What the reserved `_payment` argument holds for this rail */
    readonly proofDescription: string;
    proof(meta: Readonly<Record<string, unknown>> | undefined): string | undefined;
    paid(payment: PaymentResult): Record<string, unknown>;
    challenge(envelope: PaymentRequiredEnvelope): McpAnswer;
    refusal(error: CommerceError): McpAnswer;
  };
}

const CARRIERS: Readonly<Record<PaymentMethodName, RailCarrier>> = {
  x402: X402_CARRIER,
  mpp: MPP_CARRIER,
};

/** Look up the carrier for a registered payment method */
export function carrierOf(method: PaymentMethodName | undefined): RailCarrier | undefined {
  return method !== undefined && Object.hasOwn(CARRIERS, method) ? CARRIERS[method] : undefined;
}

const RAILS = Object.entries(CARRIERS) as [PaymentMethodName, RailCarrier][];

/** Collect payment proofs from the request using the registered carriers */
export function httpProofs(request: HttpProofSource): PaymentSubmission[] {
  return RAILS.flatMap(([method, carrier]) =>
    carrier.http.proofs(request).map((payload) => ({ method, payload })),
  );
}

/** Collect payment proofs from an MCP tool call's `_meta` */
export function mcpProofs(
  meta: Readonly<Record<string, unknown>> | undefined,
): PaymentSubmission[] {
  return RAILS.flatMap(([method, carrier]) => {
    const payload = carrier.mcp.proof(meta);
    return payload !== undefined ? [{ method, payload }] : [];
  });
}

/**
 * Use a proof for a listed rail. Throw `INPUT_INVALID` if more than one proof
 * qualifies. If none qualifies, pass through the first extracted proof so the
 * pipeline can return a challenge with a reason. An empty rail list yields
 * no proof.
 */
export function selectProof(
  proofs: readonly PaymentSubmission[],
  { id: resourceId, paymentMethods }: CommerceResource,
  requestId: string,
): PaymentSubmission | undefined {
  if (paymentMethods.length === 0) return undefined;
  const offered = proofs.filter(({ method }) => paymentMethods.includes(method));
  if (offered.length > 1) {
    throw new CommerceError('INPUT_INVALID', 'Send one payment proof per request', {
      requestId,
      resourceId,
      details: { reason: 'multiple_payment_credentials' },
    });
  }
  return offered[0] ?? proofs[0];
}

/**
 * For several listed rails, label `_payment` with the sole rail that recognizes
 * its format. With one rail, keep the label and let its provider check the proof.
 */
export function labelFieldProof(
  payment: PaymentSubmission | undefined,
  { paymentMethods }: CommerceResource,
): PaymentSubmission | undefined {
  if (payment === undefined || paymentMethods.length < 2) return payment;
  const claiming = paymentMethods.filter((name) => carrierOf(name)?.claims(payment.payload));
  // An unrecognized method tells the pipeline to return a challenge with a reason
  const method = claiming.length === 1 ? claiming[0] : undefined;
  return { ...payment, method: method ?? ('unrecognized' as PaymentMethodName) };
}

/**
 * Build the HTTP 402 with a challenge header for each offer. Move a preferred
 * offer to the front when the request headers ask for one. The first offer
 * determines the response body and content type.
 */
export function httpChallenge(
  outcome: PaymentRequiredOutcome,
  headers: IncomingHttpHeaders,
): HttpAnswer {
  const preferred = outcome.offers?.find(
    (offer) => carrierOf(offer.provider)?.http.preferred?.(headers) === true,
  );
  const envelope = toPaymentRequiredEnvelope(
    outcome.offers !== undefined && preferred !== undefined
      ? {
          ...outcome,
          requirement: preferred,
          offers: [preferred, ...outcome.offers.filter((offer) => offer !== preferred)],
        }
      : outcome,
  );
  const answerFor = (payment: PaymentRequiredEnvelope['payment']): HttpAnswer =>
    carrierOf(payment.provider)?.http.challenge({ ...envelope, payment }, headers) ?? {
      status: 402,
      headers: {},
      body: envelope,
    };
  const first = answerFor(envelope.payment);
  const others = (envelope.offers ?? []).slice(1).map((offer) => {
    // Keep the content type that matches the body from the first carrier
    const { 'content-type': _bodyType, ...challenge } = answerFor(offer).headers;
    return challenge;
  });
  return { ...first, headers: Object.assign({}, ...others, first.headers) };
}

/**
 * Merge each offer's MCP challenge into the tool result. The canonical envelope
 * supplies the first offer in `structuredContent.payment`.
 */
export function mcpChallenge(envelope: PaymentRequiredEnvelope): McpAnswer {
  const answers = (envelope.offers ?? [envelope.payment]).map(
    (payment): McpAnswer =>
      carrierOf(payment.provider)?.mcp.challenge({ ...envelope, payment }) ?? {
        structured: envelope,
      },
  );
  const metas = answers.flatMap(({ meta }) => (meta !== undefined ? [meta] : []));
  return {
    structured: Object.assign({}, ...answers.map(({ structured }) => structured), envelope),
    ...(metas.length > 0 ? { meta: Object.assign({}, ...metas) } : {}),
  };
}
