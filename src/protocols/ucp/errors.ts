/** Response to return without forwarding the request to the merchant */
export interface UcpRefusal {
  readonly ok: false;
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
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
