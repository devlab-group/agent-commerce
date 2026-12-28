// Shared primitive aliases for the canonical domain model. FROZEN CONTRACT

/**
 * A JSON Schema document (in practice a draft 2020-12 subset). Deliberately
 * loose: adapters translate it to their own schema representation. Never treat
 * it as trusted input without validation.
 */
export type JsonSchema = Record<string, unknown>;

/**
 * The keys of this interface define {@link ProtocolName}. Importing
 * `@devlab.group/agent-commerce/ucp` adds `ucp` throughout the TypeScript
 * program, so exhaustive checks must handle it too.
 */
export interface ProtocolNames {
  readonly http: true;
  readonly mcp: true;
  readonly a2a: true;
  readonly acp: true;
}

/** Protocol surfaces a resource can be exposed through */
export type ProtocolName = keyof ProtocolNames;

// TypeScript checks this record for missing or extra keys. Exclude `ucp`
// because consumers that never import `./ucp` use the same runtime list.
const PROTOCOL_NAME_KEYS: Record<Exclude<ProtocolName, 'ucp'>, true> = {
  http: true,
  mcp: true,
  a2a: true,
  acp: true,
};

/**
 * The OpenAPI importer accepts these names for `--expose`. Gateway config
 * also accepts `ucp` when UCP is enabled. Importing `./ucp` extends
 * {@link ProtocolNames} without changing this runtime list.
 */
export const PROTOCOL_NAMES: readonly ProtocolName[] = Object.keys(
  PROTOCOL_NAME_KEYS,
) as ProtocolName[];

/**
 * Payment rails a resource can accept.
 *
 * The pipeline builds offers for provider-backed rails in the resource's
 * declared order. The buyer picks a rail by submitting its proof. A rejection
 * ends the request. Config requires a paid resource to name at least one
 * enabled rail and permits additional disabled rails.
 */
export type PaymentMethodName = 'x402' | 'mpp';

// Checked for completeness the same way as PROTOCOL_NAME_KEYS
const PAYMENT_METHOD_NAME_KEYS: Record<PaymentMethodName, true> = { x402: true, mpp: true };

/** The same names as a value, for config validation */
export const PAYMENT_METHOD_NAMES: readonly PaymentMethodName[] = Object.keys(
  PAYMENT_METHOD_NAME_KEYS,
) as PaymentMethodName[];

/**
 * Authorization methods a resource can require. Neither a transport nor a
 * payment rail: it proves the purchase was approved, and sits beside the
 * payment rather than replacing it.
 */
export type AuthorizationMethodName = 'ap2';

/** ISO-8601 timestamp string, always UTC with millisecond precision */
export type IsoTimestamp = string;

/**
 * A decimal amount as a string in the currency's display unit (for example
 * "0.01" USDC), never a float and never base units. Payment providers convert
 * it to on-chain base units.
 */
export type DecimalAmount = string;

/** Health of an individual adapter or subsystem */
export interface AdapterHealth {
  readonly status: 'pass' | 'warn' | 'fail';
  readonly detail?: string;
  readonly checkedAt: IsoTimestamp;
  readonly durationMs?: number;
  /**
   * Results per checked part, such as each x402 offer. Names and statuses
   * may be published; exclude diagnostic detail.
   */
  readonly components?: readonly AdapterHealthComponent[];
}

/** One part of an {@link AdapterHealth} result */
export interface AdapterHealthComponent {
  readonly name: string;
  readonly status: 'pass' | 'warn' | 'fail';
  /**
   * Marks a probe that received no response; `status` does not describe the
   * target's health in this case. Experimental: may change in a minor release.
   */
  readonly undetermined?: 'unreachable';
}

/** Describes an adapter's supported surface for diagnostics */
export interface AdapterDescriptor {
  readonly name: string;
  readonly kind: 'protocol' | 'payment' | 'storage' | 'authorization';
  /** Version of this adapter implementation, independent of the spec */
  readonly implementationVersion: string;
  /** Exact pinned specification revision this adapter targets */
  readonly supportedSpec: string;
  readonly capabilities: readonly string[];
  readonly status: 'stable' | 'experimental' | 'planned';
  /** Capabilities explicitly not implemented, printed by `doctor` */
  readonly unsupported?: readonly string[];
}
