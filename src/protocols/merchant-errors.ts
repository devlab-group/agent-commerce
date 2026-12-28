/**
 * ACP and UCP use these checks to decide whether a failed checkout request
 * is safe to retry and how long the caller should wait
 */
import type { CommerceError } from '../core';
import { BackendErrorResponse } from '../core/execution/backend-http';

/**
 * List only errors known to occur before the pipeline calls the merchant.
 * An unfamiliar code leaves the outcome unknown. That includes `STORAGE_ERROR`
 * on free checkout routes, which skip payment reservations and paid retries.
 */
const PRE_BACKEND_ERROR_CODES: ReadonlySet<string> = new Set([
  'CONFIG_INVALID',
  'RESOURCE_NOT_FOUND',
  'INPUT_INVALID',
  'PROTOCOL_UNSUPPORTED',
  'GATEWAY_BUSY',
  'PAYMENT_REQUIRED',
  'PAYMENT_INVALID',
  'PAYMENT_REPLAYED',
  'PAYMENT_PROVIDER_UNAVAILABLE',
  'PAYMENT_SETTLEMENT_FAILED',
  'AUTHORIZATION_REQUIRED',
  'AUTHORIZATION_INVALID',
  'AUTHORIZATION_REPLAYED',
  'AUTHORIZATION_PROVIDER_UNAVAILABLE',
]);

/**
 * Treat a request as safe to repeat if it failed before the merchant call
 * or the merchant returned 429. A 503 can follow partial work.
 */
export function merchantDidNotAct(error: CommerceError): boolean {
  return (
    PRE_BACKEND_ERROR_CODES.has(error.code) ||
    (error.code === 'BACKEND_ERROR' && error.details?.['status'] === 429)
  );
}

// Retry delays in seconds for merchant 429 and 503 responses
const RETRY_AFTER_DEFAULT_SECONDS = 5;
const RETRY_AFTER_MAX_SECONDS = 300;

/**
 * Clamp a numeric `Retry-After` to 1 through 300 seconds. Use 5 seconds if the
 * header is missing or its trimmed value isn't one to nine decimal digits.
 */
export function merchantRetryAfterSeconds(error: CommerceError): number {
  const value =
    error.cause instanceof BackendErrorResponse ? error.cause.headers['retry-after'] : undefined;
  if (value === undefined || !/^\d{1,9}$/.test(value.trim())) return RETRY_AFTER_DEFAULT_SECONDS;
  return Math.min(Math.max(Number(value), 1), RETRY_AFTER_MAX_SECONDS);
}
