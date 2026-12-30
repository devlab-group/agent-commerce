// The normalized configuration the rest of the gateway reads
import type { Ap2AuthorizationConfig } from '../../authorization/ap2/types';
import type { CommerceResource } from '../../core';
import type { MppNetwork } from '../../payments/mpp/constants';
import type { X402FacilitatorConfig } from '../../payments/x402/guardrails';
import type { CustomNetworks } from '../../payments/x402/networks';
import type { X402PaymentFlow } from '../../payments/x402/payment-flow';
import type { X402ProviderOptions } from '../../payments/x402/provider/types';
import type { SharpLabsOptions } from '../../payments/x402/sharp-labs/options';
import type { AcpCheckoutOperation } from '../../protocols/acp/constants';
import type { UcpOperationMapping } from '../../protocols/ucp/constants';
import type { UcpPlatform } from '../../protocols/ucp/platforms';
import type { UcpProfileOptions } from '../../protocols/ucp/profile';

/** Optional ACP discovery metadata. Absent fields are omitted from the document */
export interface AcpDiscoveryConfig {
  readonly documentationUrl?: string;
  readonly supportedCurrencies?: readonly string[];
  readonly supportedLocales?: readonly string[];
  readonly interventionTypes?: readonly string[];
}

/**
 * Discriminated on `enabled`, so an enabled ACP config carries everything the
 * adapter needs; a half-configured checkout is rejected at load
 */
export type AcpProtocolConfig =
  | { readonly enabled: false; readonly mountPath: string }
  | {
      readonly enabled: true;
      readonly mountPath: string;
      readonly auth: { readonly type: 'bearer'; readonly token: string };
      readonly idempotency: {
        /**
         * Legacy file for CLI import or an ACP adapter's file fallback.
         * @deprecated Use the receipt store; removal of this key is planned for 3.0.0.
         */
        readonly path?: string;
        readonly retentionHours: number;
        readonly merchantIdempotent: boolean;
      };
      readonly checkout: {
        readonly operations: Readonly<Record<AcpCheckoutOperation, string>>;
      };
      readonly discovery?: AcpDiscoveryConfig;
    };

// Importing `UcpAdapterOptions` from `./ucp` here would add `ucp` to
// `ProtocolName` for every consumer of the main entry point
/** Normalized settings for an enabled UCP adapter */
export interface UcpProtocolConfig extends Omit<UcpProfileOptions, 'publicBaseUrl' | 'orders'> {
  readonly enabled: true;
  readonly platforms: readonly UcpPlatform[];
  readonly operations: UcpOperationMapping;
  readonly idempotency: { readonly retentionHours: number };
}

/** One resolved x402 option: where a payment settles and in which token */
export interface X402OptionConfig {
  readonly network: string;
  /** This network's RPC: `payments.x402.networks.<id>.rpcUrl`, else `payments.x402.rpcUrl` */
  readonly rpcUrl: string;
  readonly asset: string;
  /** EIP-712 domain of the token; always present for EIP-3009 */
  readonly assetName?: string;
  readonly assetVersion?: string;
  readonly assetDecimals: number;
  readonly payTo: string;
  /** Absent for EIP-3009, the default */
  readonly assetTransferMethod?: 'permit2';
}

export interface GatewayConfig {
  readonly version: 1;
  readonly merchant: { readonly id: string; readonly name: string; readonly publicBaseUrl: string };
  readonly server: {
    readonly port: number;
    readonly host: string;
    readonly adminToken?: string;
    readonly allowedOrigins: readonly string[];
  };
  readonly storage: { readonly receipts: { readonly driver: 'sqlite'; readonly path: string } };
  readonly protocols: {
    readonly http: HttpProtocolConfig;
    readonly mcp: McpProtocolConfig;
    readonly a2a: A2aProtocolConfig;
    readonly acp: AcpProtocolConfig;
    /** Experimental UCP settings, omitted when UCP is disabled */
    readonly ucp?: UcpProtocolConfig;
  };
  /** Canonical resources, already normalized */
  readonly resources: readonly CommerceResource[];
  readonly payments: {
    readonly x402?: {
      readonly enabled: boolean;
      readonly network: string;
      readonly rpcUrl: string;
      readonly asset: string;
      /** Always present for EIP-3009; a Permit2 option may have none */
      readonly assetName?: string;
      readonly assetVersion?: string;
      readonly assetDecimals: number;
      readonly payTo: string;
      /** Absent for EIP-3009, the default */
      readonly assetTransferMethod?: 'permit2';
      readonly maxTimeoutSeconds: number;
      /** Defaults to `authorization`, the x402 default */
      readonly paymentFlow?: X402PaymentFlow;
      /** Resources whose `paymentFlow` overrides the rail's, by resource id */
      readonly resourcePaymentFlows?: Readonly<Record<string, X402PaymentFlow>>;
      /** Resources that set `mimeType`, by resource id; others declare `application/json` */
      readonly resourceMimeTypes?: Readonly<Record<string, string>>;
      /**
       * Experimental. With `publicResourceUrl: true`, config normalization maps
       * each x402 resource's exposed HTTP, MCP and A2A surfaces to its invoke
       * route or protocol mount under `merchant.publicBaseUrl`.
       */
      readonly resourceUrls?: NonNullable<X402ProviderOptions['resourceUrls']>;
      /**
       * Experimental. With `bazaar.enabled: true`, config normalization fills
       * this map for HTTP and MCP entries in `resourceUrls` that pass the
       * metadata checks
       */
      readonly resourceBazaar?: NonNullable<X402ProviderOptions['resourceBazaar']>;
      readonly facilitator: X402FacilitatorConfig;
      readonly allowMainnet?: boolean;
      readonly allowUnauthenticatedFacilitator?: boolean;
      /** EVM networks declared beside the built-in ones, by CAIP-2 id */
      readonly networks?: CustomNetworks;
      /**
       * Resolved options in challenge order; fields above mirror the first.
       * Omit for manually built single-option configs that skip `parseConfig`
       */
      readonly options?: readonly X402OptionConfig[];
      /**
       * Resource `x402.accepts` overrides by id, replacing `options`.
       * Absent when no resource overrides its offers.
       */
      readonly resourceOptions?: Readonly<Record<string, readonly X402OptionConfig[]>>;
      /**
       * Experimental ERC-8409 quotes. Config loading includes this field only
       * when `quote.enabled` is true. The signing key must not hold funds.
       */
      readonly quote?: { readonly signerPrivateKey: string };
    };
    readonly mpp?: {
      readonly enabled: boolean;
      readonly network: MppNetwork;
      readonly rpcUrl: string;
      readonly asset: string;
      readonly assetName: string;
      readonly assetVersion: string;
      readonly recipient: string;
      readonly realm: string;
      readonly challengeSecret: string;
      readonly challengeTtlSeconds?: number;
      /** Defaults to `upfront`: settle before the backend call */
      readonly paymentFlow?: X402PaymentFlow;
      /** Resources whose `paymentFlow` overrides the rail's, by resource id */
      readonly resourcePaymentFlows?: Readonly<Record<string, X402PaymentFlow>>;
      readonly facilitator: X402FacilitatorConfig;
      readonly allowMainnet?: boolean;
      readonly allowUnauthenticatedFacilitator?: boolean;
    };
  };
  /** Absent when no `authorization:` block is configured */
  readonly authorization?: { readonly ap2: Ap2AuthorizationConfig };
  /** Enabled integrations from the normalized config */
  readonly integrations?: {
    /** Experimental. Normalization includes these settings with defaults when scoring is enabled */
    readonly sharpLabs?: Required<SharpLabsOptions>;
  };
}

/** `protocols.a2a` after normalization */
export interface A2aProtocolConfig {
  readonly enabled: boolean;
  readonly mountPath: string;
  /** Set only when `protocols.a2a.tasks` is configured; unset limits stay absent */
  readonly tasks?: { readonly retentionHours?: number; readonly maxRetained?: number };
}

/** `protocols.mcp` after normalization */
export interface McpProtocolConfig {
  readonly enabled: boolean;
  readonly mountPath: string;
  /**
   * Experimental listing fields for `agent-commerce export mcp-registry` and
   * `doctor --registry`; the MCP adapter does not use them
   */
  readonly registry?: {
    readonly name: string;
    readonly version: string;
    readonly description: string;
  };
}

export interface HttpProtocolConfig {
  readonly enabled: boolean;
  /**
   * Enables the experimental `GET /llms.txt` route. The config loader omits
   * this field when the route is disabled.
   */
  readonly llmsTxt?: boolean;
}

export interface NormalizedProtocols {
  readonly http: HttpProtocolConfig;
  readonly mcp: McpProtocolConfig;
  readonly a2a: A2aProtocolConfig;
  readonly acp: AcpProtocolConfig;
  readonly ucp?: UcpProtocolConfig;
}
