// Config loading and provider construction share these checks without loading payment peers
import { CommerceError } from '../../../core';
import { unsafeServiceUrl } from '../guardrails';
import type { DeploymentMode } from '../networks';

/** Default Sharp Trust API URL */
export const SHARP_LABS_URL = 'https://api.trust.sharp-labs.com';

/** Default time budget for scoring, including authorization checks and the network round trip */
export const SHARP_LABS_DEFAULT_TIMEOUT_MS = 500;

/** Experimental. Sharp Labs payment scoring for the provider's EIP-3009 offers */
export interface SharpLabsOptions {
  /** Sharp Trust API key, sent only in the `Authorization` header */
  readonly apiKey: string;
  /** Defaults to 500 ms. Must be shorter than the payment timeout set by `maxTimeoutSeconds` */
  readonly timeoutMs?: number;
  /** Defaults to Sharp's API. Override it for a proxy or test server */
  readonly url?: string;
}

/** x402 settings needed to validate Sharp Labs options */
export interface SharpLabsRail {
  readonly deploymentMode: DeploymentMode;
  readonly maxTimeoutSeconds: number;
  /** True when at least one x402 offer uses EIP-3009 on EVM */
  readonly scoresAnOffer: boolean;
}

/**
 * Validate the settings and apply defaults. Errors use `at` to identify the
 * setting, show only the URL's origin and omit the API key.
 */
export function checkSharpLabsOptions(
  options: SharpLabsOptions,
  rail: SharpLabsRail,
  at: string,
): { readonly url: string; readonly timeoutMs: number } {
  const invalid = (field: string, message: string) =>
    new CommerceError('CONFIG_INVALID', `${at}.${field} ${message}`, {
      details: { path: `${at}.${field}` },
    });
  if (typeof options.apiKey !== 'string' || options.apiKey.trim() === '') {
    throw invalid('apiKey', 'is blank');
  }
  const url = options.url ?? SHARP_LABS_URL;
  // Use the origin in diagnostics because a proxy path may contain a credential
  const problem = unsafeServiceUrl(url, rail.deploymentMode);
  if (problem === 'unparseable') throw invalid('url', 'is not a valid URL');
  const origin = new URL(url).origin;
  if (problem === 'query') {
    throw invalid(
      'url',
      `(${origin}) has a query string or fragment, which the API routes would land inside`,
    );
  }
  if (problem !== undefined) {
    throw invalid(
      'url',
      `(${origin}) must use https, or http to a local or private host off mainnet: the API key and payment authorizations would travel unencrypted`,
    );
  }
  const timeoutMs = options.timeoutMs ?? SHARP_LABS_DEFAULT_TIMEOUT_MS;
  const ceiling = rail.maxTimeoutSeconds * 1000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs >= ceiling) {
    throw invalid(
      'timeoutMs',
      `must be an integer from 1 to ${ceiling - 1}, below maxTimeoutSeconds (got ${timeoutMs})`,
    );
  }
  if (!rail.scoresAnOffer) {
    throw new CommerceError(
      'CONFIG_INVALID',
      `${at} is set, but no x402 offer uses EIP-3009, the only payments Sharp Labs scores`,
      { details: { path: at } },
    );
  }
  return { url, timeoutMs };
}
