/**
 * Experimental scoring for eligible x402 EIP-3009 payments using Sharp Trust
 * API 2.6.0. The payment waits for one advisory `POST /v2/score` after
 * verification and before settlement. For successful scores, the scorer
 * sends reports to `/v1/outcomes` in the background.
 */
import type { Clock, CommerceEvent, Logger } from '../../../core';
import { CommerceError } from '../../../core';
import type { PaymentScorer } from '../../../core/execution/pipeline/context';
import { unsafeServiceUrl } from '../guardrails';
import type { DeploymentMode } from '../networks';
import type { Offer } from '../provider/types';
import { createOutcomeTracker, type Report } from './outcomes';
import { readScore, scoreRequest } from './score';
import { type Answer, createTransport } from './transport';

/** Sharp Labs' production API */
export const SHARP_LABS_URL = 'https://api.trust.sharp-labs.com';

/** Default time budget for scoring, including authorization checks and the network round trip */
export const SHARP_LABS_DEFAULT_TIMEOUT_MS = 500;

// Background reports have a separate deadline from the score request
const OUTCOME_TIMEOUT_MS = 5_000;

/** Experimental. Sharp Labs payment scoring for the provider's EIP-3009 offers */
export interface SharpLabsOptions {
  /** Sharp Trust API key, sent only in the `Authorization` header */
  readonly apiKey: string;
  /** Defaults to 500 ms. Must be shorter than the payment timeout set by `maxTimeoutSeconds` */
  readonly timeoutMs?: number;
  /** Defaults to Sharp's API. Override it for a proxy or test server */
  readonly url?: string;
}

export interface SharpLabsContext {
  readonly offers: readonly Offer[];
  readonly offersFor: (resourceId: string) => readonly Offer[];
  readonly deploymentMode: DeploymentMode;
  readonly maxTimeoutSeconds: number;
  readonly clock: Clock;
  readonly logger: Logger;
}

export function createSharpLabs(options: SharpLabsOptions, ctx: SharpLabsContext): PaymentScorer {
  const { url, timeoutMs } = checkOptions(options, ctx);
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
      send(
        tracker.scored(
          input.transactionId,
          {
            decisionId: entry.decisionId,
            amountMinor: request.amountMinor,
            currency: request.currency,
          },
          ctx.clock.nowIso(),
        ),
      );
      return entry;
    },
    observe(event: CommerceEvent) {
      const report = tracker.observe(event);
      if (report !== undefined) send(report);
    },
    close() {
      closing ??= Promise.all([...inFlight]).then(() => transport.close());
      return closing;
    },
  };
}

function checkOptions(
  options: SharpLabsOptions,
  ctx: SharpLabsContext,
): { url: string; timeoutMs: number } {
  const invalid = (message: string) =>
    new CommerceError('CONFIG_INVALID', `x402 provider: sharpLabs.${message}`);
  if (typeof options.apiKey !== 'string' || options.apiKey.trim() === '') {
    throw invalid('apiKey is blank');
  }
  const url = options.url ?? SHARP_LABS_URL;
  // Use the origin in diagnostics because a proxy path may contain a credential
  const problem = unsafeServiceUrl(url, ctx.deploymentMode);
  if (problem === 'unparseable') throw invalid('url is not a valid URL');
  const origin = new URL(url).origin;
  if (problem === 'query') {
    throw invalid(
      `url (${origin}) has a query string or fragment, which the API routes would land inside`,
    );
  }
  if (problem !== undefined) {
    throw invalid(
      `url (${origin}) must use https, or http to a local or private host off mainnet: the API key and payment authorizations would travel unencrypted`,
    );
  }
  const timeoutMs = options.timeoutMs ?? SHARP_LABS_DEFAULT_TIMEOUT_MS;
  const ceiling = ctx.maxTimeoutSeconds * 1000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs >= ceiling) {
    throw invalid(
      `timeoutMs must be an integer from 1 to ${ceiling - 1}, below maxTimeoutSeconds (got ${timeoutMs})`,
    );
  }
  if (!ctx.offers.some((offer) => offer.family === 'evm' && offer.method === 'eip3009')) {
    throw invalid('apiKey is set, but no offer uses EIP-3009, the only payments Sharp Labs scores');
  }
  return { url, timeoutMs };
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
