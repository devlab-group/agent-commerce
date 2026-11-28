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
  /** Tracks a scored payment and returns its `authorization` report */
  scored(transactionId: string, scored: Scored, at: string): Report;
  /** Return a report when the event warrants one. Stop tracking on a terminal event */
  observe(event: CommerceEvent): Report | undefined;
}

// Tracking lives in memory, so a crash loses pending reports
export function createOutcomeTracker(): OutcomeTracker {
  const tracked = new Map<string, Scored & { settled: boolean }>();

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
      tracked.set(transactionId, { ...scored, settled: false });
      return report(transactionId, scored, 'authorization', at);
    },
    observe(event) {
      const id = event.transactionId;
      const entry = id === undefined ? undefined : tracked.get(id);
      if (id === undefined || entry === undefined) return undefined;
      switch (event.type) {
        case 'payment.settled':
          // Keep the entry so an upfront payment can report a later backend failure
          entry.settled = true;
          return report(id, entry, 'settlement', event.at);
        case 'payment.rejected':
          tracked.delete(id);
          return event.data?.['reason'] === 'settlement-uncertain'
            ? report(id, entry, 'settlement_uncertain', event.at)
            : undefined;
        case 'backend.failed':
          tracked.delete(id);
          return entry.settled ? report(id, entry, 'paid_not_delivered', event.at) : undefined;
        case 'resource.delivered':
          tracked.delete(id);
          return undefined;
        default:
          return undefined;
      }
    },
  };
}
