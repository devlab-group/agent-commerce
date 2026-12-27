/** Target UCP specification version (YYYY-MM-DD) */
export const UCP_SPEC_VERSION = '2026-04-08';

/** UCP's standard path for the business profile */
export const UCP_WELL_KNOWN_PATH = '/.well-known/ucp';

/** UCP requires at least 24 hours of key retention and recommends 48 */
export const UCP_MIN_RETENTION_HOURS = 24;
export const UCP_DEFAULT_RETENTION_HOURS = 48;

/** Root capability required for a UCP operation */
export type UcpRoot = 'checkout' | 'order';

/** Checkout extensions a merchant can declare */
export const UCP_EXTENSIONS = ['discount', 'fulfillment'] as const;
export type UcpExtension = (typeof UCP_EXTENSIONS)[number];

/**
 * HTTP methods and paths from UCP's `rest.openapi.json`, relative to the
 * adapter mount. Each operation's `input` lists the keys its resource receives.
 * `path.id` identifies the checkout or order, and `body` holds the UCP document.
 */
export const UCP_OPERATIONS = {
  createCheckout: { method: 'POST', path: 'checkout-sessions', input: ['body'] },
  getCheckout: { method: 'GET', path: 'checkout-sessions/{id}', input: ['path'] },
  updateCheckout: { method: 'PUT', path: 'checkout-sessions/{id}', input: ['path', 'body'] },
  completeCheckout: {
    method: 'POST',
    path: 'checkout-sessions/{id}/complete',
    input: ['path', 'body'],
  },
  cancelCheckout: { method: 'POST', path: 'checkout-sessions/{id}/cancel', input: ['path'] },
  getOrder: { method: 'GET', path: 'orders/{id}', input: ['path'] },
} as const;
export type UcpOperation = keyof typeof UCP_OPERATIONS;

/** Resource IDs for all five checkout operations and the optional `getOrder` */
export type UcpOperationMapping = Readonly<Record<Exclude<UcpOperation, 'getOrder'>, string>> & {
  readonly getOrder?: string;
};

/** Fully qualified name of a shopping capability in the UCP registry */
export function ucpCapabilityName(capability: UcpRoot | UcpExtension): string {
  return `dev.ucp.shopping.${capability}`;
}
