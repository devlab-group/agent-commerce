/**
 * The five stable checkout routes, matched against the adapter's mount.
 *
 * The route table is closed: anything else under the mount is a 404, so a
 * client cannot discover an unimplemented ACP service by probing paths.
 */
import { routeSegments } from '../http';
import type { AcpCheckoutOperation } from './constants';

const COLLECTION = 'checkout_sessions';

export interface AcpRouteMatch {
  readonly operation: AcpCheckoutOperation;
  /**
   * The concrete endpoint path, rebuilt from the matched segments rather than
   * taken from the raw URL: it scopes idempotency keys, so it must be one
   * canonical string per endpoint and never carry a query string or an
   * alternative encoding of the same path
   */
  readonly path: string;
  /** Absent only for `createCheckoutSession` */
  readonly sessionId?: string;
  /** POST routes carry an ACP request document; the GET route carries none */
  readonly acceptsBody: boolean;
}

export type AcpRouteResult =
  | { readonly kind: 'match'; readonly route: AcpRouteMatch }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'method-not-allowed'; readonly allow: readonly string[] };

/**
 * Matches `method` + `url` against the checkout routes below `mountPath`.
 * Pass the raw request URL so `routeSegments` can decode each segment separately.
 */
export function matchAcpRoute(
  method: string | undefined,
  url: string | undefined,
  mountPath: string,
): AcpRouteResult {
  const segments = routeSegments(url, mountPath);
  if (segments === undefined || segments[0] !== COLLECTION) return { kind: 'not-found' };

  const verb = (method ?? '').toUpperCase();

  // POST /checkout_sessions
  if (segments.length === 1) {
    if (verb !== 'POST') return { kind: 'method-not-allowed', allow: ['POST'] };
    return {
      kind: 'match',
      route: {
        operation: 'createCheckoutSession',
        path: endpointPath(mountPath, segments),
        acceptsBody: true,
      },
    };
  }

  const sessionId = segments[1];
  if (sessionId === undefined) return { kind: 'not-found' };

  // GET|POST /checkout_sessions/{id}
  if (segments.length === 2) {
    if (verb === 'GET') {
      return {
        kind: 'match',
        route: {
          operation: 'getCheckoutSession',
          path: endpointPath(mountPath, segments),
          sessionId,
          acceptsBody: false,
        },
      };
    }
    if (verb === 'POST') {
      return {
        kind: 'match',
        route: {
          operation: 'updateCheckoutSession',
          path: endpointPath(mountPath, segments),
          sessionId,
          acceptsBody: true,
        },
      };
    }
    return { kind: 'method-not-allowed', allow: ['GET', 'POST'] };
  }

  // POST /checkout_sessions/{id}/{complete|cancel}
  if (segments.length === 3) {
    const operation =
      segments[2] === 'complete'
        ? 'completeCheckoutSession'
        : segments[2] === 'cancel'
          ? 'cancelCheckoutSession'
          : undefined;
    if (operation === undefined) return { kind: 'not-found' };
    if (verb !== 'POST') return { kind: 'method-not-allowed', allow: ['POST'] };
    return {
      kind: 'match',
      route: { operation, path: endpointPath(mountPath, segments), sessionId, acceptsBody: true },
    };
  }

  return { kind: 'not-found' };
}

// Re-encode each segment so `/` inside a session id cannot become a route
// separator or a distinct idempotency scope
function endpointPath(mountPath: string, segments: readonly string[]): string {
  return `${mountPath.replace(/\/+$/, '')}/${segments.map(encodeURIComponent).join('/')}`;
}
