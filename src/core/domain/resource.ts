// Canonical resource model. FROZEN CONTRACT
import type {
  AuthorizationMethodName,
  DecimalAmount,
  JsonSchema,
  PaymentMethodName,
  ProtocolName,
} from './common';

/** HTTP methods a backend handler may use */
export type BackendMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * How the gateway calls the merchant's existing backend.
 *
 * Backend URLs come from operator configuration only, never from users or
 * agents (docs/security.md, SSRF). Secret header values belong in `${ENV_VAR}`
 * placeholders resolved by the config loader, not in plaintext configuration.
 */
export interface BackendHandler {
  readonly type: 'http';
  readonly method: BackendMethod;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Hard upper bound on the backend call. Defaults to `DEFAULT_BACKEND_TIMEOUT_MS` */
  readonly timeoutMs?: number;
  /**
   * Names the top-level input properties carrying each part of the request.
   *
   * When absent, `{param}` values come from top-level input and everything left
   * over becomes the query string (GET/DELETE) or the whole JSON body
   * (POST/PUT/PATCH). That cannot express an operation with path, query and
   * body at once, such as `POST /users/{userId}/orders?notify=true`.
   *
   * When present, each group comes from its named property, and top-level input
   * that no binding names is not forwarded.
   */
  readonly inputBindings?: {
    readonly path?: string;
    readonly query?: string;
    readonly body?: string;
  };
}

/** Default backend timeout when a resource does not specify one */
export const DEFAULT_BACKEND_TIMEOUT_MS = 10_000;

/**
 * Canonical pricing. `dynamic` exists in the type for forward compatibility;
 * config validation rejects it and the pipeline refuses it as defense in depth.
 */
export type Pricing =
  | { readonly type: 'free' }
  | {
      readonly type: 'fixed';
      readonly amount: DecimalAmount;
      readonly currency: string;
    }
  | {
      readonly type: 'dynamic';
      readonly resolver: string;
    };

/**
 * A merchant capability exposed to agents. Protocol adapters map it outward and
 * never define their own parallel notion of a resource.
 */
export interface CommerceResource {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: JsonSchema;
  readonly outputSchema?: JsonSchema;
  readonly handler: BackendHandler;
  readonly pricing: Pricing;
  readonly exposedVia: readonly ProtocolName[];
  readonly paymentMethods: readonly PaymentMethodName[];
  /**
   * Authorization the buyer must present in addition to payment. Opt-in per
   * resource. It sits beside `paymentMethods`, not inside it, because an
   * authorization method is not a payment rail and must never be selectable as
   * one.
   */
  readonly authorization?: {
    readonly required: readonly AuthorizationMethodName[];
  };
  /**
   * Paid retry settings, disabled when omitted. For redelivery, the x402 provider
   * extracts `payment-identifier` IDs; the HTTP invoke route reads MPP's
   * `Idempotency-Key` header.
   * Experimental: may change in a minor release.
   */
  readonly idempotency?: {
    /** Send the backend an `Idempotency-Key` identifying this paid operation */
    readonly merchantKey?: boolean;
    /** Store delivered responses for retries with the same client key */
    readonly redelivery?: {
      /** Hours from the initial retry check to the stored response's expiry */
      readonly retentionHours: number;
      /** If true, reject a missing `id` during x402 retry-key extraction with HTTP 400 */
      readonly required: boolean;
    };
    /**
     * Block a second payment for the same purchase across payers and rails.
     * The store must list `unique-purchases` in its capabilities.
     */
    readonly uniquePurchase?: {
      /**
       * Required input fields that together identify a purchase. Use dot
       * notation for nested fields, such as `path.invoiceId`.
       */
      readonly fields: readonly string[];
      /**
       * Hours after settlement before another payment is allowed (1 to 8760).
       * Omit to block repeats as long as the store retains the payment.
       */
      readonly windowHours?: number;
    };
  };
}

/** Read-only view of every configured resource */
export interface ResourceRegistry {
  get(id: string): CommerceResource | undefined;
  list(): readonly CommerceResource[];
  /** Resources exposed through a given protocol surface */
  listExposedVia(protocol: ProtocolName): readonly CommerceResource[];
  has(id: string): boolean;
}
