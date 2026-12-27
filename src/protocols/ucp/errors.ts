/** UCP response before the adapter adds HTTP headers such as `Content-Type` */
export interface UcpAnswer {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Response to return without forwarding the request to the merchant */
export interface UcpRefusal extends UcpAnswer {
  readonly ok: false;
  readonly body: Readonly<Record<string, unknown>>;
}

/**
 * Builds the REST error response described in UCP's `overview.md`.
 * Unauthenticated callers can see `content`. Never include API keys,
 * header values or network error details.
 */
export function ucpRefusal(
  status: number,
  code: string,
  content: string,
  headers?: Readonly<Record<string, string>>,
): UcpRefusal {
  return {
    ok: false,
    status,
    body: { code, content },
    ...(headers !== undefined ? { headers } : {}),
  };
}

/** Returns a 503 with `Retry-After`, as UCP recommends for 429 and 503 responses */
export function ucpUnavailable(
  content: string,
  retryAfterSeconds: number,
  code = 'service_unavailable',
): UcpRefusal {
  return ucpRefusal(503, code, content, { 'retry-after': String(retryAfterSeconds) });
}
