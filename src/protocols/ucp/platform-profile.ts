/**
 * Fetches and caches registered platform profiles. UCP's `overview.md`
 * describes the HTTPS, redirect and address rules under "Fetching".
 *
 * Node's HTTP clients let us check DNS results as the connection opens
 * without adding a custom `undici` dispatcher for `fetch`.
 */
import { type LookupAddress, type LookupAllOptions, lookup } from 'node:dns';
import { once } from 'node:events';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { Clock, Logger } from '../../core';
import { toLogInfo } from '../../core/errors';
import { isRecord } from '../../core/is-record';
import { UCP_SPEC_VERSION } from './constants';
import { type UcpRefusal, ucpRefusal } from './errors';
import { isLoopbackUrl, type UcpProfile } from './profile';
import { validateUcpDocument } from './validation';

// One deadline covers DNS, connection setup and the entire response body
const FETCH_TIMEOUT_MS = 5_000;
// UCP recommends a limit of at least 128 KiB. The largest Google profile
// seen during development was about 9 KB.
const MAX_PROFILE_BYTES = 256 * 1024;
// UCP recommends caching for at least a minute. The one-hour cap limits
// how long we rely on a capability after a platform withdraws it.
const MIN_CACHE_SECONDS = 60;
const MAX_CACHE_SECONDS = 3_600;

export type UcpPlatformProfile = { readonly ok: true; readonly profile: UcpProfile } | UcpRefusal;

type Resolve = (
  hostname: string,
  options: LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

export interface PlatformProfilesOptions {
  readonly publicBaseUrl: string;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Override `dns.lookup` to control DNS answers in tests */
  readonly resolve?: Resolve;
}

const INVALID_PROFILE_URL = ucpRefusal(
  400,
  'invalid_profile_url',
  'The platform profile URL does not resolve to a public address.',
);
const PROFILE_UNREACHABLE = ucpRefusal(
  424,
  'profile_unreachable',
  'The platform profile could not be fetched.',
);

/**
 * Use `createPlatformCheck` to authorize requests. Pass only the approved
 * `profileUrl` to this loader. The cache keeps one entry per URL, so the
 * registration list is its only size limit.
 */
export function createPlatformProfiles(
  options: PlatformProfilesOptions,
): (profileUrl: string) => Promise<UcpPlatformProfile> {
  const { clock, logger } = options;
  // UCP permits loopback for local development on the same interface.
  // Use the gateway's public base URL to decide whether to allow it.
  const allowLoopback = isLoopbackUrl(options.publicBaseUrl);
  const cache = new Map<string, { readonly profile: UcpProfile; readonly expiresAt: number }>();
  const fetching = new Map<string, Promise<UcpPlatformProfile>>();

  const load = async (profileUrl: string): Promise<UcpPlatformProfile> => {
    let download: Download;
    try {
      download = await fetchText(new URL(profileUrl), options.resolve ?? lookup, allowLoopback);
    } catch (error) {
      logger.warn(
        { profileUrl, err: toLogInfo(error) },
        'ucp adapter: platform profile not fetched',
      );
      const unresolvable =
        error instanceof SpecialUseAddressError ||
        (error as NodeJS.ErrnoException).code === 'ENOTFOUND';
      return unresolvable ? INVALID_PROFILE_URL : PROFILE_UNREACHABLE;
    }
    const parsed = parseProfile(download.text);
    if (!parsed.ok) {
      logger.warn({ profileUrl, ...parsed.body }, 'ucp adapter: platform profile refused');
      return parsed;
    }
    const seconds = Math.min(Math.max(download.maxAge, MIN_CACHE_SECONDS), MAX_CACHE_SECONDS);
    cache.set(profileUrl, {
      profile: parsed.profile,
      expiresAt: clock.monotonicMs() + seconds * 1_000,
    });
    return parsed;
  };

  return async (profileUrl) => {
    const cached = cache.get(profileUrl);
    if (cached !== undefined && clock.monotonicMs() < cached.expiresAt) {
      return { ok: true, profile: cached.profile };
    }
    // Concurrent requests for the same URL share one fetch. Never serve
    // expired profiles or cache failures. The next request retries.
    const pending =
      fetching.get(profileUrl) ??
      load(profileUrl).finally(() => {
        fetching.delete(profileUrl);
      });
    fetching.set(profileUrl, pending);
    return pending;
  };
}

function parseProfile(text: string): UcpPlatformProfile {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return ucpRefusal(422, 'profile_malformed', 'The platform profile is not valid JSON.');
  }
  // A different dated version may use a different schema. Keep just the
  // version so negotiation can return `version_unsupported` without validating
  // the document against the wrong schema.
  const version = isRecord(document) && isRecord(document['ucp']) && document['ucp']['version'];
  if (
    typeof version === 'string' &&
    version !== UCP_SPEC_VERSION &&
    /^\d{4}-\d{2}-\d{2}$/.test(version)
  ) {
    return { ok: true, profile: { ucp: { version, services: {}, payment_handlers: {} } } };
  }
  const failure = validateUcpDocument('platformProfile', document);
  if (failure !== undefined) {
    return ucpRefusal(
      422,
      'profile_malformed',
      `The platform profile does not conform to UCP ${UCP_SPEC_VERSION} at "${failure.path ?? '$'}" (${failure.code}).`,
    );
  }
  return { ok: true, profile: document as UcpProfile };
}

interface Download {
  readonly text: string;
  /** `Cache-Control` max-age in seconds, or 0 if no value matched */
  readonly maxAge: number;
}

// Require a 2xx response within the time and size limits. Never follow redirects
async function fetchText(url: URL, resolve: Resolve, allowLoopback: boolean): Promise<Download> {
  // Node skips DNS for IP literals. Strip IPv6 brackets and check the address here
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0 && !isAllowedAddress(host, allowLoopback)) {
    throw new SpecialUseAddressError(host);
  }

  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
    // Open a fresh connection so each fetch checks the destination address.
    // This also bypasses environment proxies that would resolve the host themselves.
    agent: false,
    lookup: checkedLookup(resolve, allowLoopback),
    signal,
    headers: {
      accept: 'application/json',
      'accept-encoding': 'identity',
      'user-agent': 'agent-commerce',
    },
  });
  // A connection can fail after the headers arrive. Keep an explicit listener
  // for late `error` events, which could otherwise terminate the process.
  // The listener Node adds for `signal` is an implementation detail.
  request.on('error', () => {});
  request.end();
  // Apply the deadline here too. After an unexpected HTTP 101, Node can close
  // the socket without emitting `response` or `error`.
  const [response] = (await once(request, 'response', { signal })) as [IncomingMessage];

  try {
    const status = response.statusCode ?? 0;
    if (status < 200 || status > 299) throw new Error(`the server answered ${status}`);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response) {
      total += (chunk as Buffer).length;
      if (total > MAX_PROFILE_BYTES) throw new Error(`more than ${MAX_PROFILE_BYTES} bytes`);
      chunks.push(chunk as Buffer);
    }
    const maxAge = /(?:^|[,\s])max-age=(\d+)/i.exec(response.headers['cache-control'] ?? '');
    return { text: Buffer.concat(chunks).toString('utf8'), maxAge: Number(maxAge?.[1] ?? 0) };
  } finally {
    request.destroy();
  }
}

class SpecialUseAddressError extends Error {
  constructor(host: string) {
    super(`${host} is, or resolves to, a special-use address`);
  }
}

/**
 * Check the DNS answers used for the connection. A separate lookup could
 * return different addresses. Reject the host if any address is disallowed,
 * even when Node requests just one.
 */
function checkedLookup(resolve: Resolve, allowLoopback: boolean): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, []);
      const refused = addresses.some(({ address }) => !isAllowedAddress(address, allowLoopback));
      const [first] = addresses;
      if (refused || first === undefined) return callback(new SpecialUseAddressError(hostname), []);
      if (options.all === true) return callback(null, addresses);
      return callback(null, first.address, first.family);
    });
  };
}

// Block ranges based on IANA's special-purpose registries (RFC 6890), plus multicast
const SPECIAL_USE = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  SPECIAL_USE.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  SPECIAL_USE.addSubnet(network, prefix, 'ipv6');
}

// Restrict public IPv6 destinations to 2000::/3. This excludes loopback,
// unique local, link-local and IPv4-mapped addresses.
// IPv6-only hosts using DNS64 may need the NAT64 prefix 64:ff9b::/96.
// Check the embedded IPv4 address before allowing that prefix.
const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet('2000::', 3, 'ipv6');

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

export function isAllowedAddress(address: string, allowLoopback: boolean): boolean {
  const version = isIP(address);
  const type = version === 6 ? 'ipv6' : 'ipv4';
  if (allowLoopback && LOOPBACK.check(address, type)) return true;
  return !SPECIAL_USE.check(address, type) && (version === 4 || GLOBAL_IPV6.check(address, type));
}
