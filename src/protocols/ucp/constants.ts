/** Target UCP specification version (YYYY-MM-DD) */
export const UCP_SPEC_VERSION = '2026-04-08';

/** UCP's standard path for the business profile */
export const UCP_WELL_KNOWN_PATH = '/.well-known/ucp';

/** Root capability required for a UCP operation */
export type UcpRoot = 'checkout' | 'order';

/** Checkout extensions a merchant can declare */
export const UCP_EXTENSIONS = ['discount', 'fulfillment'] as const;
export type UcpExtension = (typeof UCP_EXTENSIONS)[number];

/** Fully qualified name of a shopping capability in the UCP registry */
export function ucpCapabilityName(capability: UcpRoot | UcpExtension): string {
  return `dev.ucp.shopping.${capability}`;
}
