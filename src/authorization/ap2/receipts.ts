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
import { redactedErrorText } from '../../core/errors';
import type { StoreGroupMethods } from '../../core/store-method-groups';
import { AP2_SIGNING_ALGORITHM } from './constants';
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

const PAID_NOT_DELIVERED = 'The payment settled, but the purchase was not delivered.';

/** Final payment outcome for a reserved mandate. Experimental */
export type Ap2FinalOutcome = 'success' | 'paid_not_delivered';

/** Result of signing and storing a final receipt. Experimental */
export interface Ap2IssuedReceipt {
  /** The compact JWS, when available */
  readonly receipt?: string;
  /** True when the receipt was signed but could not be stored */
  readonly storeFailed: boolean;
}

/**
 * Issues a receipt for a reserved mandate's final outcome. Signing and
 * write failures resolve with an `Ap2IssuedReceipt`. Experimental and
 * subject to change in a minor release.
 */
export interface Ap2ReceiptIssuer {
  issue(
    reservationId: string,
    outcome: Ap2FinalOutcome,
    context: { readonly requestId: string; readonly transactionId: string },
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
  function claimsOf(entry: Entry, description: string): Record<string, unknown> {
    const base = {
      status: entry.status === 'success' ? 'Success' : 'Error',
      iss: issuer,
      iat: Math.floor(clock.now().getTime() / 1000),
      reference: entry.reference,
    };
    if (entry.status === 'success') return { ...base, order_id: entry.transactionId };
    return {
      ...base,
      error: entry.error,
      error_description: description,
      ...(entry.transactionId !== undefined
        ? { agent_commerce: { transaction_id: entry.transactionId } }
        : {}),
    };
  }

  async function sign(entry: Entry, description: string, requestId?: string) {
    try {
      return await new SignJWT(claimsOf(entry, description))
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

  return {
    async issue(reservationId, outcome, context) {
      if (!reservationId.startsWith(REFERENCE_PREFIX)) {
        logger.error(
          { requestId: context.requestId },
          'AP2 reservation id is not a mandate reference; no Checkout Receipt was issued',
        );
        return { storeFailed: false };
      }
      const reference = reservationId.slice(REFERENCE_PREFIX.length);
      const entry: Entry =
        outcome === 'success'
          ? { reference, status: 'success', transactionId: context.transactionId }
          : {
              reference,
              status: 'error',
              error: 'paid_not_delivered',
              transactionId: context.transactionId,
            };
      const receipt = await sign(entry, PAID_NOT_DELIVERED, context.requestId);
      if (receipt === undefined) return { storeFailed: false };
      return { receipt, storeFailed: !(await put(entry, receipt, context.requestId)) };
    },

    async storedOutcome(presentation, context) {
      let stored: AuthorizationReceiptRecord | undefined;
      try {
        stored = await store.getAuthorizationReceipt(receiptReference(presentation));
      } catch (cause) {
        return ap2Unavailable('receipt store could not be read', { ...context, cause });
      }
      if (stored === undefined) return undefined;
      if (stored.status === 'error' && stored.error !== 'paid_not_delivered') {
        if (!isAp2RejectionReason(stored.reason)) {
          return ap2Unavailable('stored receipt names an unknown refusal', context);
        }
        return withDetails(ap2Rejected(stored.reason, context, 'none'), {
          ap2Error: stored.error,
          authorizationReceipt: stored.receipt,
        });
      }
      return withDetails(ap2Replayed('consumed', context), {
        authorizationReceipt: stored.receipt,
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
      const receipt = await sign(entry, refused.message, context.requestId);
      if (receipt !== undefined && refusal.stored) await put(entry, receipt, context.requestId);
      return withDetails(refused, {
        ap2Error: refusal.error,
        ...(receipt !== undefined ? { authorizationReceipt: receipt } : {}),
      });
    },
  };
}
