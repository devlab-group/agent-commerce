/**
 * Experimental scoring for eligible x402 EIP-3009 payments using Sharp Trust
 * API 2.6.0. The payment waits for one advisory `POST /v2/score` after
 * verification and before settlement. For successful scores, the scorer
 * sends reports to `/v1/outcomes` in the background once settlement succeeds
 * or its outcome is uncertain.
 */
import type { Clock, CommerceEvent, Logger } from '../../../core';
import type { PaymentScorer } from '../../../core/execution/pipeline/context';
import type { DeploymentMode } from '../networks';
import type { Offer } from '../provider/types';
import { checkSharpLabsOptions, type SharpLabsOptions } from './options';
import { createOutcomeTracker, type Report } from './outcomes';
import { readScore, scoreRequest } from './score';
import { type Answer, createTransport } from './transport';

export {
  SHARP_LABS_DEFAULT_TIMEOUT_MS,
  SHARP_LABS_URL,
  type SharpLabsOptions,
} from './options';

// Background reports have a separate deadline from the score request
const OUTCOME_TIMEOUT_MS = 5_000;

export interface SharpLabsContext {
  readonly offers: readonly Offer[];
  readonly offersFor: (resourceId: string) => readonly Offer[];
  readonly deploymentMode: DeploymentMode;
  readonly maxTimeoutSeconds: number;
  readonly clock: Clock;
  readonly logger: Logger;
}

export function createSharpLabs(options: SharpLabsOptions, ctx: SharpLabsContext): PaymentScorer {
  const { url, timeoutMs } = checkSharpLabsOptions(
    options,
    {
      deploymentMode: ctx.deploymentMode,
      maxTimeoutSeconds: ctx.maxTimeoutSeconds,
      scoresAnOffer: ctx.offers.some(
        (offer) => offer.family === 'evm' && offer.method === 'eip3009',
      ),
    },
    'x402 provider: sharpLabs',
  );
  const origin = new URL(url).origin;
  const transport = createTransport(url, options.apiKey);
  const tracker = createOutcomeTracker();
  const inFlight = new Set<Promise<void>>();
  const logScore = failureLog(ctx.logger, origin, 'Sharp Labs score failed; the payment continues');
  const logOutcome = failureLog(ctx.logger, origin, 'Sharp Labs outcome report failed');
  let closing: Promise<void> | undefined;

  // Send reports for each transaction in order, starting with authorization.
  // Shutdown waits for the queued reports to finish.
  const chains = new Map<string, Promise<void>>();
  function send(report: Report): void {
    const previous = chains.get(report.transactionId) ?? Promise.resolve();
    const sent = previous
      .then(() => transport.post('/v1/outcomes', report.body, report.key, OUTCOME_TIMEOUT_MS))
      .then((answer) => {
        const stored = answer.kind === 'answer' && (answer.status === 200 || answer.status === 201);
        logOutcome(stored ? undefined : describe(answer), { kind: report.kind });
      });
    chains.set(report.transactionId, sent);
    inFlight.add(sent);
    void sent.finally(() => {
      inFlight.delete(sent);
      if (chains.get(report.transactionId) === sent) chains.delete(report.transactionId);
    });
  }

  return {
    name: 'sharp-labs',
    async score(input) {
      const request = scoreRequest(input, ctx.offersFor);
      if (request === undefined) return undefined;
      const entry = readScore(
        await transport.post('/v2/score', request.body, input.transactionId, timeoutMs),
      );
      if (entry.outcome === 'failed') {
        const { outcome: _, ...failure } = entry;
        logScore(failure, { requestId: input.requestId, transactionId: input.transactionId });
        return entry;
      }
      logScore(undefined);
      tracker.scored(
        input.transactionId,
        {
          decisionId: entry.decisionId,
          amountMinor: request.amountMinor,
          currency: request.currency,
        },
        ctx.clock.nowIso(),
      );
      return entry;
    },
    observe(event: CommerceEvent) {
      for (const report of tracker.observe(event)) send(report);
    },
    close() {
      closing ??= (async () => {
        // Drain any reports queued while waiting for the first batch
        while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
        transport.close();
      })();
      return closing;
    },
  };
}

function describe(answer: Answer): Readonly<Record<string, unknown>> {
  return answer.kind === 'answer'
    ? { reason: 'status', status: answer.status }
    : { reason: answer.kind };
}

// Warn on the first failure or a change in the failure. Log consecutive
// repeats at debug and reset after a successful response.
function failureLog(logger: Logger, origin: string, message: string) {
  let last: string | undefined;
  return (failure: Readonly<Record<string, unknown>> | undefined, fields = {}) => {
    const key = failure === undefined ? undefined : JSON.stringify(failure);
    const changed = key !== last;
    last = key;
    if (failure === undefined) return;
    const line = { origin, ...fields, ...failure };
    if (changed) logger.warn(line, message);
    else logger.debug(line, message);
  };
}
