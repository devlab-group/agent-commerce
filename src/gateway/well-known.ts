/**
 * `GET /.well-known/agent-commerce`: the merchant, the `AdapterDescriptor` of
 * every adapter, provider and store, and the protocol and spec versions. The
 * route is unauthenticated, so nothing here may be a credential.
 *
 * The settlement destination, `network` and `asset` are public: a payer needs
 * them to build a payment, and the destination is visible on-chain after any
 * transfer. `rpcUrl` and the facilitator URL are withheld, because commercial
 * providers embed an API key in the URL (Alchemy's `/v2/<KEY>`, Infura's
 * `/v3/<KEY>`, QuickNode's per-endpoint token). The facilitator private key
 * never appears.
 */

import type { Ap2ReceiptPublicKey } from '../authorization/ap2/receipts';
import type { GatewayConfig } from '../config';
import type { X402OptionConfig } from '../config/schema';
import type {
  AdapterDescriptor,
  AdapterHealth,
  AuthorizationProvider,
  PaymentProvider,
  ReceiptStore,
} from '../core';
import { isRecord } from '../core/is-record';
import { MPP_DEFAULT_PAYMENT_FLOW, MPP_PROFILE } from '../payments/mpp/constants';
import {
  type DeploymentMode,
  requireX402Network,
  resolveDeploymentMode,
} from '../payments/x402/networks';
import { x402OfferName } from '../payments/x402/options';
import { X402_DEFAULT_PAYMENT_FLOW, type X402PaymentFlow } from '../payments/x402/payment-flow';
import type { X402PaymentProvider } from '../payments/x402/provider/types';
import ap2Record from '../support/ap2.json' with { type: 'json' };
import { type FeatureStatus, featureStatus } from '../support/claims';
import x402Record from '../support/x402.json' with { type: 'json' };
import { PACKAGE_VERSION } from '../version';
import type { ProbedAdapter, ProbedProvider } from './readiness';

// Not derived from `PACKAGE_VERSION`: it names the wire contract a client
// negotiates against, which changes only when that contract does
const GATEWAY_SUPPORTED_SPEC = 'agent-commerce/v1.0.0';

const QUOTE_STATUS = featureStatus(x402Record, 'erc-8409-quotes');
const RECEIPTS_STATUS = featureStatus(ap2Record, 'checkout-receipts');

/**
 * The protocol block as published, not as configured.
 *
 * Anyone can read this route. List public fields explicitly so adding a
 * config option can't expose it by accident. Spreading `config.protocols`
 * would publish the ACP bearer token, UCP platform keys, the idempotency
 * database path and the operation mappings.
 */
export interface WellKnownProtocols {
  readonly http: { readonly enabled: boolean };
  readonly mcp: { readonly enabled: boolean; readonly mountPath: string };
  readonly a2a: { readonly enabled: boolean; readonly mountPath: string };
  readonly acp: { readonly enabled: boolean; readonly mountPath: string };
  /** Omitted unless the configuration enables UCP */
  readonly ucp?: { readonly enabled: boolean; readonly mountPath: string };
}

export interface WellKnownDocument {
  readonly gateway: { readonly implementationVersion: string; readonly supportedSpec: string };
  readonly merchant: GatewayConfig['merchant'];
  readonly protocols: WellKnownProtocols;
  readonly adapters: ReadonlyArray<AdapterDescriptor & { readonly health: AdapterHealth }>;
  readonly paymentProviders: readonly AdapterDescriptor[];
  /**
   * Empty unless the gateway has an authorization provider (`authorization.ap2.enabled`).
   * Listed apart from `paymentProviders` because an authorization method is not
   * a payment rail and must never be selectable as one.
   */
  readonly authorizationProviders: readonly AdapterDescriptor[];
  /** Published when the AP2 provider exposes a Checkout Receipt issuer */
  readonly authorization?: { readonly ap2: { readonly receipts: WellKnownAp2Receipts } };
  readonly store: AdapterDescriptor;
  readonly payments: {
    readonly x402?: {
      readonly enabled: boolean;
      readonly network: string;
      readonly asset: string;
      /** Absent for a Permit2 token that has no EIP-712 domain */
      readonly assetName?: string;
      readonly assetVersion?: string;
      readonly assetDecimals: number;
      readonly payTo: string;
      /** Absent for EIP-3009, the default */
      readonly assetTransferMethod?: 'permit2';
      readonly maxTimeoutSeconds: number;
      readonly facilitator: { readonly mode: 'local' | 'remote' };
      /** `local`, `testnet` or `mainnet`, from the network */
      readonly mode: DeploymentMode;
      /** `authorization` settles after the backend; `upfront` before it */
      readonly paymentFlow: X402PaymentFlow;
      /** Resources that set their own flow, by id; absent when none does */
      readonly resourcePaymentFlows?: Readonly<Record<string, X402PaymentFlow>>;
      /** All rail offers when multiple exist; top-level fields mirror the first */
      readonly options?: readonly WellKnownX402Offer[];
      /** Resource offer overrides by id, replacing the rail's offers */
      readonly resourceOptions?: Readonly<Record<string, readonly WellKnownX402Offer[]>>;
      /** Absent unless the x402 provider signs ERC-8409 quotes */
      readonly quote?: WellKnownX402Quote;
    } & OfferHealth;
    /** Public settlement fields; excludes the challenge secret and facilitator credentials */
    readonly mpp?: {
      readonly enabled: boolean;
      readonly network: string;
      readonly asset: string;
      readonly assetName: string;
      readonly assetVersion: string;
      readonly assetDecimals: number;
      readonly recipient: string;
      readonly facilitator: { readonly mode: 'local' | 'remote' };
      readonly mode: DeploymentMode;
      /** `upfront` settles before the backend; `authorization` after it */
      readonly paymentFlow: X402PaymentFlow;
      /** Resources that set their own flow, by id; absent when none does */
      readonly resourcePaymentFlows?: Readonly<Record<string, X402PaymentFlow>>;
    } & OfferHealth;
  };
}

/**
 * Public probe results for one offer, without diagnostic detail. On a rail
 * block, these fields describe its own offer and appear only when `options`
 * is absent.
 */
export interface OfferHealth {
  readonly status?: AdapterHealth['status'];
  /** Marks an unreachable probe; `status` does not describe the offer's health */
  readonly undetermined?: 'unreachable';
}

/** One x402 offer's public terms */
export interface WellKnownX402Offer extends OfferHealth {
  readonly network: string;
  readonly asset: string;
  readonly assetName?: string;
  readonly assetVersion?: string;
  readonly assetDecimals: number;
  readonly payTo: string;
  readonly assetTransferMethod?: 'permit2';
}

/**
 * Public metadata for authenticating this provider's quotes.
 * Verify each quote's signature against the advertised `issuer`.
 */
export interface WellKnownX402Quote {
  readonly issuer: string;
  readonly requestScheme: string;
  /** The key in `PaymentRequired.extensions` that carries the quotes */
  readonly extension: string;
  readonly status: FeatureStatus;
}

/**
 * Gateway discovery fields for verifying AP2 Checkout Receipts. The
 * receipt signing key is separate from the trusted checkout issuer keys.
 */
export interface WellKnownAp2Receipts {
  /** The signing issuer's `iss` value */
  readonly issuer: string;
  /** Public JWKs for a verifier such as jose's `createLocalJWKSet` */
  readonly keys: readonly Ap2ReceiptPublicKey[];
  readonly status: FeatureStatus;
}

export interface BuildWellKnownOptions {
  readonly config: GatewayConfig;
  readonly paymentProviders: readonly PaymentProvider[];
  readonly authorizationProviders: readonly AuthorizationProvider[];
  readonly store: ReceiptStore;
  /** From the readiness cache, sharing `/ready`'s `health()` calls */
  readonly adapters: readonly ProbedAdapter[];
  /** From the same probe; the x402 provider's components give each offer's status */
  readonly paymentHealth?: readonly ProbedProvider[];
}

/**
 * Drops `detail` from a health result; `/ready` replaces it with a fixed
 * vocabulary. For a thrown `health()` or a start failure `detail` holds the
 * raw error message, often a module path or an internal hostname, and
 * `createGateway` accepts arbitrary adapters whose details this code cannot
 * vouch for.
 */
function publicHealth(health: AdapterHealth): AdapterHealth {
  const { detail: _detail, ...rest } = health;
  return rest;
}

function publicProtocols(protocols: GatewayConfig['protocols']): WellKnownProtocols {
  return {
    http: { enabled: protocols.http.enabled },
    mcp: { enabled: protocols.mcp.enabled, mountPath: protocols.mcp.mountPath },
    a2a: { enabled: protocols.a2a.enabled, mountPath: protocols.a2a.mountPath },
    acp: { enabled: protocols.acp.enabled, mountPath: protocols.acp.mountPath },
    ...(protocols.ucp !== undefined
      ? { ucp: { enabled: true, mountPath: protocols.ucp.mountPath } }
      : {}),
  };
}

// Find the offer's probe by its x402 component name; return no fields if absent
function offerHealth(
  health: AdapterHealth | undefined,
  offer: { readonly network: string; readonly asset: string; readonly payTo: string },
): OfferHealth {
  const name = x402OfferName(offer);
  const component = health?.components?.find((candidate) => candidate.name === name);
  if (component === undefined) return {};
  const { status, undetermined } = component;
  return { status, ...(undetermined !== undefined ? { undetermined } : {}) };
}

// Allowlist public offer fields: RPC URLs can contain API keys
function publicOffer(
  option: X402OptionConfig,
  health: AdapterHealth | undefined,
): WellKnownX402Offer {
  const { network, asset, assetName, assetVersion, assetDecimals, payTo, assetTransferMethod } =
    option;
  return {
    network,
    asset,
    ...(assetName !== undefined ? { assetName } : {}),
    ...(assetVersion !== undefined ? { assetVersion } : {}),
    assetDecimals,
    payTo,
    ...(assetTransferMethod !== undefined ? { assetTransferMethod } : {}),
    ...offerHealth(health, option),
  };
}

// A rail's per-resource flows, or nothing when no resource overrides the rail
function flowOverrides(flows: Readonly<Record<string, X402PaymentFlow>> | undefined): {
  readonly resourcePaymentFlows?: Readonly<Record<string, X402PaymentFlow>>;
} {
  return flows !== undefined && Object.keys(flows).length > 0
    ? { resourcePaymentFlows: flows }
    : {};
}

// Use the provider's quote metadata so discovery advertises its signing issuer
function publicQuote(providers: readonly PaymentProvider[]): WellKnownX402Quote | undefined {
  const x402 = providers.find((provider) => provider.name === 'x402') as
    | X402PaymentProvider
    | undefined;
  if (x402?.quote === undefined) return undefined;
  const { issuer, requestScheme, extension } = x402.quote;
  return { issuer, requestScheme, extension, status: QUOTE_STATUS };
}

// Discovery is unauthenticated, so copy only the public JWK fields we publish.
// Include `alg` and `use` when they are strings (RFC 7517 §4.2, §4.4). If
// required receipt metadata is missing or malformed, serve the rest of discovery.
function publicReceipts(
  providers: readonly AuthorizationProvider[],
): WellKnownAp2Receipts | undefined {
  const ap2 = providers.find((provider) => provider.name === 'ap2');
  const receipts: unknown = (ap2 as { readonly receipts?: unknown } | undefined)?.receipts;
  const publicKey: unknown = isRecord(receipts) ? receipts['publicKey'] : undefined;
  const issuer: unknown = isRecord(receipts) ? receipts['issuer'] : undefined;
  if (typeof issuer !== 'string' || !isRecord(publicKey)) return undefined;
  const { kty, crv, x, y, kid, alg, use } = publicKey;
  if (![kty, crv, x, y, kid].every((member) => typeof member === 'string')) return undefined;
  const key = {
    kty,
    crv,
    x,
    y,
    kid,
    ...(typeof alg === 'string' ? { alg } : {}),
    ...(typeof use === 'string' ? { use } : {}),
  } as Ap2ReceiptPublicKey;
  return { issuer, keys: [key], status: RECEIPTS_STATUS };
}

export function buildWellKnownDocument(options: BuildWellKnownOptions): WellKnownDocument {
  const adapters = options.adapters.map(({ descriptor, health }) => ({
    ...descriptor,
    health: publicHealth(health),
  }));

  const { x402, mpp } = options.config.payments;
  const probed = (name: string) =>
    options.paymentHealth?.find((provider) => provider.name === name)?.health;
  const x402Health = probed('x402');
  const x402Options = x402?.options !== undefined && x402.options.length > 1 ? x402.options : [];
  const quote = publicQuote(options.paymentProviders);
  const receipts = publicReceipts(options.authorizationProviders);

  return {
    gateway: {
      implementationVersion: PACKAGE_VERSION,
      supportedSpec: GATEWAY_SUPPORTED_SPEC,
    },
    merchant: options.config.merchant,
    protocols: publicProtocols(options.config.protocols),
    adapters,
    paymentProviders: options.paymentProviders.map((provider) => provider.descriptor),
    authorizationProviders: options.authorizationProviders.map((provider) => provider.descriptor),
    ...(receipts !== undefined ? { authorization: { ap2: { receipts } } } : {}),
    store: options.store.descriptor,
    payments: {
      ...(x402 !== undefined
        ? {
            x402: {
              enabled: x402.enabled,
              network: x402.network,
              asset: x402.asset,
              ...(x402.assetName !== undefined ? { assetName: x402.assetName } : {}),
              ...(x402.assetVersion !== undefined ? { assetVersion: x402.assetVersion } : {}),
              assetDecimals: x402.assetDecimals,
              payTo: x402.payTo,
              ...(x402.assetTransferMethod !== undefined
                ? { assetTransferMethod: x402.assetTransferMethod }
                : {}),
              maxTimeoutSeconds: x402.maxTimeoutSeconds,
              // Only local or remote is public: the facilitator URL can carry
              // a tenant path or an API key, and the signer key is secret
              facilitator: { mode: x402.facilitator.mode },
              mode: resolveDeploymentMode(
                requireX402Network(x402.network, 'payments.x402.network', x402.networks),
              ),
              paymentFlow: x402.paymentFlow ?? X402_DEFAULT_PAYMENT_FLOW,
              ...flowOverrides(x402.resourcePaymentFlows),
              ...(x402Options.length > 0
                ? { options: x402Options.map((option) => publicOffer(option, x402Health)) }
                : offerHealth(x402Health, x402)),
              ...(x402.resourceOptions !== undefined
                ? {
                    resourceOptions: Object.fromEntries(
                      Object.entries(x402.resourceOptions).map(([id, list]) => [
                        id,
                        list.map((option) => publicOffer(option, x402Health)),
                      ]),
                    ),
                  }
                : {}),
              ...(quote !== undefined ? { quote } : {}),
            },
          }
        : {}),
      ...(mpp !== undefined
        ? {
            mpp: {
              enabled: mpp.enabled,
              network: mpp.network,
              asset: mpp.asset,
              assetName: mpp.assetName,
              assetVersion: mpp.assetVersion,
              assetDecimals: MPP_PROFILE.assetDecimals,
              recipient: mpp.recipient,
              facilitator: { mode: mpp.facilitator.mode },
              mode: resolveDeploymentMode(requireX402Network(mpp.network, 'payments.mpp.network')),
              paymentFlow: mpp.paymentFlow ?? MPP_DEFAULT_PAYMENT_FLOW,
              ...flowOverrides(mpp.resourcePaymentFlows),
              // MPP settles through an x402 provider, which names the offer
              ...offerHealth(probed('mpp'), {
                network: mpp.network,
                asset: mpp.asset,
                payTo: mpp.recipient,
              }),
            },
          }
        : {}),
    },
  };
}
