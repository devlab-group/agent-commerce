/**
 * Authenticate the platform between `matchUcpRoute` and `readUcpRequest` so
 * the adapter can reject unknown callers without buffering or parsing the body
 */
import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { CommerceResource } from '../../core';
import { isUsableIdempotencyKey, MAX_IDEMPOTENCY_KEY_LENGTH } from '../../core/idempotency-key';
import { isJsonMediaType, readCappedBody, routeSegments } from '../http';
import { UCP_EXTENSIONS, UCP_OPERATIONS, type UcpExtension, type UcpOperation } from './constants';
import { type UcpRefusal, ucpRefusal } from './errors';
import type { UcpCaller } from './platforms';
import { validateUcpCheckout } from './validation';

// Enforce the gateway's body limit even when another server hosts the adapter
const MAX_BODY_BYTES = 256 * 1024;
// UCP requires at least 128 bits of entropy. Its 22-character alphanumeric
// example sets our length threshold, but length alone can't prove randomness.
const MIN_IDEMPOTENCY_KEY_LENGTH = 22;

export const NOT_FOUND = ucpRefusal(404, 'not_found', 'No UCP operation has this path.');
export const BODY_TOO_LARGE = ucpRefusal(
  413,
  'request_too_large',
  `The request body is larger than ${MAX_BODY_BYTES} bytes.`,
);

export interface UcpRoute {
  readonly ok: true;
  readonly operation: UcpOperation;
  /** Checkout or order ID, absent only when creating a checkout */
  readonly id?: string;
  /** Canonical path relative to the mount, used to scope idempotency keys */
  readonly path: string;
}

/** Match the method and raw request URL to a UCP operation */
export function matchUcpRoute(
  method: string | undefined,
  url: string | undefined,
  mountPath: string,
): UcpRoute | UcpRefusal {
  const segments = routeSegments(url, mountPath) ?? [];
  const encoded = segments.map(encodeURIComponent);
  const template = encoded.map((segment, index) => (index === 1 ? '{id}' : segment)).join('/');
  const routes = Object.entries(UCP_OPERATIONS).filter(([, route]) => route.path === template);
  if (routes.length === 0) return NOT_FOUND;

  const operation = routes.find(([, route]) => route.method === method)?.[0];
  if (operation === undefined) {
    const allow = routes.map(([, route]) => route.method).join(', ');
    return ucpRefusal(405, 'method_not_allowed', `This path accepts ${allow}.`, { allow });
  }
  const id = segments[1];
  return {
    ok: true,
    operation: operation as UcpOperation,
    path: `/${encoded.join('/')}`,
    ...(id !== undefined ? { id } : {}),
  };
}

export interface UcpRequest {
  readonly ok: true;
  /** Unvalidated JSON, absent for reads and empty cancellation requests */
  readonly body?: unknown;
  /** Key and raw body digest for checkout changes that include `Idempotency-Key` */
  readonly idempotency?: { readonly key: string; readonly fingerprint: string };
}

/** Read the authenticated request, ignoring idempotency keys on GET */
export async function readUcpRequest(
  req: IncomingMessage,
  operation: UcpOperation,
): Promise<UcpRequest | UcpRefusal> {
  const isRead = UCP_OPERATIONS[operation].method === 'GET';
  const key = isRead ? undefined : req.headers['idempotency-key'];
  if (
    key !== undefined &&
    (typeof key !== 'string' ||
      key.length < MIN_IDEMPOTENCY_KEY_LENGTH ||
      !isUsableIdempotencyKey(key))
  ) {
    return invalidRequest(
      `Idempotency-Key must be ${MIN_IDEMPOTENCY_KEY_LENGTH} to ${MAX_IDEMPOTENCY_KEY_LENGTH} printable ASCII characters, such as a UUID.`,
    );
  }

  const read = await readCappedBody(req, MAX_BODY_BYTES);
  if (read.kind === 'too-large') return BODY_TOO_LARGE;
  if (read.kind === 'unreadable') return invalidRequest('The request body could not be read.');
  // Ignore GET bodies after enforcing the size limit. UCP examples send `{}`
  if (isRead) return { ok: true };

  let body: unknown;
  // Only cancel allows a checkout change without a JSON body
  if (read.text.trim() !== '' || operation !== 'cancelCheckout') {
    if (!isJsonMediaType(req.headers['content-type'] ?? '')) {
      return ucpRefusal(
        415,
        'unsupported_media_type',
        'The request body must be sent as application/json.',
      );
    }
    try {
      body = JSON.parse(read.text);
    } catch {
      return invalidRequest('The request body is not valid JSON.');
    }
  }
  return {
    ok: true,
    ...(body !== undefined ? { body } : {}),
    ...(key !== undefined
      ? { idempotency: { key, fingerprint: createHash('sha256').update(read.bytes).digest('hex') } }
      : {}),
  };
}

const REQUEST_SCHEMAS = {
  createCheckout: 'createRequest',
  updateCheckout: 'updateRequest',
  completeCheckout: 'completeRequest',
} as const;

export type UcpInput =
  | { readonly ok: true; readonly input: Readonly<Record<string, unknown>> }
  | UcpRefusal;

/**
 * Validate the checkout body against the negotiated schemas and build the
 * resource input. Reads and cancellations use only the ID.
 *
 * Extra fields such as `totals` pass through validation. The merchant must
 * ignore any values the platform supplies for fields the merchant controls.
 */
export function toResourceInput(
  { operation, id }: UcpRoute,
  body: unknown,
  extensions: readonly UcpExtension[],
): UcpInput {
  const path = id !== undefined ? { path: { id } } : {};
  if (!Object.hasOwn(REQUEST_SCHEMAS, operation)) return { ok: true, input: path };

  const schema = REQUEST_SCHEMAS[operation as keyof typeof REQUEST_SCHEMAS];
  const failure = validateUcpCheckout(schema, extensions, body);
  if (failure !== undefined) {
    return invalidRequest(
      `The request body is invalid at ${failure.path ?? '$'} (${failure.code}).`,
    );
  }
  return {
    ok: true,
    input: { ...path, body: withoutInactiveFields(body as Record<string, unknown>, extensions) },
  };
}

const EXTENSION_FIELDS = {
  discount: 'discounts',
  fulfillment: 'fulfillment',
} as const satisfies Record<UcpExtension, string>;

/**
 * Remove fields for extensions the parties didn't negotiate. The active
 * schemas leave those fields unchecked.
 */
export function withoutInactiveFields(
  checkout: Readonly<Record<string, unknown>>,
  extensions: readonly UcpExtension[],
): Record<string, unknown> {
  const inactive = UCP_EXTENSIONS.filter((name) => !extensions.includes(name)).map(
    (name): string => EXTENSION_FIELDS[name],
  );
  return Object.fromEntries(Object.entries(checkout).filter(([key]) => !inactive.includes(key)));
}

// Static headers could override the platform identity or send order events
// to the wrong profile's webhook
const PLATFORM_HEADERS = ['ucp-agent', 'agent-platform-profile'] as const;

/**
 * Use the first registered URL in `UCP-Agent` so ownership checks work across
 * profiles. Put the URL chosen for this request in `Agent-Platform-Profile`
 * for settings such as `webhook_url`. Only `Accept-Language` and `Request-Id`
 * can pass through from the caller.
 */
export function merchantHeaders(
  headers: IncomingHttpHeaders,
  { identityUrl, profileUrl }: Pick<UcpCaller, 'identityUrl' | 'profileUrl'>,
): Readonly<Record<string, string>> {
  const forwarded: Record<string, string> = {
    'ucp-agent': `profile="${identityUrl}"`,
    'agent-platform-profile': profileUrl,
  };
  for (const name of ['accept-language', 'request-id']) {
    const value = headers[name];
    if (typeof value === 'string' && /^[\x20-\x7e]{1,1024}$/.test(value)) forwarded[name] = value;
  }
  return forwarded;
}

/** Check whether the resource configures either platform header */
export function setsPlatformIdentity({ handler }: CommerceResource): boolean {
  const names = Object.keys(handler.headers ?? {}).map((name) => name.toLowerCase());
  return PLATFORM_HEADERS.some((name) => names.includes(name));
}

function invalidRequest(content: string): UcpRefusal {
  return ucpRefusal(400, 'invalid_request', content);
}
