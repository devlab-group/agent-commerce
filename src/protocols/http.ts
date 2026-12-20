// HTTP helpers shared by the A2A and ACP adapters and the gateway's admin-token gate
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const BEARER_PREFIX = /^Bearer +/i;

/**
 * Builds a check of an `Authorization: Bearer <token>` header against a fixed
 * token. The scheme is case-insensitive (RFC 9110). Both sides are compared as
 * SHA-256 digests, because `timingSafeEqual` throws on a length mismatch and
 * would reveal the token's length; the expected digest is computed once here.
 */
export function createBearerCheck(expectedToken: string): (header: string | undefined) => boolean {
  const expected = sha256(expectedToken);
  return (header) => {
    if (header === undefined || !BEARER_PREFIX.test(header)) return false;
    const presented = header.replace(BEARER_PREFIX, '');
    return presented.length > 0 && timingSafeEqual(sha256(presented), expected);
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** A tagged result, so no body text can be mistaken for a failure */
export type BodyRead =
  | { readonly kind: 'ok'; readonly text: string }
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
  return { kind: 'ok', text: Buffer.concat(chunks).toString('utf8') };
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
