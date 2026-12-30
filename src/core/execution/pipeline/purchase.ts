// Identify purchases by their input fields and report duplicate payments
import type { CommerceResource } from '../../domain/resource';
import { CommerceError } from '../../errors';
import type { Clock } from '../../interfaces/runtime';
import type { PaymentAttemptReservation, ReceiptStore } from '../../interfaces/store';
import { isRecord } from '../../is-record';
import { inputDigest } from '../journal';

type UniquePurchase = NonNullable<NonNullable<CommerceResource['idempotency']>['uniquePurchase']>;

/** Store capability required to enforce `PaymentAttemptReservation.uniquePurchase` */
export const UNIQUE_PURCHASES_CAPABILITY = 'unique-purchases';

/** Upper limit for `uniquePurchase.windowHours` (one year) */
export const MAX_PURCHASE_WINDOW_HOURS = 8760;

/**
 * Return the resource's `uniquePurchase` rule, or `undefined` if it's disabled.
 * Throw `CONFIG_INVALID` for an empty field list, an invalid window or a store
 * that lacks the required capability.
 */
export function assertUniquePurchaseSupport(
  resource: CommerceResource,
  store: ReceiptStore,
  requestId?: string,
): UniquePurchase | undefined {
  const rule = resource.idempotency?.uniquePurchase;
  if (rule === undefined) return undefined;
  const invalid = (problem: string) =>
    new CommerceError(
      'CONFIG_INVALID',
      `Resource "${resource.id}" sets idempotency.uniquePurchase ${problem}`,
      { ...(requestId !== undefined ? { requestId } : {}), resourceId: resource.id },
    );
  const { fields, windowHours: hours } = rule;
  if (fields.length === 0) throw invalid('without fields');
  if (
    hours !== undefined &&
    !(Number.isInteger(hours) && hours >= 1 && hours <= MAX_PURCHASE_WINDOW_HOURS)
  ) {
    throw invalid(`with windowHours outside 1 to ${MAX_PURCHASE_WINDOW_HOURS}`);
  }
  // A store that ignores `uniquePurchase` could accept a second payment
  if (!store.descriptor.capabilities.includes(UNIQUE_PURCHASES_CAPABILITY)) {
    throw invalid(`on a store without the "${UNIQUE_PURCHASES_CAPABILITY}" capability`);
  }
  return rule;
}

/**
 * Build the purchase key and optional settlement cutoff from the resource's
 * rule, or return `undefined` if `uniquePurchase` is disabled. The same invoice
 * keeps its key when the payer, rail or public base URL changes.
 */
export function purchaseOf(
  resource: CommerceResource,
  store: ReceiptStore,
  clock: Clock,
  validInput: unknown,
  requestId: string,
): PaymentAttemptReservation['uniquePurchase'] {
  const rule = assertUniquePurchaseSupport(resource, store, requestId);
  if (rule === undefined) return undefined;
  const invalid = (message: string) =>
    new CommerceError('INPUT_INVALID', message, { requestId, resourceId: resource.id });

  const values: [string, unknown][] = rule.fields.map((field) => {
    let value: unknown = validInput;
    for (const name of field.split('.')) {
      if (!isRecord(value) || !Object.hasOwn(value, name)) {
        throw invalid(`Input for resource "${resource.id}" has no "${field}" to name the purchase`);
      }
      value = value[name];
    }
    return [field, value];
  });
  const key = inputDigest({ resourceId: resource.id, fields: Object.fromEntries(values) });
  if (key === undefined) {
    throw invalid(
      `Input for resource "${resource.id}" is not I-JSON, so it cannot name a purchase`,
    );
  }
  const { windowHours } = rule;
  return {
    key,
    ...(windowHours !== undefined
      ? {
          settledAfter: new Date(
            clock.now().getTime() - windowHours * 60 * 60 * 1000,
          ).toISOString(),
        }
      : {}),
  };
}

export interface PurchaseRefusal {
  /** The buyer's 409 response, without a challenge or the earlier attempt's ID */
  readonly error: CommerceError;
  /** Event data for operators, including the earlier attempt's ID when available */
  readonly data: { readonly reason: string; readonly attemptId?: string };
}

const REFUSALS = {
  paid: {
    reason: 'purchase_already_paid',
    message: 'This purchase has already been paid',
  },
  pending: {
    reason: 'purchase_payment_pending',
    message: 'An earlier payment for this purchase is still pending',
  },
} as const;

/**
 * Split a purchase conflict into a buyer response and operator event data.
 * Return `undefined` for other errors.
 */
export function purchaseRefusal(error: CommerceError): PurchaseRefusal | undefined {
  if (error.code !== 'PAYMENT_REPLAYED') return undefined;
  const purchase = error.details?.['purchase'];
  if (!isRecord(purchase)) return undefined;
  const { reason, message } = REFUSALS[purchase['status'] === 'settled' ? 'paid' : 'pending'];
  const attemptId = purchase['attemptId'];
  return {
    error: new CommerceError('PAYMENT_REPLAYED', message, {
      ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
      ...(error.resourceId !== undefined ? { resourceId: error.resourceId } : {}),
      details: { reason },
    }),
    data: { reason, ...(typeof attemptId === 'string' ? { attemptId } : {}) },
  };
}
