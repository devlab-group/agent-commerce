/**
 * Check the API key before reading `UCP-Agent`. The profile URL in that
 * header must be registered to the platform that owns the key.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { bearerToken, createTokenCheck } from '../http';
import { type UcpRefusal, ucpRefusal } from './errors';
import { invalid, isLoopbackUrl, isUcpUrl } from './profile';

export interface UcpPlatform {
  /** Merchant-assigned platform ID for scoping idempotency claims */
  readonly id: string;
  /** Never log, echo or publish this key */
  readonly apiKey: string;
  /** Register every profile URL the platform uses. Put its primary URL first */
  readonly profiles: readonly string[];
}

/** Platform identity and profile selection for an authenticated request */
export interface UcpCaller {
  readonly ok: true;
  readonly platformId: string;
  /** Registered URL from `UCP-Agent` to use for capability negotiation */
  readonly profileUrl: string;
  /** The first registered URL identifies the platform to the merchant across requests */
  readonly identityUrl: string;
}

export type UcpPlatformCheck = (headers: IncomingHttpHeaders) => UcpCaller | UcpRefusal;

const UNAUTHORIZED = ucpRefusal(
  401,
  'unauthorized',
  'A valid API key is required, as "Authorization: Bearer <key>" or "X-API-Key".',
  { 'www-authenticate': 'Bearer realm="ucp"' },
);
const INVALID_PROFILE_URL = ucpRefusal(
  400,
  'invalid_profile_url',
  'The UCP-Agent header must name the platform profile, as profile="https://...".',
);
const PROFILE_NOT_TRUSTED = ucpRefusal(
  403,
  'profile_not_trusted',
  'The profile in UCP-Agent is not registered for this API key.',
);

/**
 * Throws `CONFIG_INVALID` for invalid registrations, including duplicate IDs,
 * API keys or normalized profile URLs. With an empty list, the returned
 * function rejects every request.
 */
export function createPlatformCheck(
  platforms: readonly UcpPlatform[],
  publicBaseUrl: string,
): UcpPlatformCheck {
  const allowLoopbackHttp = isLoopbackUrl(publicBaseUrl);
  assertPlatforms(platforms, allowLoopbackHttp);
  const entries = platforms.map(({ id, apiKey, profiles }) => ({
    id,
    holdsKey: createTokenCheck(apiKey),
    profiles: profiles.map((profile) => new URL(profile).href),
  }));

  return (headers) => {
    const apiKey = presentedKey(headers);
    if (apiKey === undefined) return UNAUTHORIZED;
    // Check every key so the match's position doesn't affect the comparison count
    const [platform] = entries.filter((entry) => entry.holdsKey(apiKey));
    if (platform === undefined) return UNAUTHORIZED;

    const claimed = claimedProfile(headers['ucp-agent']);
    if (claimed === undefined || !isUcpUrl(claimed, allowLoopbackHttp)) return INVALID_PROFILE_URL;
    const profileUrl = new URL(claimed).href;
    const [identityUrl] = platform.profiles;
    if (identityUrl === undefined || !platform.profiles.includes(profileUrl)) {
      return PROFILE_NOT_TRUSTED;
    }
    return { ok: true, platformId: platform.id, profileUrl, identityUrl };
  };
}

// Treat conflicting credentials as a missing key
function presentedKey(headers: IncomingHttpHeaders): string | undefined {
  const bearer = bearerToken(headers.authorization);
  const header = headers['x-api-key'];
  const apiKey = typeof header === 'string' && header !== '' ? header : undefined;
  if (bearer !== undefined && apiKey !== undefined && bearer !== apiKey) return undefined;
  return bearer ?? apiKey;
}

/**
 * Take the last matching `profile="..."` member of the `UCP-Agent` dictionary
 * (RFC 8941). The opening quote must be literal. Inside another member's
 * quoted string it would be escaped.
 */
function claimedProfile(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined;
  return [...header.matchAll(/(?:^|,)[ \t]*profile="([^"\\]*)"/g)].at(-1)?.[1];
}

function assertPlatforms(platforms: readonly UcpPlatform[], allowLoopbackHttp: boolean): void {
  const ids = new Set<string>();
  const keys = new Set<string>();
  const urls = new Set<string>();
  for (const [index, { id, apiKey, profiles }] of platforms.entries()) {
    const at = `platforms[${index}]`;
    if (!/^[A-Za-z0-9._-]+$/.test(id)) {
      throw invalid(`${at}.id`, 'may hold only letters, digits, ".", "_" and "-"');
    }
    if (ids.has(id)) throw invalid(`${at}.id`, 'repeats the id of an earlier platform');
    // Require visible ASCII so header parsing can't trim whitespace from the key
    if (!/^[\x21-\x7e]+$/.test(apiKey)) {
      throw invalid(`${at}.apiKey`, 'must be printable ASCII without spaces, and not empty');
    }
    if (keys.has(apiKey)) throw invalid(`${at}.apiKey`, 'repeats the key of an earlier platform');
    if (profiles.length === 0) throw invalid(`${at}.profiles`, 'needs at least one profile URL');
    ids.add(id);
    keys.add(apiKey);

    for (const [position, profile] of profiles.entries()) {
      const path = `${at}.profiles[${position}]`;
      if (!isUcpUrl(profile, allowLoopbackHttp)) {
        throw invalid(
          path,
          'must be an https:// URL, or http:// on loopback when merchant.publicBaseUrl is too',
        );
      }
      const { username, password, hash, href } = new URL(profile);
      if (username !== '' || password !== '' || hash !== '') {
        throw invalid(path, 'must not carry credentials or a fragment');
      }
      if (urls.has(href)) throw invalid(path, 'is already registered');
      urls.add(href);
    }
  }
}
