/**
 * The business profile at `/.well-known/ucp` lists one REST service, the
 * merchant's capabilities, payment handlers and any public signing keys.
 *
 * Anyone can read the profile. Keep platform API keys, backend URLs and
 * resource mappings out of the profile options.
 */
import { createPublicKey, type JsonWebKey } from 'node:crypto';
import { CommerceError } from '../../core';
import { joinUrl } from '../http';
import {
  UCP_EXTENSIONS,
  UCP_SPEC_VERSION,
  type UcpExtension,
  type UcpRoot,
  ucpCapabilityName,
} from './constants';
import { validateUcpDocument } from './validation';

/** One version of a service, capability or payment handler */
export interface UcpEntity {
  readonly version: string;
  readonly [member: string]: unknown;
}

/** Versions of each entity, grouped by reverse-domain name */
export type UcpRegistry = Readonly<Record<string, readonly UcpEntity[]>>;

/** A JSON Web Key intended for publication */
export type UcpSigningKey = Readonly<Record<string, unknown>>;

/** Fields shared by business and platform profiles */
export interface UcpProfile {
  readonly ucp: {
    readonly version: string;
    readonly services: UcpRegistry;
    readonly capabilities?: UcpRegistry;
    readonly payment_handlers: UcpRegistry;
  };
  readonly signing_keys?: readonly UcpSigningKey[];
}

export interface UcpProfileOptions {
  /** Public base URL of the gateway */
  readonly publicBaseUrl: string;
  readonly mountPath: string;
  /** The profile publishes this registry as supplied. Never include secrets */
  readonly paymentHandlers: UcpRegistry;
  /** Whether to advertise discount codes at checkout */
  readonly discount?: boolean;
  /** Set to `true` or supply a UCP configuration object to advertise fulfillment */
  readonly fulfillment?: boolean | Readonly<Record<string, unknown>>;
  /** Set to `true` to advertise order reads. Requires at least one public signing key */
  readonly orders?: boolean;
  /** Public keys for verifying order updates signed by the merchant's backend */
  readonly signingKeys?: readonly UcpSigningKey[];
}

/** Startup logs can include `problem`. Never include keys or other secrets */
export function invalid(path: string, problem: string): CommerceError {
  return new CommerceError('CONFIG_INVALID', `UCP ${path} ${problem}`, { details: { path } });
}

/** Builds the business profile and throws `CONFIG_INVALID` if validation fails */
export function buildUcpProfile(options: UcpProfileOptions): UcpProfile {
  const signingKeys = options.signingKeys ?? [];
  assertPublicSigningKeys(signingKeys);
  // Platforms need a key to verify order updates. Publish keys only when
  // the merchant advertises orders.
  if (options.orders === true && signingKeys.length === 0) {
    throw invalid('orders', 'needs at least one public signing key');
  }
  if (options.orders !== true && signingKeys.length > 0) {
    throw invalid('signingKeys', 'is set, but no order resource is configured');
  }

  const profile: UcpProfile = {
    ucp: {
      version: UCP_SPEC_VERSION,
      services: {
        'dev.ucp.shopping': [
          {
            version: UCP_SPEC_VERSION,
            spec: `https://ucp.dev/${UCP_SPEC_VERSION}/specification/overview`,
            schema: `https://ucp.dev/${UCP_SPEC_VERSION}/services/shopping/rest.openapi.json`,
            transport: 'rest',
            endpoint: publicEndpoint(options),
          },
        ],
      },
      capabilities: capabilities(options),
      payment_handlers: options.paymentHandlers,
    },
    ...(signingKeys.length > 0 ? { signing_keys: signingKeys } : {}),
  };

  const failure = validateUcpDocument('businessProfile', profile);
  if (failure !== undefined) {
    throw invalid(failure.path ?? '$', `does not conform to ${UCP_SPEC_VERSION} (${failure.code})`);
  }
  assertHandlerSchemas(options.paymentHandlers);
  return profile;
}

function capabilities(options: UcpProfileOptions): UcpRegistry {
  const entry = (capability: UcpRoot | UcpExtension, extra: object = {}) => [
    ucpCapabilityName(capability),
    [
      {
        version: UCP_SPEC_VERSION,
        spec: `https://ucp.dev/${UCP_SPEC_VERSION}/specification/${capability}`,
        schema: `https://ucp.dev/${UCP_SPEC_VERSION}/schemas/shopping/${capability}.json`,
        ...extra,
      },
    ],
  ];

  const extensions = UCP_EXTENSIONS.filter((name) => (options[name] ?? false) !== false).map(
    (name) => {
      const config = options[name];
      return entry(name, {
        extends: ucpCapabilityName('checkout'),
        ...(typeof config === 'object' ? { config } : {}),
      });
    },
  );
  const registry = Object.fromEntries([
    entry('checkout'),
    ...(options.orders === true ? [entry('order')] : []),
    ...extensions,
  ]) as UcpRegistry;

  // The profile schema accepts any `config` object. Check its fields against
  // the fulfillment extension's business schema.
  const fulfillment = registry[ucpCapabilityName('fulfillment')]?.[0];
  const failure =
    fulfillment === undefined
      ? undefined
      : validateUcpDocument('fulfillmentCapability', fulfillment);
  if (failure !== undefined) {
    throw invalid('fulfillment', `is invalid at "${failure.path ?? '$'}" (${failure.code})`);
  }
  return registry;
}

// URL.hostname retains the brackets around IPv6 addresses
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Checks the parsed hostname for `localhost`, `127.0.0.1` or `[::1]` without a DNS lookup */
export function isLoopbackUrl(value: string): boolean {
  return URL.canParse(value) && LOOPBACK_HOSTNAMES.has(new URL(value).hostname);
}

/**
 * UCP requires HTTPS. Set `allowLoopbackHttp` to permit HTTP on loopback
 * during local development.
 */
export function isUcpUrl(value: string, allowLoopbackHttp: boolean): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol } = new URL(value);
  return (
    protocol === 'https:' || (protocol === 'http:' && allowLoopbackHttp && isLoopbackUrl(value))
  );
}

function publicEndpoint(options: UcpProfileOptions): string {
  const endpoint = joinUrl(options.publicBaseUrl, options.mountPath);
  if (!isUcpUrl(endpoint, true)) {
    throw invalid('publicBaseUrl', 'must be an https:// URL, or http:// on loopback');
  }
  return endpoint;
}

/**
 * A handler's optional `schema` URL must use HTTPS. Match the reversed host
 * to whole labels at the start of the handler name. For `com.example.pay`,
 * that allows `example.com` and `pay.example.com`.
 */
function assertHandlerSchemas(handlers: UcpRegistry): void {
  for (const [name, entries] of Object.entries(handlers)) {
    for (const { schema } of entries) {
      if (typeof schema !== 'string') continue;
      const url = URL.canParse(schema) ? new URL(schema) : undefined;
      const authority = url?.hostname.split('.').reverse().join('.') ?? '';
      const owned =
        url?.protocol === 'https:' &&
        url.username === '' &&
        url.password === '' &&
        authority.includes('.') &&
        (name === authority || name.startsWith(`${authority}.`));
      if (!owned) {
        throw invalid(
          `paymentHandlers["${name}"]`,
          'needs an https:// schema URL on the domain its name starts with',
        );
      }
    }
  }
}

// The UCP schema rejects known private fields but allows unknown ones.
// Publish only recognized public JWK fields to avoid leaking key material.
const PUBLIC_KEY_MEMBERS = new Set(['kid', 'kty', 'crv', 'x', 'y', 'n', 'e', 'use', 'alg']);
const SIGNING_KEY_TYPES = new Set(['ec', 'ed25519', 'rsa']);

function assertPublicSigningKeys(keys: readonly UcpSigningKey[]): void {
  const ids = new Set<unknown>();
  for (const [index, key] of keys.entries()) {
    const path = `signingKeys[${index}]`;
    // Report the field name only, since its value could be private
    const extra = Object.keys(key).find((member) => !PUBLIC_KEY_MEMBERS.has(member));
    if (extra !== undefined) {
      throw invalid(path, `has "${extra}", which is not part of a public signing key`);
    }
    if (key['use'] === 'enc' || !SIGNING_KEY_TYPES.has(keyType(key) ?? '')) {
      throw invalid(path, 'is not a valid public signing key');
    }
    // Platforms use `kid` to select a single key
    if (ids.has(key['kid'])) throw invalid(path, 'repeats the "kid" of an earlier key');
    ids.add(key['kid']);
  }
}

// Let Node reject invalid public keys, including points off the curve.
// A symmetric key has no public key type.
function keyType(key: UcpSigningKey): string | undefined {
  try {
    return createPublicKey({ key: key as JsonWebKey, format: 'jwk' }).asymmetricKeyType;
  } catch {
    return undefined;
  }
}
