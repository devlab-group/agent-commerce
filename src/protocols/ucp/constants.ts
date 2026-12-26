/** Target UCP specification version (YYYY-MM-DD) */
export const UCP_SPEC_VERSION = '2026-04-08';

/** UCP's standard path for the business profile */
export const UCP_WELL_KNOWN_PATH = '/.well-known/ucp';

/** Root capability required for a UCP operation */
export type UcpRoot = 'checkout' | 'order';

/** Checkout extensions a merchant can declare */
export const UCP_EXTENSIONS = ['discount', 'fulfillment'] as const;
export type UcpExtension = (typeof UCP_EXTENSIONS)[number];

/** Methods and paths from UCP's `rest.openapi.json`, relative to the adapter mount */
export const UCP_OPERATIONS = {
  createCheckout: { method: 'POST', path: 'checkout-sessions' },
  getCheckout: { method: 'GET', path: 'checkout-sessions/{id}' },
  updateCheckout: { method: 'PUT', path: 'checkout-sessions/{id}' },
  completeCheckout: { method: 'POST', path: 'checkout-sessions/{id}/complete' },
  cancelCheckout: { method: 'POST', path: 'checkout-sessions/{id}/cancel' },
  getOrder: { method: 'GET', path: 'orders/{id}' },
} as const;
export type UcpOperation = keyof typeof UCP_OPERATIONS;

/** Fully qualified name of a shopping capability in the UCP registry */
export function ucpCapabilityName(capability: UcpRoot | UcpExtension): string {
  return `dev.ucp.shopping.${capability}`;
}
