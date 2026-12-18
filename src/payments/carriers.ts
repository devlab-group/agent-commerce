/**
 * Internal registry of HTTP and MCP payment carriers, keyed by payment method.
 * Both the main entry and `./mcp` load it, so carriers and their dependencies
 * must be free of optional peer imports.
 */

import type { IncomingHttpHeaders } from 'node:http';
import type {
  CommerceError,
  DeliveredOutcome,
  PaymentMethodName,
  PaymentRequiredEnvelope,
  PaymentResult,
} from '../core';
import { MPP_CARRIER } from './mpp/transport';
import { X402_CARRIER } from './x402/transport';

/** Carrier-supplied status, headers and body. The HTTP route adds shared headers */
export interface HttpAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** Structured content and payment `_meta` entries for an MCP tool result */
export interface McpAnswer {
  readonly structured: object;
  readonly meta?: Record<string, unknown>;
}

export interface RailCarrier {
  readonly http: {
    /** Read the rail's payment proof from the request headers */
    proof(headers: IncomingHttpHeaders): string | undefined;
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
