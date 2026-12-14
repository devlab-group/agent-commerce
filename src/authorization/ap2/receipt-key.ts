// Validate Checkout Receipt settings and derive receipt references with Node's crypto API
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import { isIPv6 } from 'node:net';
import { CommerceError } from '../../core';
import { AP2_JWK_CURVE, AP2_KEY_TYPE } from './constants';
import type { EnabledAp2Config } from './types';

/** A parsed Checkout Receipt signing key */
export interface ReceiptSigningKey {
  readonly privateKey: KeyObject;
  readonly publicJwk: {
    readonly kty: typeof AP2_KEY_TYPE;
    readonly crv: typeof AP2_JWK_CURVE;
    readonly x: string;
    readonly y: string;
  };
  /** The RFC 7638 thumbprint of `publicJwk` */
  readonly kid: string;
}

const invalid = (at: string, message: string): CommerceError =>
  new CommerceError('CONFIG_INVALID', `${at} ${message}`, { details: { path: at } });

type Parse = (key: string | { key: JsonWebKey; format: 'jwk' }) => KeyObject;

// Parse JSON objects as JWKs and pass PEM text directly to Node
function parseKey(text: string, parse: Parse): KeyObject {
  return text.startsWith('{') ? parse({ key: JSON.parse(text), format: 'jwk' }) : parse(text);
}

function isPublicKey(text: string): boolean {
  try {
    parseKey(text, createPublicKey);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse a private P-256 key as a JSON JWK or an unencrypted PKCS#8 PEM.
 * Reject the key if its public half appears in either trust list. Errors
 * identify the setting at `at` and omit the key.
 */
export function parseReceiptSigningKey(
  value: string,
  trust: EnabledAp2Config['trust'],
  at: string,
): ReceiptSigningKey {
  const text = value.trim();
  if (text === '') throw invalid(at, 'is blank');
  let privateKey: KeyObject;
  try {
    privateKey = parseKey(text, createPrivateKey);
  } catch {
    throw invalid(
      at,
      isPublicKey(text)
        ? 'holds only a public key; receipts are signed with the private key'
        : 'is not a private key: give a JWK as JSON or an unencrypted PKCS#8 PEM',
    );
  }

  const curve =
    privateKey.asymmetricKeyType === 'ec'
      ? privateKey.asymmetricKeyDetails?.namedCurve
      : privateKey.asymmetricKeyType;
  if (curve === 'secp256k1') {
    throw invalid(
      at,
      'is a secp256k1 key, the curve of EVM wallets. Receipts need a dedicated P-256 (ES256) key',
    );
  }
  if (curve !== 'prime256v1') {
    throw invalid(at, `must be a P-256 (ES256) key, not ${curve ?? 'an unknown key type'}`);
  }

  const { x, y } = createPublicKey(privateKey).export({ format: 'jwk' }) as {
    x: string;
    y: string;
  };
  for (const [list, issuers] of Object.entries(trust)) {
    for (const [index, issuer] of issuers.entries()) {
      const match = issuer.keys.findIndex((key) => key.jwk['x'] === x && key.jwk['y'] === y);
      if (match !== -1) {
        throw invalid(
          at,
          `is the private half of authorization.ap2.trust.${list}.${index}.keys.${match} (issuer "${issuer.issuer}"). Receipts need a dedicated key`,
        );
      }
    }
  }

  const publicJwk = { kty: AP2_KEY_TYPE, crv: AP2_JWK_CURVE, x, y } as const;
  // RFC 7638 hashes compact JSON with the required public JWK members sorted by name
  const kid = createHash('sha256')
    .update(JSON.stringify({ crv: publicJwk.crv, kty: publicJwk.kty, x, y }))
    .digest('base64url');
  return { privateKey, publicJwk, kid };
}

// RFC 3986 unreserved characters and sub-delims
const SUB = String.raw`A-Za-z0-9\-._~!$&'()*+,;=`;
const PCT = '%[0-9A-Fa-f]{2}';
const PCHAR = `(?:[${SUB}:@]|${PCT})`;
// RFC 3986 §3 uses `//` after the scheme to introduce the authority
// (`[userinfo@]host[:port]`). A bracketed host must be IPv6 or IPvFuture.
// Check the URI as written because `URL.canParse` accepts some invalid
// input, such as a raw `<` in a path, and rejects valid URIs with ports above 65535.
const URI = new RegExp(
  `^[A-Za-z][A-Za-z0-9+.-]*:` +
    `(?://(?:(?:[${SUB}:]|${PCT})*@)?(?:\\[(?:[vV][0-9A-Fa-f]+\\.[${SUB}:]+|(?<ipv6>[0-9A-Fa-f:.]+))\\]|(?:[${SUB}]|${PCT})*)(?::[0-9]*)?(?:/${PCHAR}*)*` +
    `|(?!//)(?:${PCHAR}|/)*)` +
    `(?:\\?(?:${PCHAR}|[/?])*)?(?:#(?:${PCHAR}|[/?])*)?$`,
);
// The pattern captures a possible IPv6 host for `isIPv6` to validate
function isUri(value: string): boolean {
  const match = URI.exec(value);
  if (match === null) return false;
  const ipv6 = match.groups?.ipv6;
  return ipv6 === undefined || isIPv6(ipv6);
}
// Use the 2.11.0 scheme and whitespace check for compatibility
const LENIENT_URI = /^[A-Za-z][A-Za-z0-9+.-]*:\S*$/;
// Deduplicate warnings by issuer across config loading and provider construction
const warnedIssuers = new Set<string>();

/**
 * Require a nonblank receipt `iss`. RFC 7519 requires a URI if it contains `:`.
 * If the URI syntax check fails and the 2.11.0 checks still pass, warn and
 * return the issuer as provided.
 */
export function checkReceiptIssuer(issuer: string, at: string): string {
  if (issuer.trim() === '') throw invalid(at, 'is blank');
  if (!issuer.includes(':') || isUri(issuer)) return issuer;
  if (!(LENIENT_URI.test(issuer) && URL.canParse(issuer))) {
    throw invalid(at, `"${issuer}" contains ":" but is not a URI, which RFC 7519 requires`);
  }
  if (!warnedIssuers.has(issuer)) {
    warnedIssuers.add(issuer);
    console.warn(
      `[agent-commerce] ${at} "${issuer}" is not an RFC 3986 URI, which RFC 7519 requires of a receipt issuer that contains ":". Checkout Receipts carry it unchanged as iss, and 3.0.0 refuses it. Percent-encode the other characters and write an international host in punycode.`,
    );
  }
  return issuer;
}

/**
 * Extract the JWT at the start of the last delegation segment, as
 * `MandateClient.get_closed_mandate_jwt` does in the AP2 SDK.
 */
export function mandateJwtOf(presentation: string): string {
  return (presentation.split('~~').at(-1) as string).split('~')[0] as string;
}

/**
 * Use the base64url-encoded SHA-256 digest of {@link mandateJwtOf} as the
 * receipt reference, following the AP2 SDK. For an accepted presentation,
 * this matches the mandate reference with the `sha256:` prefix removed.
 */
export function receiptReference(presentation: string): string {
  return createHash('sha256').update(mandateJwtOf(presentation)).digest('base64url');
}
