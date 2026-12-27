/**
 * Build the platform's response and decide how to handle retries. Strip
 * credential fields before validating UCP documents. For HTTP failures,
 * generate a UCP error to keep merchant error bodies and diagnostics private.
 */
import type { CommerceError } from '../../core';
import { isRecord } from '../../core/is-record';
import { merchantDidNotAct, merchantRetryAfterSeconds } from '../merchant-errors';
import { UCP_OPERATIONS, type UcpExtension, type UcpOperation } from './constants';
import { type UcpAnswer, ucpRefusal, ucpUnavailable } from './errors';
import type { UcpNegotiation } from './negotiation';
import type { UcpRegistry } from './profile';
import { withoutInactiveFields } from './requests';
import { validateUcpCheckout, validateUcpDocument } from './validation';

type UcpField = Extract<UcpNegotiation, { ok: true }>['ucp'];

export interface UcpAttempt {
  readonly answer: UcpAnswer;
  /**
   * A `completed` claim saves the response for matching retries. A `released`
   * claim lets the next request run again. An `unresolved` claim blocks
   * retries with this key because the merchant may have acted.
   */
  readonly claim: 'completed' | 'released' | 'unresolved';
  /** Diagnostic details for the operator's log only */
  readonly problem?: Readonly<Record<string, unknown>>;
}

export const BUSY = (retryAfterSeconds: number) =>
  ucpUnavailable('The gateway is busy. Retry shortly.', retryAfterSeconds);
export const INTERNAL_ERROR = ucpRefusal(500, 'internal_error', 'Internal server error.');
const MERCHANT_ERROR = ucpRefusal(
  500,
  'merchant_error',
  'The merchant gave no usable answer. If this request changes a checkout, read the checkout before trying again.',
);

/** Validate a 2xx merchant response using the negotiated UCP capabilities */
export function fromMerchantResponse(
  operation: UcpOperation,
  response: { readonly backendStatus: number; readonly body: unknown },
  negotiated: { readonly ucp: UcpField; readonly extensions: readonly UcpExtension[] },
  paymentHandlers: UcpRegistry,
): UcpAttempt {
  // An unusable response can still mean the merchant placed an order
  const refuse = (reason: string, detail: object = {}): UcpAttempt => ({
    answer: MERCHANT_ERROR,
    claim: 'unresolved',
    problem: { reason, ...detail },
  });

  const { backendStatus, body } = response;
  // Accept 200 or 201 for any operation since the buyer may already have paid
  if (backendStatus !== 200 && backendStatus !== 201) {
    return refuse('unexpected-backend-status', { backendStatus });
  }
  if (!isRecord(body)) return refuse('backend-response-not-a-json-object');

  const { ucp, ...content } = withoutCredentials(body);
  const merchant = isRecord(ucp) ? ucp : {};
  const invalid = (failure: { readonly path?: string; readonly code: string }) =>
    refuse('backend-response-not-ucp', { path: failure.path ?? '$', keyword: failure.code });

  if (merchant['status'] === 'error') {
    // Report business errors with HTTP 200 even if the merchant returned 201
    const document = { ...content, ucp: { ...negotiated.ucp, status: 'error' } };
    const failure = validateUcpDocument('errorResponse', document);
    if (failure !== undefined) return invalid(failure);
    return { answer: { status: 200, body: document }, claim: 'completed' };
  }

  if (operation === 'getOrder') {
    const document = { ...content, ucp: negotiated.ucp };
    const failure = validateUcpDocument('order', document);
    if (failure !== undefined) return invalid(failure);
    return { answer: { status: 200, body: document }, claim: 'completed' };
  }

  const document = {
    ...withoutInactiveFields(content, negotiated.extensions),
    // Use the merchant's handlers for this cart, even if the registry is empty
    ucp: {
      ...negotiated.ucp,
      payment_handlers: merchant['payment_handlers'] ?? paymentHandlers,
    },
  };
  const failure = validateUcpCheckout('response', negotiated.extensions, document);
  if (failure !== undefined) return invalid(failure);
  const unmet = unmetRules(document);
  return {
    // The platform expects the status defined by the operation
    answer: { status: operation === 'createCheckout' ? 201 : 200, body: document },
    claim: 'completed',
    ...(unmet.length > 0 ? { problem: { reason: 'breaks-ucp-rule', rules: unmet } } : {}),
  };
}

/** Decide how to answer a pipeline error, including a non-2xx merchant response */
export function fromMerchantError(
  operation: UcpOperation,
  error: CommerceError,
  ucp: UcpField,
): UcpAttempt {
  if (merchantDidNotAct(error)) return { answer: untouchedAnswer(error), claim: 'released' };

  const completed = (answer: UcpAnswer): UcpAttempt => ({ answer, claim: 'completed' });
  const isRead = UCP_OPERATIONS[operation].method === 'GET';
  switch (error.code === 'BACKEND_ERROR' ? error.details?.['status'] : undefined) {
    case 400:
    case 422:
      return completed(
        ucpRefusal(400, 'invalid_request', 'The merchant rejected this request as invalid.'),
      );
    case 403:
      if (!isRead) break;
      return completed(
        businessError(ucp, 'unauthorized', 'Not authorized to access this resource.'),
      );
    case 404:
    case 410:
      return completed(businessError(ucp, 'not_found', 'The merchant has no such resource.'));
    case 409:
      if (operation === 'createCheckout') {
        return completed(
          businessError(ucp, 'conflict', 'The merchant could not create this checkout.'),
        );
      }
      // An `unrecoverable` conflict could prompt a new checkout and a second
      // charge if the original checkout already succeeded
      return completed(
        businessError(
          ucp,
          'conflict',
          'The current state does not allow this operation. Read the checkout before trying again.',
          'recoverable',
        ),
      );
    case 503:
      // A 503 is safe to retry on reads. A checkout change may already have taken effect
      if (!isRead) break;
      return {
        answer: ucpUnavailable(
          'The merchant is temporarily unavailable.',
          merchantRetryAfterSeconds(error),
        ),
        claim: 'released',
      };
  }
  return { answer: MERCHANT_ERROR, claim: 'unresolved' };
}

function untouchedAnswer(error: CommerceError): UcpAnswer {
  switch (error.code) {
    case 'INPUT_INVALID':
      return ucpRefusal(400, 'invalid_request', 'The merchant does not accept this request.');
    case 'GATEWAY_BUSY':
      return BUSY(1);
    case 'BACKEND_ERROR':
      return ucpRefusal(429, 'rate_limited', 'The merchant received too many requests.', {
        'retry-after': String(merchantRetryAfterSeconds(error)),
      });
    default:
      // The operator may need to fix the resource mapping or pricing
      return INTERNAL_ERROR;
  }
}

// UCP reports business errors in the `messages` array of an HTTP 200 response
function businessError(
  ucp: UcpField,
  code: string,
  content: string,
  severity: 'recoverable' | 'unrecoverable' = 'unrecoverable',
): UcpAnswer {
  return {
    status: 200,
    body: {
      ucp: { ...ucp, status: 'error' },
      messages: [{ type: 'error', code, content, severity }],
    },
  };
}

/**
 * UCP forbids returning `payment.instruments[].credential` to the platform.
 * Strip every `credential` field because the merchant may also include
 * payment details under `ucp.payment_handlers` or elsewhere in the response.
 */
function withoutCredentials(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(value, (key, member) => (key === 'credential' ? undefined : member)),
  );
}

/**
 * Check the escalation and totals rules in UCP's `checkout.md` that the
 * schema can't enforce. Log violations without withholding the checkout,
 * since the buyer may already have paid.
 */
function unmetRules(checkout: Readonly<Record<string, unknown>>): string[] {
  const { status, continue_url, messages, totals } = checkout as {
    status: string;
    continue_url?: string;
    messages?: readonly { severity?: string }[];
    totals: readonly { amount: number; lines?: readonly { amount: number }[] }[];
  };
  const unmet: string[] = [];
  if (status === 'requires_escalation') {
    if (continue_url?.startsWith('https://') !== true) {
      unmet.push('requires_escalation needs an https continue_url');
    }
    if (!messages?.some(({ severity }) => severity?.startsWith('requires_buyer_'))) {
      unmet.push(
        'requires_escalation needs a requires_buyer_input or requires_buyer_review message',
      );
    }
  }
  const sum = (lines: readonly { amount: number }[]) =>
    lines.reduce((total, { amount }) => total + amount, 0);
  if (totals.some(({ amount, lines }) => lines?.length && sum(lines) !== amount)) {
    unmet.push('the lines of a total must add up to its amount');
  }
  return unmet;
}
