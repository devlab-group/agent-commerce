import type { PaymentMethodName } from '../../domain/common';
import type {
  PaymentLifecycle,
  PaymentProvider,
  PaymentRequirement,
  PaymentResult,
  PaymentSettlementContext,
  PaymentUncertainOutcome,
} from '../../domain/payment';
import { CommerceError, isCommerceError } from '../../errors';
import { isRecord } from '../../is-record';
import { settlesAfterBackend } from '../settlement-order';

/** The pipeline default for providers using the 2.12 `settle` contract */
export const LEGACY_LIFECYCLE: PaymentLifecycle = Object.freeze({
  verification: 'separate',
  settlement: 'synchronous',
  committed: 'on-charge',
  final: 'on-settled',
  uncertainOutcomes: Object.freeze(['not-submitted', 'unconfirmed'] as const),
  retryAfterRejection: false,
});

/** Use the provider's lifecycle when it supplies both `lifecycle` and `charge` */
export function lifecycleOf(provider: PaymentProvider): PaymentLifecycle {
  return provider.lifecycle !== undefined && provider.charge !== undefined
    ? provider.lifecycle
    : LEGACY_LIFECYCLE;
}

/** The charge outcome used by the pipeline, including any error it caught */
export type ChargeResult =
  | { readonly status: 'settled'; readonly result: PaymentResult }
  | { readonly status: 'rejected'; readonly result: PaymentResult }
  | { readonly status: 'not-submitted'; readonly reason: string; readonly cause?: unknown }
  | {
      readonly status: 'unconfirmed';
      readonly reason?: string;
      readonly externalReference?: string;
      readonly cause?: unknown;
    }
  | { readonly status: 'pending'; readonly externalReference: string };

/**
 * Use `charge` for a declared lifecycle and `settle` for a legacy provider.
 * A throw from `charge` or an invalid charge outcome becomes `unconfirmed`.
 */
export async function chargeWith(
  provider: PaymentProvider,
  context: PaymentSettlementContext,
): Promise<ChargeResult> {
  if (provider.lifecycle === undefined || provider.charge === undefined) {
    return settleLegacy(provider, context);
  }
  let outcome: unknown;
  try {
    outcome = await provider.charge(context);
  } catch (error) {
    return thrown(error);
  }
  return declared(outcome, provider.lifecycle);
}

// Preserve 2.12.1 behavior by mapping returned statuses other than `settled`
// to `rejected` and honoring a throw that reports non-submission
async function settleLegacy(
  provider: PaymentProvider,
  context: PaymentSettlementContext,
): Promise<ChargeResult> {
  let result: PaymentResult;
  try {
    result = await provider.settle(context);
  } catch (error) {
    const reason = notSubmittedReason(error);
    return reason !== undefined ? { status: 'not-submitted', reason, cause: error } : thrown(error);
  }
  return result.status === 'settled'
    ? { status: 'settled', result }
    : { status: 'rejected', result };
}

// The provider may have submitted the payment before throwing, even if the error has no hash
function thrown(error: unknown): ChargeResult {
  const hash = isCommerceError(error) ? error.details?.['transactionHash'] : undefined;
  return {
    status: 'unconfirmed',
    ...(error instanceof Error ? { reason: error.message } : {}),
    ...(typeof hash === 'string' ? { externalReference: hash } : {}),
    cause: error,
  };
}

// Fall back to `unconfirmed` if the result conflicts with the verdict or the
// uncertain outcome is invalid for this lifecycle
function declared(outcome: unknown, lifecycle: PaymentLifecycle): ChargeResult {
  const value = isRecord(outcome) ? outcome : {};
  const status = value['status'];
  const result = isRecord(value['result'])
    ? (value['result'] as unknown as PaymentResult)
    : undefined;
  if (status === 'settled' && result?.status === 'settled') return { status, result };
  if (status === 'rejected' && result?.status === 'rejected') return { status, result };
  const reason = nonEmpty(value['reason']);
  const reference = nonEmpty(value['externalReference']);
  const listed = (name: PaymentUncertainOutcome) => lifecycle.uncertainOutcomes.includes(name);
  if (status === 'not-submitted' && reason !== undefined && listed('not-submitted')) {
    return { status, reason };
  }
  if (status === 'pending' && reference !== undefined && listed('pending')) {
    return { status, externalReference: reference };
  }
  return {
    status: 'unconfirmed',
    ...(reason !== undefined ? { reason } : {}),
    ...(reference !== undefined ? { externalReference: reference } : {}),
  };
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

// Read the reason from an error that explicitly reports non-submission
function notSubmittedReason(error: unknown): string | undefined {
  if (!isCommerceError(error) || error.details?.['settlementNotSubmitted'] !== true) {
    return undefined;
  }
  const reason = error.details['reason'];
  return typeof reason === 'string' ? reason : 'settlement_not_submitted';
}

/** Require atomic rails to verify and charge before the backend call */
export function assertSettlementOrder(
  provider: PaymentProvider,
  requirement: PaymentRequirement,
  ids: { readonly requestId: string; readonly resourceId: string },
): void {
  if (lifecycleOf(provider).verification === 'atomic' && settlesAfterBackend(requirement)) {
    throw new CommerceError(
      'CONFIG_INVALID',
      `Payment provider "${provider.name}" verifies and charges in one step and cannot settle after the backend`,
      { ...ids, details: { provider: provider.name, paymentFlow: 'authorization' } },
    );
  }
}

const FIELD_VALUES: Readonly<Record<string, readonly unknown[]>> = {
  verification: ['separate', 'atomic'],
  settlement: ['synchronous', 'asynchronous'],
  committed: ['on-charge', 'on-settled'],
  final: ['on-settled', 'external'],
  retryAfterRejection: [true, false],
};
const OUTCOMES: readonly unknown[] = ['not-submitted', 'unconfirmed', 'pending'];

/** Validate provider lifecycle declarations and reject scorers for atomic rails */
export function assertLifecycles(
  providers: readonly PaymentProvider[],
  scorerNames: readonly PaymentMethodName[],
): void {
  for (const provider of providers) {
    const problem = lifecycleProblem(provider);
    if (problem !== undefined) {
      throw new CommerceError('CONFIG_INVALID', `Payment provider "${provider.name}" ${problem}`, {
        details: { provider: provider.name },
      });
    }
  }
  for (const name of scorerNames) {
    const provider = providers.find((candidate) => candidate.name === name);
    if (provider !== undefined && lifecycleOf(provider).verification === 'atomic') {
      throw new CommerceError(
        'CONFIG_INVALID',
        `A payment scorer cannot score "${name}": it verifies and charges in one step`,
        { details: { provider: name } },
      );
    }
  }
}

function lifecycleProblem(provider: PaymentProvider): string | undefined {
  const lifecycle: unknown = provider.lifecycle;
  const charges = typeof provider.charge === 'function';
  if (lifecycle === undefined) return charges ? 'implements charge without a lifecycle' : undefined;
  if (!charges) return 'declares a lifecycle without charge';
  if (!isRecord(lifecycle)) return 'declares a lifecycle that is not an object';
  for (const [field, allowed] of Object.entries(FIELD_VALUES)) {
    if (!allowed.includes(lifecycle[field])) return `declares an unknown lifecycle.${field}`;
  }
  const outcomes = lifecycle['uncertainOutcomes'];
  if (!Array.isArray(outcomes) || outcomes.some((outcome) => !OUTCOMES.includes(outcome))) {
    return 'declares an unknown lifecycle.uncertainOutcomes entry';
  }
  const asynchronous = lifecycle['settlement'] === 'asynchronous';
  if (outcomes.includes('pending') !== asynchronous) {
    return asynchronous
      ? 'settles asynchronously but does not list the pending outcome'
      : 'lists the pending outcome but settles synchronously';
  }
  if (
    (asynchronous || lifecycle['final'] === 'external') &&
    typeof provider.reconcile !== 'function'
  ) {
    return 'needs reconcile for asynchronous settlement or external finality';
  }
  if (
    lifecycle['committed'] === 'on-settled' &&
    (outcomes.includes('unconfirmed') || outcomes.includes('pending'))
  ) {
    return 'commits only on settlement but lists an unconfirmed or pending outcome';
  }
  return undefined;
}
