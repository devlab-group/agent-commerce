// Shared HTTP helpers for protocol adapters and the gateway's admin token check
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const BEARER_PREFIX = /^Bearer +/i;

/**
 * Extracts the token from `Authorization: Bearer <token>`. The scheme is
 * case-insensitive (RFC 9110). Returns `undefined` if the header or token
 * is missing or the scheme differs.
 */
export function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined || !BEARER_PREFIX.test(header)) return undefined;
  return header.replace(BEARER_PREFIX, '') || undefined;
}

/**
 * Hashes the expected token once. The returned function compares SHA-256
 * digests in constant time. Using fixed-size digests keeps `timingSafeEqual`
 * from throwing on a length mismatch and revealing the expected token's length.
 */
export function createTokenCheck(expectedToken: string): (presented: string) => boolean {
  const expected = sha256(expectedToken);
  return (presented) => timingSafeEqual(sha256(presented), expected);
}

/** Builds a check for the bearer token in an `Authorization` header */
export function createBearerCheck(expectedToken: string): (header: string | undefined) => boolean {
  const matches = createTokenCheck(expectedToken);
  return (header) => {
    const presented = bearerToken(header);
    return presented !== undefined && matches(presented);
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** A tagged result, so no body text can be mistaken for a failure */
export type BodyRead =
  | {
      readonly kind: 'ok';
      readonly text: string;
      /** Original bytes for hashing, since UTF-8 decoding can replace invalid sequences */
      readonly bytes: Buffer;
    }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'unreadable' };

/**
 * Reads the request stream the gateway leaves for the adapter and buffers
 * up to the cap.
 *
 * Discard excess bytes so Node can finish reading the body. Returning
 * mid-body destroys the request and can leave the keep-alive socket paused.
 * The reader stops when a chunk takes the body over twice the cap, which
 * bounds reads on servers without the gateway mount's socket byte limit.
 */
export async function readCappedBody(req: IncomingMessage, maxBytes: number): Promise<BodyRead> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      total += buffer.length;
      if (total <= maxBytes) chunks.push(buffer);
      else if (total > 2 * maxBytes) return { kind: 'too-large' };
    }
  } catch {
    return { kind: 'unreadable' };
  }
  if (total > maxBytes) return { kind: 'too-large' };
  const bytes = Buffer.concat(chunks);
  return { kind: 'ok', text: bytes.toString('utf8'), bytes };
}

/** Matches `application/json` and media types ending in `+json`, ignoring parameters */
export function isJsonMediaType(contentType: string): boolean {
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase();
  return mediaType === 'application/json' || mediaType?.endsWith('+json') === true;
}

// Limit each segment before decoding to bound the length of IDs in the path
const MAX_SEGMENT_LENGTH = 512;

/**
 * Returns the nonempty path segments below the mount, decoded one at a time.
 * Splitting Node's raw path first keeps encoded slashes (`%2F`) inside IDs
 * such as `gid://shop/Checkout/1`.
 *
 * Returns `undefined` for a missing URL or a path outside the mount. It also
 * rejects segments longer than 512 characters before decoding, malformed
 * encodings and decoded ASCII control characters.
 */
export function routeSegments(
  url: string | undefined,
  mountPath: string,
): readonly string[] | undefined {
  if (url === undefined) return undefined;
  const path = url.split('?')[0]?.split('#')[0] ?? '';
  const base = mountPath.replace(/\/+$/, '');
  if (path !== base && !path.startsWith(`${base}/`)) return undefined;

  const segments: string[] = [];
  for (const raw of path.slice(base.length).split('/')) {
    if (raw.length === 0) continue;
    if (raw.length > MAX_SEGMENT_LENGTH) return undefined;
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (hasControlCharacter(segment)) return undefined;
    segments.push(segment);
  }
  return segments;
}

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Joins a base URL and a mount path with exactly one slash between them and
 * none at the end. Plain concatenation can yield `https://host//a2a`, which a
 * router may treat as a different path.
 */
export function joinUrl(baseUrl: string, mountPath: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${mountPath.replace(/^\/+|\/+$/g, '')}`;
}

/**
 * Join the base and mount path with `joinUrl`, then normalize with the URL
 * parser: lowercase scheme and host, no default port. x402 challenges and MCP
 * Registry listings both use this form, which makes their endpoint URL strings
 * match. Throws when the joined URL cannot be parsed.
 */
export function publicEndpointUrl(baseUrl: string, mountPath: string): string {
  return new URL(joinUrl(baseUrl, mountPath)).href;
}
