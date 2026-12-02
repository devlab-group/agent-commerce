/**
 * Sign AP2 Checkout Receipts with the dedicated key. Keep the first stored
 * receipt for each mandate and look it up before verification.
 *
 * Preserve the purchase or refusal outcome if signing or storage fails.
 * Log either failure. Omit the receipt when signing fails, and return
 * the signed receipt when the write fails.
 */
import { SignJWT } from 'jose';
import type { AuthorizationReceiptRecord, Clock, CommerceError, Logger } from '../../core';
import { isCommerceError } from '../../core';
import { AUTHORIZATION_RECEIPT_DETAIL } from '../../core/domain/wire';
import { redactedErrorText } from '../../core/errors';
import type { StoreGroupMethods } from '../../core/store-method-groups';
import { type AP2_JWK_CURVE, type AP2_KEY_TYPE, AP2_SIGNING_ALGORITHM } from './constants';
import {
  type Ap2ErrorContext,
  ap2Rejected,
  ap2Replayed,
  ap2Unavailable,
  isAp2RejectionReason,
  refusalOf,
  withDetails,
} from './errors';
import { type ReceiptSigningKey, receiptReference } from './receipt-key';

// An AP2 reservation id is the mandate reference, which carries this prefix
const REFERENCE_PREFIX = 'sha256:';

/** Result of signing and storing a final receipt. Experimental */
export interface Ap2IssuedReceipt {
  /** The compact JWS, when available */
  readonly receipt?: string;
  /** True when the receipt was signed but could not be stored */
  readonly storeFailed: boolean;
}

/** Public JWK used to verify Checkout Receipts. Experimental. */
export interface Ap2ReceiptPublicKey {
  readonly kty: typeof AP2_KEY_TYPE;
  readonly crv: typeof AP2_JWK_CURVE;
  readonly x: string;
  readonly y: string;
  /** RFC 7638 thumbprint used as the receipt header's `kid` */
  readonly kid: string;
  readonly alg: typeof AP2_SIGNING_ALGORITHM;
  readonly use: 'sig';
}

/**
 * Issues the `Success` receipt for a reserved mandate whose payment settled,
 * with `delivered` false when the buyer never received the response.
 * Signing and write failures resolve with an `Ap2IssuedReceipt`.
 * Experimental and subject to change in a minor release.
 */
export interface Ap2ReceiptIssuer {
  /** Value this issuer writes to each receipt's `iss` claim */
  readonly issuer: string;
  /** Verification key published through `/.well-known/agent-commerce` */
  readonly publicKey: Ap2ReceiptPublicKey;
  issue(
    reservationId: string,
    purchase: {
      readonly requestId: string;
      readonly transactionId: string;
      readonly delivered: boolean;
    },
  ): Promise<Ap2IssuedReceipt>;
}

export interface Ap2Receipts extends Ap2ReceiptIssuer {
  /** Return the refusal or replay error for a mandate with a stored receipt */
  storedOutcome(presentation: string, context: Ap2ErrorContext): Promise<CommerceError | undefined>;
  /** Add receipt details to an eligible refusal */
  attach(error: unknown, presentation: string, context: Ap2ErrorContext): Promise<unknown>;
}

export interface Ap2ReceiptsOptions {
  readonly key: ReceiptSigningKey;
  readonly issuer: string;
  readonly store: StoreGroupMethods<'authorization_receipts'>;
  readonly clock: Clock;
  readonly logger: Logger;
}

type Entry = Omit<AuthorizationReceiptRecord, 'method' | 'receipt' | 'createdAt'>;

export function createAp2Receipts(options: Ap2ReceiptsOptions): Ap2Receipts {
  const { key, issuer, store, clock, logger } = options;

  // Omit inapplicable claims. The schema rejects null for optional string fields.
  function claimsOf(entry: Entry, claims: Record<string, unknown>): Record<string, unknown> {
    return {
      status: entry.status === 'success' ? 'Success' : 'Error',
      iss: issuer,
      iat: Math.floor(clock.now().getTime() / 1000),
      reference: entry.reference,
      ...claims,
    };
  }

  async function sign(entry: Entry, claims: Record<string, unknown>, requestId?: string) {
    try {
      return await new SignJWT(claimsOf(entry, claims))
        .setProtectedHeader({ alg: AP2_SIGNING_ALGORITHM, typ: 'JWT', kid: key.kid })
        .sign(key.privateKey);
    } catch (err) {
      logger.error(
        { err: redactedErrorText(err), requestId },
        'AP2 Checkout Receipt signing failed; the response goes out without one',
      );
      return undefined;
    }
  }

  // The store keeps the first receipt written for a reference
  async function put(entry: Entry, receipt: string, requestId?: string): Promise<boolean> {
    try {
      const kept = await store.putAuthorizationReceipt({
        method: 'ap2',
        ...entry,
        receipt,
        createdAt: clock.nowIso(),
      });
      if (kept.receipt !== receipt) {
        logger.warn(
          {
            requestId,
            reference: entry.reference,
            kept: kept.error ?? kept.status,
            issued: entry.error ?? entry.status,
          },
          'A Checkout Receipt is already stored for this mandate; it stays',
        );
      }
      return true;
    } catch (err) {
      logger.error(
        { err: redactedErrorText(err), requestId, reference: entry.reference },
        'AP2 Checkout Receipt could not be stored',
      );
      return false;
    }
  }

  const { kty, crv, x, y } = key.publicJwk;
  return {
    issuer,
    publicKey: { kty, crv, x, y, kid: key.kid, alg: AP2_SIGNING_ALGORITHM, use: 'sig' },
    async issue(reservationId, purchase) {
      if (!reservationId.startsWith(REFERENCE_PREFIX)) {
        logger.error(
          { requestId: purchase.requestId },
          'AP2 reservation id is not a mandate reference; no Checkout Receipt was issued',
        );
        return { storeFailed: false };
      }
      const reference = reservationId.slice(REFERENCE_PREFIX.length);
      const entry: Entry = { reference, status: 'success', transactionId: purchase.transactionId };
      // `Success` even undelivered: the payment spent the mandate, and AP2
      // agents read an `Error` receipt as leave to present an overlapping one
      const receipt = await sign(
        entry,
        {
          order_id: purchase.transactionId,
          ...(purchase.delivered ? {} : { agent_commerce: { delivered: false } }),
        },
        purchase.requestId,
      );
      if (receipt === undefined) return { storeFailed: false };
      return { receipt, storeFailed: !(await put(entry, receipt, purchase.requestId)) };
    },

    async storedOutcome(presentation, context) {
      let stored: AuthorizationReceiptRecord | undefined;
      try {
        stored = await store.getAuthorizationReceipt(receiptReference(presentation));
      } catch (cause) {
        return ap2Unavailable('receipt store could not be read', { ...context, cause });
      }
      if (stored === undefined) return undefined;
      if (stored.status === 'error') {
        if (!isAp2RejectionReason(stored.reason)) {
          return ap2Unavailable('stored receipt names an unknown refusal', context);
        }
        return withDetails(ap2Rejected(stored.reason, context, 'none'), {
          ap2Error: stored.error,
          [AUTHORIZATION_RECEIPT_DETAIL]: stored.receipt,
        });
      }
      return withDetails(ap2Replayed('consumed', context), {
        [AUTHORIZATION_RECEIPT_DETAIL]: stored.receipt,
      });
    },

    async attach(error, presentation, context) {
      const refusal = isCommerceError(error) ? refusalOf(error) : undefined;
      if (refusal === undefined) return error;
      const refused = error as CommerceError;
      const reason = refused.details?.['reason'];
      // No transaction: a refusal precedes the payment attempt that creates its record
      const entry: Entry = {
        reference: receiptReference(presentation),
        status: 'error',
        error: refusal.error,
        ...(typeof reason === 'string' ? { reason } : {}),
      };
      // Use the fixed client message as the receipt's error description
      const receipt = await sign(
        entry,
        { error: refusal.error, error_description: refused.message },
        context.requestId,
      );
      if (receipt !== undefined && refusal.stored) await put(entry, receipt, context.requestId);
      return withDetails(refused, {
        ap2Error: refusal.error,
        ...(receipt !== undefined ? { [AUTHORIZATION_RECEIPT_DETAIL]: receipt } : {}),
      });
    },
  };
}
