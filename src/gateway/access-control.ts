/**
 * Two `onRequest` hooks with separate jobs:
 * - `buildAccessControlHook`, registered once on the server: the DNS-rebinding
 * Host check, skipped by GET and HEAD requests to `/health`, and allowlisted CORS.
 * - `buildOperatorTokenHook` enforces `server.adminToken` on operator routes:
 * `/api/receipts`, `/api/events`, `/api/payment-attempts`, `/api/transactions`
 * and the resolve route.
 *
 * Fastify routes `/api/%72eceipts` to `/api/receipts`, while `request.url`
 * remains percent-encoded. A token gate that compares only raw paths could
 * miss that request. Neither hook compares `request.url`: operator routes
 * register their own token hook, and the `/health` exemption checks the
 * matched route's pattern and method in `request.routeOptions`.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AUTHORIZATION_HEADER, PAYMENT_HEADER } from '../core';
import { AUTHORIZATION_RECEIPT_HEADER } from '../core/domain/wire';
import { createBearerCheck } from '../protocols/http';

/** Health route path; GET and HEAD requests skip the Host check */
export const HEALTH_PATH = '/health';

const CORS_METHODS = 'GET,POST,OPTIONS';
// Allow payment and protocol headers in browser preflights. The gateway does
// not verify ACP `signature` or `timestamp`. x402 fetch and axios clients also
// send `access-control-expose-headers` on paid retries.
const CORS_HEADERS = [
  'content-type',
  PAYMENT_HEADER,
  'accept-payment',
  AUTHORIZATION_HEADER,
  'x-request-id',
  'authorization',
  'mcp-protocol-version',
  'mcp-method',
  'mcp-name',
  'a2a-version',
  'a2a-extensions',
  'x-a2a-extensions',
  'api-version',
  'idempotency-key',
  'request-id',
  'signature',
  'timestamp',
  'access-control-expose-headers',
].join(',');
// Let cross-origin browser code read payment challenges and settlement results,
// A2A extension echoes, and ACP correlation and replay headers
const CORS_EXPOSED_HEADERS = [
  'payment-required',
  'payment-response',
  'www-authenticate',
  'payment-receipt',
  'idempotency-key',
  'request-id',
  'idempotent-replayed',
  'retry-after',
  'a2a-extensions',
  'x-a2a-extensions',
  AUTHORIZATION_RECEIPT_HEADER,
].join(',');

export interface AccessControlOptions {
  readonly publicBaseUrl: string;
  readonly allowedOrigins: readonly string[];
}

export function buildAccessControlHook(
  options: AccessControlOptions,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  // Matched case-insensitively, like Host, so a mis-cased allowedOrigins entry
  // does not lock out the dashboard. The response echoes the browser's Origin
  // verbatim, because CORS compares it byte for byte.
  const allowedOrigins = new Set(options.allowedOrigins.map((origin) => origin.toLowerCase()));
  const publicHostname = hostnameOf(options.publicBaseUrl);

  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    // 1. Let GET and HEAD /health probes use a container address; the handler
    // returns a constant response. Fastify rejects duplicate GET /health routes,
    // while adapter POST /health routes still require an allowed Host.
    const route = request.routeOptions;
    const isHealthProbe =
      route.url === HEALTH_PATH && (route.method === 'GET' || route.method === 'HEAD');
    if (!isHealthProbe && !isAllowedHost(request.headers.host, publicHostname)) {
      reply.status(403).send({ status: 'error', code: 'FORBIDDEN', message: 'Host not allowed' });
      return;
    }

    // 2. CORS, only for requests carrying an Origin. Agents and MCP clients
    // normally send none and get no CORS headers.
    const origin = request.headers.origin;
    if (origin !== undefined) {
      if (!allowedOrigins.has(origin.toLowerCase())) {
        reply
          .status(403)
          .send({ status: 'error', code: 'FORBIDDEN', message: 'Origin not allowed' });
        return;
      }
      reply.header('access-control-allow-origin', origin);
      reply.header('access-control-allow-methods', CORS_METHODS);
      reply.header('access-control-allow-headers', CORS_HEADERS);
      reply.header('access-control-expose-headers', CORS_EXPOSED_HEADERS);
      reply.header('vary', 'Origin');
      if (request.method === 'OPTIONS') {
        // A preflight carries no credentials, so it is answered here, before
        // any per-route token gate
        reply.status(204).send();
      }
    }
  };
}

/**
 * Per-route `server.adminToken` gate, registered on each operator route's own
 * definition. With no token configured every request gets a 404, as if the
 * route did not exist; a missing or wrong token gets a 401.
 *
 * Header only: a token in a query string leaks through Referer, history and
 * proxy logs.
 */
export function buildOperatorTokenHook(
  adminToken: string | undefined,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  const isValidAdminToken = adminToken ? createBearerCheck(adminToken) : undefined;
  // async: Fastify waits for a `done` callback from a hook that returns no
  // Promise, and this one takes none
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (isValidAdminToken === undefined) {
      reply.status(404).send();
      return;
    }
    if (!isValidAdminToken(request.headers.authorization)) {
      reply
        .status(401)
        .send({ status: 'error', code: 'UNAUTHORIZED', message: 'Admin token required' });
    }
  };
}

// `new URL()` strips the port and parses IPv6 bracket notation
function hostnameOf(value: string): string {
  try {
    const hostname = new URL(
      value.includes('://') ? value : `http://${value}`,
    ).hostname.toLowerCase();
    // URL#hostname keeps the brackets on an IPv6 literal ("[::1]"); strip them
    // so it compares equal to the plain "::1" form
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  } catch {
    return '';
  }
}

// Loopback names are always accepted, whatever publicBaseUrl says. A
// DNS-rebinding page sends its own hostname as Host, never one of these, and
// local setups often bind 127.0.0.1 while publicBaseUrl says localhost.
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

function isAllowedHost(hostHeader: string | undefined, publicHostname: string): boolean {
  if (!hostHeader) return false;
  const hostname = hostnameOf(hostHeader);
  return hostname !== '' && (hostname === publicHostname || LOOPBACK_HOSTNAMES.has(hostname));
}
