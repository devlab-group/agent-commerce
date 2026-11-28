/**
 * What must hold before this gateway may settle a payment on the configured
 * network. Two callers share these checks: the provider runs them at
 * construction, so a library consumer who skips our config loader still gets
 * them, and the config loader runs them, so `validate` and `doctor` report
 * them too.
 *
 * Both run before any request, because a failure found in `settle()` would
 * come after the pipeline reserved the buyer's replay key.
 *
 * Imports no peer (no viem, no `@x402/*`), so the CLI can load it.
 */
import { CommerceError } from '../../core';
import { isBurnAddress, sameAddress } from './addresses';
import { isLikelyLocalOrPrivateHost, isWellKnownDevAddress } from './dev-key-guard';
import {
  type CustomNetworks,
  type DeploymentMode,
  LOCAL_CHAIN_ID,
  requireX402Network,
  resolveDeploymentMode,
  type X402Network,
} from './networks';

/**
 * How the gateway authenticates to a remote facilitator.
 *
 * - `none`: send no credential; use it when the facilitator accepts
 *   anonymous requests.
 * - `bearer`: send a static token; no extra peer package is needed.
 * - `cdp`: Coinbase Developer Platform. The gateway signs a fresh JWT per
 *   request with the API key; no extra peer package is needed.
 *
 * Any other auth type is refused at config load.
 */
export type FacilitatorAuth =
  | { readonly type: 'none' }
  | { readonly type: 'bearer'; readonly token: string }
  | { readonly type: 'cdp'; readonly apiKeyId: string; readonly apiKeySecret: string };

export type X402FacilitatorConfig =
  | { readonly mode: 'local'; readonly signerPrivateKey: string }
  | { readonly mode: 'remote'; readonly url: string; readonly auth: FacilitatorAuth };

export interface X402DeploymentInput {
  readonly network: string;
  readonly payTo: string;
  readonly asset: string;
  /** EIP-712 domain of the asset, as the token itself reports it */
  readonly assetName?: string;
  readonly assetVersion?: string;
  readonly facilitator: X402FacilitatorConfig;
  /** Must be `true` before anything settles on a mainnet */
  readonly allowMainnet?: boolean;
  /**
   * Must be `true` on mainnet when facilitator auth is `none`. A separate
   * decision from `allowMainnet`: it accepts settling without an account at
   * the facilitator, under its anonymous-access limits.
   */
  readonly allowUnauthenticatedFacilitator?: boolean;
  /**
   * Allow other tokens on built-in EVM networks with explicit metadata.
   * MPP config leaves this unset; Solana and NEAR still require USDC.
   */
  readonly allowOtherEvmToken?: boolean;
  /** Error-path prefix, `payments.x402` by default */
  readonly configPath?: string;
  /** Settlement-recipient field named in errors, `payTo` by default */
  readonly payToField?: string;
  /** EVM networks declared under `payments.x402.networks` */
  readonly customNetworks?: CustomNetworks;
}

export interface X402Deployment {
  readonly profile: X402Network;
  readonly mode: DeploymentMode;
}

const BASE_SEPOLIA = 'eip155:84532';

function invalid(message: string, path: string): CommerceError {
  return new CommerceError('CONFIG_INVALID', message, { details: { path } });
}

/**
 * Resolves the deployment and refuses the combinations that could move real
 * money by accident. The network must resolve first; the other checks are
 * independent.
 */
export function resolveX402Deployment(input: X402DeploymentInput): X402Deployment {
  const at = input.configPath ?? 'payments.x402';
  const payTo = input.payToField ?? 'payTo';
  const profile = requireX402Network(input.network, `${at}.network`, input.customNetworks);
  const mode = resolveDeploymentMode(profile);

  // Local mode keeps a gas-paying key in the gateway process. A compromise
  // could expose that key, so mainnet requires a remote facilitator.
  if (profile.kind === 'mainnet' && input.facilitator.mode === 'local') {
    throw invalid(
      `${at}: network "${profile.id}" (${profile.displayName}) is a mainnet and cannot be served by facilitator.mode "local". A mainnet deployment must settle through a remote facilitator.`,
      `${at}.facilitator.mode`,
    );
  }
  // The in-process facilitator signs with a client built for the Anvil chain
  // id, so on any other chain every settlement would fail
  if (input.facilitator.mode === 'local' && mode !== 'local') {
    throw invalid(
      profile.id === BASE_SEPOLIA
        ? `${at}: the local Anvil chain is eip155:${LOCAL_CHAIN_ID}, Anvil's default chain id; "${BASE_SEPOLIA}" is public Base Sepolia. Set ${at}.network to eip155:${LOCAL_CHAIN_ID}, start Anvil with its default chain id and redeploy the local contracts (npm run chain:start, npm run chain:deploy).`
        : `${at}: facilitator.mode "local" serves the local Anvil chain (eip155:${LOCAL_CHAIN_ID}) only, not "${profile.id}" (${profile.displayName}). Use a remote facilitator.`,
      `${at}.facilitator.mode`,
    );
  }

  if (mode === 'mainnet' && input.allowMainnet !== true) {
    throw invalid(
      `${at}: network "${profile.id}" (${profile.displayName}) settles real funds. Set ${at}.allowMainnet: true to acknowledge this explicitly - it is never the default.`,
      `${at}.allowMainnet`,
    );
  }

  if (input.facilitator.mode === 'remote') {
    assertFacilitatorUrlIsSafe(input.facilitator.url, mode, at);
    // CDP JWTs bind requests to CDP's host and route, so reject other URLs
    if (input.facilitator.auth.type === 'cdp' && !isCdpFacilitatorUrl(input.facilitator.url)) {
      throw invalid(
        `${at}: facilitator.auth.type "cdp" signs requests for ${CDP_FACILITATOR_URL} only, so facilitator ${describeOrigin(input.facilitator.url)} cannot accept its credential. Set facilitator.url to ${CDP_FACILITATOR_URL}, or use auth.type "bearer" or "none".`,
        `${at}.facilitator.url`,
      );
    }
    // The authorization fixes recipient, amount and chain, so a facilitator
    // cannot redirect funds. A credential adds an account: rate limits, terms
    // and support. On mainnet, going without one is an explicit choice.
    if (
      mode === 'mainnet' &&
      input.facilitator.auth.type === 'none' &&
      input.allowUnauthenticatedFacilitator !== true
    ) {
      throw invalid(
        `${at}: no credential is configured for facilitator ${describeOrigin(input.facilitator.url)} on mainnet. Set ${at}.allowUnauthenticatedFacilitator: true to accept anonymous access and the facilitator's limits, or configure facilitator.auth.`,
        `${at}.allowUnauthenticatedFacilitator`,
      );
    }
    // A blank credential reaches the facilitator as "unauthenticated" and fails
    // every payment after the buyer signed. `${VAR:- }` resolving to whitespace
    // is the usual cause.
    for (const [field, value] of credentialFields(input.facilitator.auth)) {
      if (value.trim() === '') {
        throw invalid(
          `${at}: facilitator.auth.type is "${input.facilitator.auth.type}" but ${field} is empty. An empty credential is refused rather than sent.`,
          `${at}.facilitator.auth.${field}`,
        );
      }
    }
  }

  // The config loader's address check refuses this too; repeated here for a
  // library consumer who calls `createX402PaymentProvider` without it
  if (isBurnAddress(profile, input.payTo)) {
    throw invalid(
      `${at}: "${payTo}" is the zero address. Every payment settled there is destroyed.`,
      `${at}.${payTo}`,
    );
  }

  // Anyone can spend from a well-known Anvil address. `dev-key-guard` refuses
  // one behind a public RPC; this refuses one on any non-local deployment,
  // whose RPC host says nothing about where a remote facilitator settles.
  if (mode !== 'local' && isWellKnownDevAddress(input.payTo)) {
    throw invalid(
      `${at}: "${payTo}" (${input.payTo}) is a well-known Anvil development address and this is a ${mode} deployment. Anyone can spend what settles there. Set ${payTo} to your own merchant wallet.`,
      `${at}.${payTo}`,
    );
  }

  // Public built-ins require USDC unless the caller allows another EVM token.
  // Local and declared networks have no default asset.
  const canonical = profile.canonicalAsset;
  if (canonical) {
    if (!sameAddress(profile, input.asset, canonical.address)) {
      if (input.allowOtherEvmToken !== true || profile.family !== 'evm') {
        const rule =
          input.allowOtherEvmToken === true
            ? `Only an EVM network accepts another token; ${profile.displayName} settles only in its ${canonical.symbol}.`
            : `A built-in network settles only in its ${canonical.symbol}.`;
        throw invalid(
          `${at}: asset ${input.asset} is not ${canonical.symbol} on ${profile.displayName} (expected ${canonical.address}). ${rule}`,
          `${at}.asset`,
        );
      }
    } else {
      // Catch USDC domain mismatches before accepting payments; a wrong name
      // can fail with `invalid_exact_evm_token_name_mismatch`
      const domain = 'name' in canonical ? canonical : undefined;
      if (domain && input.assetName !== undefined && input.assetName !== domain.name) {
        throw invalid(
          `${at}: assetName "${input.assetName}" is not the EIP-712 domain name ${canonical.symbol} reports on ${profile.displayName} (expected "${domain.name}"). Every payment would be refused after the buyer signed.`,
          `${at}.assetName`,
        );
      }
      if (domain && input.assetVersion !== undefined && input.assetVersion !== domain.version) {
        throw invalid(
          `${at}: assetVersion "${input.assetVersion}" is not the EIP-712 domain version ${canonical.symbol} reports on ${profile.displayName} (expected "${domain.version}").`,
          `${at}.assetVersion`,
        );
      }
    }
  }

  return { profile, mode };
}

/**
 * Return the first problem with a facilitator or scoring URL, or `undefined`
 * if it passes these checks. Plain HTTP exposes payment authorizations and
 * lets intermediaries alter responses. Allow it only off mainnet and for
 * hostnames that look local or private. Reject queries and fragments because
 * both clients append routes to the base URL.
 */
export function unsafeServiceUrl(
  url: string,
  mode: DeploymentMode,
): 'unparseable' | 'query' | 'scheme' | 'plain-http' | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'unparseable';
  }
  // Check the original URL to catch empty queries and fragments too
  if (/[?#]/.test(url)) return 'query';
  if (parsed.protocol === 'https:') return undefined;
  if (parsed.protocol !== 'http:') return 'scheme';
  return mode !== 'mainnet' && isLikelyLocalOrPrivateHost(parsed.hostname)
    ? undefined
    : 'plain-http';
}

function assertFacilitatorUrlIsSafe(url: string, mode: DeploymentMode, at: string): void {
  const problem = unsafeServiceUrl(url, mode);
  if (problem === undefined) return;
  if (problem === 'unparseable') {
    throw new CommerceError('CONFIG_INVALID', `${at}: facilitator.url is not a valid URL`, {
      details: { path: `${at}.facilitator.url` },
    });
  }
  // The origin, never the whole URL: the path can carry a tenant or an API
  // key, and this message reaches `validate`, `doctor`, startup output and CI logs
  const origin = describeOrigin(url);
  const messages = {
    query: `${at}: facilitator ${origin} has a query string or fragment in facilitator.url. The x402 client appends its routes to the URL, so they would land inside it. Remove it; send a credential with facilitator.auth instead.`,
    scheme: `${at}: facilitator ${origin} must be reached over https (or http on a local/private host); got "${new URL(url).protocol}//"`,
    'plain-http': `${at}: facilitator ${origin} is reached over plain HTTP. Payment authorizations and settlement results would travel unencrypted. Use https, or point at a local/private host on a non-mainnet deployment.`,
  };
  throw invalid(messages[problem], `${at}.facilitator.url`);
}

/** The facilitator URL that `auth.type: cdp` signs its JWTs for */
export const CDP_FACILITATOR_URL = 'https://api.cdp.coinbase.com/platform/v2/x402';

// The SDK client strips trailing slashes before appending its route
function isCdpFacilitatorUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const expected = new URL(CDP_FACILITATOR_URL);
    return (
      parsed.origin === expected.origin && parsed.pathname.replace(/\/+$/, '') === expected.pathname
    );
  } catch {
    return false;
  }
}

// Origin only: a facilitator URL can carry a tenant path or an API key
function describeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '[unparseable facilitator.url]';
  }
}

// The secret-bearing fields of an auth block, for emptiness checks only. Never logged
function credentialFields(auth: FacilitatorAuth): readonly (readonly [string, string])[] {
  switch (auth.type) {
    case 'bearer':
      return [['token', auth.token]];
    case 'cdp':
      return [
        ['apiKeyId', auth.apiKeyId],
        ['apiKeySecret', auth.apiKeySecret],
      ];
    default:
      return [];
  }
}
