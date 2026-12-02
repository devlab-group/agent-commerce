/**
 * Parse the presentation, verify the issuer's signature, resolve disclosures,
 * and read the mandate from `delegate_payload`.
 *
 * `@sd-jwt/core` handles disclosures, including malformed, duplicate, and
 * unreferenced disclosures. `jose` verifies the signature. This module applies
 * the configured key, algorithm, audience, and time policy.
 */
import { decodeSdJwt, getClaims, splitSdJwt } from '@sd-jwt/core';
import { decodeJwt, decodeProtectedHeader, type JWTVerifyOptions, jwtVerify } from 'jose';
import type { Clock } from '../../core';
import { isRecord } from '../../core/is-record';
import { AP2_CHECKOUT_MANDATE_VCT, AP2_DIGEST_ALGORITHM, AP2_SIGNING_ALGORITHM } from './constants';
import { type Ap2ErrorContext, ap2Rejected } from './errors';
import { mandateJwtOf } from './receipt-key';
import { sha256 } from './sha256';
import type { TrustStore } from './trust';

export interface VerifiedMandate {
  readonly issuer: string;
  /** The mandate element, with its nested disclosures resolved */
  readonly claims: Readonly<Record<string, unknown>>;
  /**
   * The issuer-signed token on its own, without the disclosures.
   *
   * This, not the presentation string, is the stable identity of a mandate:
   * disclosing or withholding an optional claim rewrites the presentation and
   * leaves the signed token untouched. Replay defense keys on a digest of it.
   */
  readonly signedToken: string;
}

/**
 * `@sd-jwt/core` passes the algorithm it read from `_sd_alg`, so this is also
 * where a presentation declaring anything but sha-256 is refused
 */
function hasher(data: string | ArrayBuffer, algorithm: string): Uint8Array {
  if (algorithm.toLowerCase() !== AP2_DIGEST_ALGORITHM) {
    throw ap2Rejected('malformed_presentation', {}, 'none');
  }
  return sha256(typeof data === 'string' ? data : new Uint8Array(data));
}

// Both spellings of the renamed Delegate SD-JWT hop types
const KEY_BOUND_TYPES: ReadonlySet<string> = new Set([
  'kb+sd-jwt',
  'kb-sd-jwt',
  'kb+sd-jwt+kb',
  'kb-sd-jwt+kb',
]);

// Direct mode refuses open Checkout Mandates because it cannot evaluate their constraints
const OPEN_CHECKOUT_MANDATE_VCT = 'mandate.checkout.open.1';

/**
 * Read `kid` and `iss` to select the configured verification key. Verify
 * the signature before resolving disclosures against the signed payload.
 *
 * Classify each refusal for receipt issuance. Leave the mandate eligible
 * for retry if the failure depends on disclosures, an attached KB-JWT or a
 * token that may become valid later. A refusal receipt qualifies for storage
 * only after the signature verifies.
 */
export async function verifyMandate(
  presentation: string,
  deps: MandatePolicy,
  context: Ap2ErrorContext,
): Promise<VerifiedMandate> {
  // Direct mode rejects delegation chains. Issue a receipt for a leaf that
  // is itself a delegation hop. A plain leaf remains eligible on its own.
  if (presentation.includes('~~')) {
    const leaf = decodeUnverified(mandateJwtOf(presentation));
    const hop = leaf !== undefined && isDelegationHop(leaf.header, leaf.payload);
    throw ap2Rejected('unsupported_mandate_type', context, hop ? 'unresolved_constraint' : 'none');
  }

  let decoded: Awaited<ReturnType<typeof decodeSdJwt>>;
  let encodedJws: string;
  try {
    // Covers a malformed base JWT, a disclosure that will not decode, a
    // duplicate digest, and an `_sd_alg` other than sha-256
    decoded = await decodeSdJwt(presentation, hasher);
    encodedJws = splitSdJwt(presentation).jwt;
  } catch (cause) {
    // A malformed JWT or unsupported digest qualifies for a receipt.
    // A bad disclosure invalidates only the current presentation.
    throw ap2Rejected(
      'malformed_presentation',
      { ...context, cause },
      soundJwt(mandateJwtOf(presentation)) ? 'none' : 'invalid_credential',
    );
  }

  // Direct mode issues no key-bound mandates, so one arriving here belongs to
  // a flow we do not verify. Ignoring it would mean silently not checking a
  // proof that was sent.
  if (decoded.kbJwt !== undefined) {
    throw ap2Rejected('unsupported_mandate_type', context, 'none');
  }

  const rawPayload = decoded.jwt.payload;
  const header = decoded.jwt.header;
  if (!isRecord(rawPayload) || !isRecord(header)) {
    throw ap2Rejected('malformed_presentation', context, 'invalid_credential');
  }

  // Reject a delegation hop presented without its mandate
  if (isDelegationHop(header, rawPayload)) {
    throw ap2Rejected('unsupported_mandate_type', context, 'unresolved_constraint');
  }

  const { issuer, key } = await deps.trust.resolve(rawPayload['iss'], header['kid'], context);

  // AP2 permits an absent `aud`. If present, it must match the issuer's
  // configured audience. The checkout JWT has a separate audience check.
  const hasAudience = rawPayload['aud'] !== undefined;
  if (!hasAudience && deps.requireAudience === true) {
    throw ap2Rejected('invalid_claims', context, 'invalid_credential');
  }

  const options: JWTVerifyOptions = {
    // Redundant with one resolved EC key, which already refuses `alg: none` and
    // a forged HMAC. It stops the header picking the algorithm if a key set is
    // ever resolved instead.
    algorithms: [AP2_SIGNING_ALGORITHM],
    // Also redundant, since the key was resolved *from* `iss`, and kept as a
    // backstop for a resolver that matches on something else
    ...(rawPayload['iss'] !== undefined ? { issuer: issuer.issuer } : {}),
    // Not redundant: `aud` is the presenter's claim, checked against the
    // configured value
    ...(hasAudience ? { audience: issuer.audience } : {}),
    clockTolerance: deps.clockSkewSeconds,
    // Injected clock, not jose's `Date.now()`, so expiry is testable
    currentDate: deps.clock.now(),
  };

  let verifiedPayload: Record<string, unknown>;
  try {
    const result = await jwtVerify(encodedJws, key, options);
    verifiedPayload = result.payload as Record<string, unknown>;
  } catch (cause) {
    // jose checks claims after verifying the signature
    throw ap2Rejected(
      classifyJoseFailure(cause),
      { ...context, cause, fromSignedContent: signedClaimFailure(cause) },
      notValidYet(cause) ? 'none' : 'invalid_credential',
    );
  }
  const verified = { ...context, fromSignedContent: true };

  let claims: Record<string, unknown>;
  try {
    // Against the VERIFIED payload: the decoded one would match disclosures
    // against digests nobody signed
    claims = (await getClaims(verifiedPayload, decoded.disclosures, hasher)) as Record<
      string,
      unknown
    >;
  } catch (cause) {
    // A disclosure that fails resolution can be corrected on another attempt
    throw ap2Rejected('malformed_presentation', { ...verified, cause }, 'none');
  }

  const mandate = delegatedMandate(claims, verified);
  // This verifier rejects KB-JWTs, so it cannot check a `cnf` holder-key
  // binding. Reject the mandate rather than ignore the binding.
  if (claims['cnf'] !== undefined || mandate['cnf'] !== undefined) {
    throw ap2Rejected('unsupported_mandate_type', verified, 'unresolved_constraint');
  }
  requireClosedCheckoutMandate(mandate, verified);
  // Closed mandates cannot carry constraints this verifier does not evaluate
  if (mandate['constraints'] !== undefined) {
    throw ap2Rejected('unsupported_mandate_type', verified, 'unresolved_constraint');
  }
  requireFreshness([verifiedPayload, mandate], deps, verified);

  return { issuer: issuer.issuer, claims: mandate, signedToken: encodedJws };
}

/** What the verifier enforces beyond the signature */
export interface MandatePolicy {
  readonly trust: TrustStore;
  readonly clock: Clock;
  readonly clockSkewSeconds: number;
  /** Refuse a mandate with no `aud` */
  readonly requireAudience?: boolean;
  /** Refuse a mandate with no `exp`, at the top level or in the mandate content */
  readonly requireExpiry?: boolean;
}

/**
 * Read the single object in `delegate_payload` after resolving disclosures.
 * The reference SDK discloses this element. If zero or multiple objects
 * are present, omit the receipt: a later presentation can disclose one.
 */
function delegatedMandate(
  claims: Record<string, unknown>,
  context: Ap2ErrorContext,
): Record<string, unknown> {
  const delegated = claims['delegate_payload'];
  // One shape only: claims at the top level are refused, not read a second way
  if (!Array.isArray(delegated)) throw ap2Rejected('unsupported_mandate_type', context, 'none');
  const disclosed = delegated.filter(isRecord);
  const [only] = disclosed;
  if (disclosed.length !== 1 || only === undefined) {
    throw ap2Rejected('invalid_claims', context, 'none');
  }
  return only;
}

/**
 * Matched on jose's stable error `code`, not its message. A client is owed
 * "expired" versus "did not verify"; anything finer describes our checks back
 * to whoever is probing them.
 */
function classifyJoseFailure(
  cause: unknown,
): 'expired' | 'wrong_audience' | 'invalid_claims' | 'invalid_signature' {
  const code = (cause as { code?: unknown })?.code;
  if (code === 'ERR_JWT_EXPIRED') return 'expired';
  if (code === 'ERR_JWT_CLAIM_VALIDATION_FAILED') {
    const { claim, reason } = cause as { claim?: unknown; reason?: unknown };
    if (claim === 'aud') return 'wrong_audience';
    // `invalid` is jose's reason for a time claim that is not a number
    if (claim === 'nbf' || claim === 'exp')
      return reason === 'invalid' ? 'invalid_claims' : 'expired';
  }
  return 'invalid_signature';
}

/**
 * Classify jose errors from verified JWT claims for receipt storage.
 * Audience and issuer mismatches depend on local configuration.
 */
export function signedClaimFailure(cause: unknown): boolean {
  const { code, claim } = (cause ?? {}) as Record<string, unknown>;
  if (code === 'ERR_JWT_EXPIRED') return true;
  return code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' && claim !== 'aud' && claim !== 'iss';
}

/** True when jose rejects the JWT because `nbf` is still in the future */
export function notValidYet(cause: unknown): boolean {
  const { code, claim, reason } = (cause ?? {}) as Record<string, unknown>;
  return code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' && claim === 'nbf' && reason === 'check_failed';
}

// Decode the header and payload solely to classify a refusal
function decodeUnverified(
  jwt: string,
): { header: Record<string, unknown>; payload: Record<string, unknown> } | undefined {
  try {
    return { header: decodeProtectedHeader(jwt), payload: decodeJwt(jwt) };
  } catch {
    return undefined;
  }
}

// Check for a decodable JWT that declares sha-256 or relies on that default
function soundJwt(jwt: string): boolean {
  const algorithm = decodeUnverified(jwt)?.payload['_sd_alg'];
  if (algorithm === undefined) return decodeUnverified(jwt) !== undefined;
  return typeof algorithm === 'string' && algorithm.toLowerCase() === AP2_DIGEST_ALGORITHM;
}

// Recognize a delegation hop by its type or its link to the preceding token
function isDelegationHop(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): boolean {
  return (
    KEY_BOUND_TYPES.has(String(header['typ'])) ||
    payload['sd_hash'] !== undefined ||
    payload['issuer_jwt_hash'] !== undefined
  );
}

/**
 * Check `exp`, `nbf` and `iat` on the signed token and the disclosed mandate.
 * `jose` checks only the token's time claims. AP2 requires none of them;
 * policy can require `exp` in either location.
 */
function requireFreshness(
  sources: readonly Record<string, unknown>[],
  deps: MandatePolicy,
  context: Ap2ErrorContext,
): void {
  const nowSeconds = Math.floor(deps.clock.now().getTime() / 1000);
  let expires = false;
  for (const claims of sources) {
    const exp = claims['exp'];
    const iat = claims['iat'];
    if (exp !== undefined) {
      if (typeof exp !== 'number')
        throw ap2Rejected('invalid_claims', context, 'invalid_credential');
      if (exp <= nowSeconds - deps.clockSkewSeconds) {
        throw ap2Rejected('expired', context, 'invalid_credential');
      }
      expires = true;
    }
    // Omit a receipt for a token that may pass once its `nbf` is reached
    const nbf = claims['nbf'];
    if (nbf !== undefined) {
      if (typeof nbf !== 'number')
        throw ap2Rejected('invalid_claims', context, 'invalid_credential');
      if (nbf > nowSeconds + deps.clockSkewSeconds) throw ap2Rejected('expired', context, 'none');
    }
    if (iat !== undefined) {
      if (typeof iat !== 'number')
        throw ap2Rejected('invalid_claims', context, 'invalid_credential');
      // A future `iat` may also pass on a later attempt
      if (iat > nowSeconds + deps.clockSkewSeconds) throw ap2Rejected('expired', context, 'none');
    }
  }
  // Omit a receipt because another presentation may disclose the required `exp`
  if (!expires && deps.requireExpiry === true) throw ap2Rejected('invalid_claims', context, 'none');
}

// Require `mandate.checkout.1`. Omit a receipt if a missing `vct` could
// have been withheld.
function requireClosedCheckoutMandate(
  claims: Record<string, unknown>,
  context: Ap2ErrorContext,
): void {
  const vct = claims['vct'];
  if (vct !== AP2_CHECKOUT_MANDATE_VCT) {
    throw ap2Rejected(
      'unsupported_mandate_type',
      context,
      vct === undefined
        ? 'none'
        : vct === OPEN_CHECKOUT_MANDATE_VCT
          ? 'unresolved_constraint'
          : 'invalid_mandate',
    );
  }
}
