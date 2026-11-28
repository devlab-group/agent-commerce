// Build outcome reports from pipeline events for payments Sharp Labs scored
import type { CommerceEvent } from '../../../core';
import { jsonInteger } from './transport';

export type OutcomeKind =
  | 'authorization'
  | 'settlement'
  | 'settlement_uncertain'
  | 'paid_not_delivered';

/** An outcome report keyed by `<transactionId>:<kind>` for idempotency */
export interface Report {
  readonly transactionId: string;
  readonly kind: OutcomeKind;
  readonly key: string;
  readonly body: Readonly<Record<string, unknown>>;
}

/** Decision ID, amount and currency shared by a transaction's reports */
export interface Scored {
  readonly decisionId: string;
  /** Exact base-unit amount as a decimal string */
  readonly amountMinor: string;
  readonly currency: string;
}

/** Cap on tracked payments. Adding one at capacity drops the oldest entry */
export const MAX_TRACKED = 10_000;

export interface OutcomeTracker {
  /** Track a payment and save the score's timestamp for its authorization report */
  scored(transactionId: string, scored: Scored, at: string): void;
  /** Return reports in send order and remove the payment on a terminal event */
  observe(event: CommerceEvent): readonly Report[];
}

/**
 * An `authorization` report reserves budget in Sharp (`budgetEffect: reserve`).
 * Wait for settlement to succeed or become uncertain before reporting it.
 * API 2.6.0 has no report kind to close that reservation if settlement fails
 * definitively or never starts. A crash clears the in-memory tracking state.
 */
export function createOutcomeTracker(): OutcomeTracker {
  const tracked = new Map<string, Scored & { scoredAt: string; settled: boolean }>();

  function report(transactionId: string, scored: Scored, kind: OutcomeKind, at: string): Report {
    const key = `${transactionId}:${kind}`;
    return {
      transactionId,
      kind,
      key,
      body: {
        kind,
        source_event_id: key,
        occurred_at: at,
        decision_id: scored.decisionId,
        psp_reference: transactionId,
        amount_minor: jsonInteger(scored.amountMinor),
        currency: scored.currency,
        // Authorization reports reflect gateway approval because the score is advisory
        ...(kind === 'authorization' ? { approved: true } : {}),
      },
    };
  }

  return {
    scored(transactionId, scored, at) {
      if (tracked.size >= MAX_TRACKED) {
        const oldest = tracked.keys().next().value;
        if (oldest !== undefined) tracked.delete(oldest);
      }
      tracked.set(transactionId, { ...scored, scoredAt: at, settled: false });
    },
    observe(event) {
      const id = event.transactionId;
      const entry = id === undefined ? undefined : tracked.get(id);
      if (id === undefined || entry === undefined) return [];
      const authorized = () => report(id, entry, 'authorization', entry.scoredAt);
      switch (event.type) {
        case 'payment.settled':
          // Keep tracking in case an upfront payment's backend call fails later
          entry.settled = true;
          return [authorized(), report(id, entry, 'settlement', event.at)];
        case 'payment.rejected':
          tracked.delete(id);
          return event.data?.['reason'] === 'settlement-uncertain'
            ? [authorized(), report(id, entry, 'settlement_uncertain', event.at)]
            : [];
        case 'backend.failed':
          tracked.delete(id);
          return entry.settled ? [report(id, entry, 'paid_not_delivered', event.at)] : [];
        case 'resource.delivered':
          tracked.delete(id);
          return [];
        default:
          return [];
      }
    },
  };
}
