/**
 * The gateway's own HTTP surface (docs/contracts.md "Gateway HTTP surface").
 * Adapter mounting (e.g. `/mcp`) is handled separately in adapters.ts.
 */

import { Transform } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { GatewayConfig } from '../config';
import {
  AUTHORIZATION_HEADER,
  type AuthorizationProvider,
  type CanonicalRequest,
  type Clock,
  CommerceError,
  type ExecutionPipeline,
  type Logger,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  type PaymentMethodName,
  type PaymentProvider,
  parseAuthorizationHeader,
  type ReceiptStore,
  type ResourceRegistry,
  TRANSACTION_STATES,
  type Transaction,
  toCommerceError,
  toErrorEnvelope,
  toPaymentRequiredEnvelope,
} from '../core';
import { AUTHORIZATION_RECEIPT_HEADER, authorizationReceiptOf } from '../core/domain/wire';
import { toLogInfo } from '../core/errors';
import { journalOf, resolveManually } from '../core/execution/reconcile';
import { isUsableIdempotencyKey } from '../core/idempotency-key';
import { isRecord } from '../core/is-record';
import { mppProblem, mppProblemDetail } from '../payments/mpp/problems';
import { CONTENT_DIGEST_METADATA_KEY, contentDigest } from '../payments/mpp/transport';
import {
  settlementFailure,
  settlementResponse,
  settlementResponseFromDetails,
  x402ErrorCode,
  x402RefusalStatus,
} from '../payments/x402/transport';
import { buildOperatorTokenHook, HEALTH_PATH } from './access-control';
import type { AdapterRuntime } from './adapters';
import { toPublicResource } from './public-resource';
import { createReadinessProbe } from './readiness';
import { buildWellKnownDocument } from './well-known';

// Legacy x402 proof header; this gateway accepts v2 only
const X402_V1_PAYMENT_HEADER = 'x-payment';

// Bound resolve JSON separately from core's per-field text limits
const RESOLVE_BODY_LIMIT_BYTES = 4096;
const RESOLVE_FIELDS: readonly string[] = [
  'status',
  'actor',
  'reason',
  'externalReference',
  'confirmExpired',
];
// Maximum events returned with a transaction, newest first
const TRANSACTION_EVENT_LIMIT = 50;

export interface RegisterRoutesOptions {
  readonly server: FastifyInstance;
  readonly config: GatewayConfig;
  readonly pipeline: ExecutionPipeline;
  readonly resources: ResourceRegistry;
  readonly store: ReceiptStore;
  readonly paymentProviders: readonly PaymentProvider[];
  readonly authorizationProviders: readonly AuthorizationProvider[];
  readonly clock: Clock;
  readonly adapterRuntimes: readonly AdapterRuntime[];
  readonly logger: Logger;
}

export function registerRoutes(options: RegisterRoutesOptions): void {
  const { server } = options;

  // `adapterRuntimes` is filled in place once adapters start, so the probe
  // reads the live list
  const readinessProbe = createReadinessProbe({
    store: options.store,
    adapterRuntimes: options.adapterRuntimes,
    paymentProviders: options.paymentProviders,
    authorizationProviders: options.authorizationProviders,
    clock: options.clock,
    logger: options.logger,
  });

  // GET and HEAD on this route skip the Host check in access-control.ts
  server.get(HEALTH_PATH, async () => ({ status: 'ok' }));

  server.get('/ready', async (_request, reply) => {
    const readiness = await readinessProbe.check();
    reply.status(readiness.ready ? 200 : 503);
    return readiness;
  });

  server.get('/.well-known/agent-commerce', async () =>
    buildWellKnownDocument({
      config: options.config,
      paymentProviders: options.paymentProviders,
      authorizationProviders: options.authorizationProviders,
      store: options.store,
      adapters: await readinessProbe.adapterHealth(),
      paymentHealth: await readinessProbe.paymentHealth(),
    }),
  );

  // List provider-backed rails in challenge order
  const backed = (method: string) =>
    options.paymentProviders.some((provider) => provider.name === method);
  server.get('/api/resources', async () => ({
    resources: options.resources.list().map((resource) => {
      const listed = toPublicResource(resource);
      return { ...listed, paymentMethods: listed.paymentMethods.filter(backed) };
    }),
  }));

  server.post(
    '/api/resources/:id/invoke',
    { preParsing: async (request, _reply, payload) => payload.pipe(digestingStream(request)) },
    async (request, reply) => {
      await handleInvoke(request, reply, options);
    },
  );

  // Require the admin token on each operator route below
  const tokenHook = buildOperatorTokenHook(options.config.server.adminToken);

  server.get(
    '/api/receipts',
    { onRequest: tokenHook },
    ledgerHandler('receipts', (list, query) =>
      options.store.listReceipts(
        parseFlag(query['undelivered'], 'undelivered') ? { ...list, undelivered: true } : list,
      ),
    ),
  );
  server.get(
    '/api/events',
    { onRequest: tokenHook },
    ledgerHandler('events', (list) => options.store.listEvents(list)),
  );
  server.get(
    '/api/payment-attempts',
    { onRequest: tokenHook },
    ledgerHandler('paymentAttempts', (list, query) =>
      options.store.listPaymentAttempts(
        parseFlag(query['uncertain'], 'uncertain') ? { ...list, uncertain: true } : list,
      ),
    ),
  );

  const { store, clock } = options;
  const journal = () => journalOf(store);
  const withAge = (transaction: Transaction) => ({
    ...transaction,
    ageSeconds: Math.max(
      0,
      Math.floor((clock.now().getTime() - Date.parse(transaction.createdAt)) / 1000),
    ),
  });

  server.get(
    '/api/transactions',
    { onRequest: tokenHook },
    operatorHandler(async (request) => {
      const query = request.query as Record<string, unknown>;
      const limit = parseLimit(query['limit']);
      const state = parseText(query['state']);
      if (state !== undefined && !(TRANSACTION_STATES as readonly string[]).includes(state)) {
        throw new CommerceError('INPUT_INVALID', `Unknown transaction state "${state}"`, {
          details: { field: 'state' },
        });
      }
      const requestId = parseText(query['requestId']);
      const cursor = parseText(query['cursor']);
      const page = await journal().listTransactions({
        ...(limit !== undefined ? { limit } : {}),
        ...(parseFlag(query['unresolved'], 'unresolved') ? { unresolved: true } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      });
      return {
        transactions: page.transactions.map(withAge),
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      };
    }),
  );

  server.get(
    '/api/transactions/:id',
    { onRequest: tokenHook },
    operatorHandler(async (request) => {
      const id = (request.params as { id: string }).id;
      const transaction = await journal().getTransaction(id);
      if (transaction === undefined) {
        throw new CommerceError('RESOURCE_NOT_FOUND', `Transaction "${id}" was not found`);
      }
      // Reclaimed attempts may be archived; getPaymentAttempt searches both tables
      const [attempt, receipt, events] = await Promise.all([
        journal().getPaymentAttempt(transaction.payment.attemptId),
        transaction.receiptId !== undefined ? store.getReceipt(transaction.receiptId) : undefined,
        store.listEvents({ requestId: transaction.requestId, limit: TRANSACTION_EVENT_LIMIT }),
      ]);
      return {
        transaction: withAge(transaction),
        ...(attempt !== undefined ? { attempt } : {}),
        ...(receipt !== undefined ? { receipt } : {}),
        events,
      };
    }),
  );

  server.post(
    '/api/payment-attempts/:id/resolve',
    { onRequest: tokenHook, bodyLimit: RESOLVE_BODY_LIMIT_BYTES },
    operatorHandler(async (request) => {
      const result = await resolveManually({
        store,
        authorizationProviders: options.authorizationProviders,
        clock,
        logger: options.logger,
        attemptId: (request.params as { id: string }).id,
        ...parseResolveBody(request.body),
      });
      if (!result.resolved) {
        // The attempt's current state conflicts with the request
        throw new CommerceError('INPUT_INVALID', result.message, {
          httpStatus: 409,
          details: { reason: result.refusal, attemptStatus: result.attempt.status },
        });
      }
      return {
        attempt: result.attempt,
        ...(result.hold !== undefined ? { hold: result.hold } : {}),
      };
    }),
  );
}

// Reject unknown fields and invalid types; core validates field values
function parseResolveBody(body: unknown): {
  status: string;
  actor: string;
  reason: string;
  externalReference?: string;
  confirmExpired?: boolean;
} {
  if (!isRecord(body)) {
    throw new CommerceError('INPUT_INVALID', 'The request body must be a JSON object');
  }
  const field = (name: string, type: 'string' | 'boolean', required: boolean) => {
    const value = body[name];
    if ((value === undefined && required) || (value !== undefined && typeof value !== type)) {
      throw new CommerceError('INPUT_INVALID', `Field "${name}" must be a ${type}`, {
        details: { field: name },
      });
    }
  };
  const unknownField = Object.keys(body).find((name) => !RESOLVE_FIELDS.includes(name));
  if (unknownField !== undefined) {
    throw new CommerceError('INPUT_INVALID', `Unknown field "${unknownField}"`, {
      details: { field: unknownField },
    });
  }
  field('status', 'string', true);
  field('actor', 'string', true);
  field('reason', 'string', true);
  field('externalReference', 'string', false);
  field('confirmExpired', 'boolean', false);
  return body as ReturnType<typeof parseResolveBody>;
}

// Keep a digest of each invoke body's original bytes through parsing.
const bodyDigests = new WeakMap<FastifyRequest, string>();

// Forward each body chunk unchanged and record the digest at the end.
function digestingStream(request: FastifyRequest): Transform {
  const chunks: Buffer[] = [];
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      if (chunks.length > 0) bodyDigests.set(request, contentDigest(Buffer.concat(chunks)));
      callback();
    },
  });
}

// Convert thrown errors to error envelopes with their mapped HTTP status
function operatorHandler<T>(
  handle: (request: FastifyRequest, reply: FastifyReply) => Promise<T>,
): (request: FastifyRequest, reply: FastifyReply) => Promise<T | undefined> {
  return async (request, reply) => {
    try {
      return await handle(request, reply);
    } catch (error) {
      const commerceError = toCommerceError(error);
      reply.status(commerceError.httpStatus).send(toErrorEnvelope(commerceError));
      return undefined;
    }
  };
}

// List one page of receipts, events or payment attempts
function ledgerHandler<K extends string>(
  key: K,
  list: (options: { limit?: number }, query: Record<string, unknown>) => Promise<unknown>,
): (request: FastifyRequest, reply: FastifyReply) => Promise<Record<K, unknown> | undefined> {
  return operatorHandler(async (request) => {
    const query = request.query as Record<string, unknown>;
    const limit = parseLimit(query['limit']);
    const page = await list(limit !== undefined ? { limit } : {}, query);
    return { [key]: page } as Record<K, unknown>;
  });
}

async function handleInvoke(
  request: FastifyRequest,
  reply: FastifyReply,
  options: RegisterRoutesOptions,
): Promise<void> {
  const resourceId = (request.params as { id: string }).id;
  // Track the selected rail so errors use its payment headers
  let paymentMethod: PaymentMethodName | undefined;

  try {
    const resource = options.resources.get(resourceId);
    if (!resource?.exposedVia.includes('http')) {
      throw new CommerceError('RESOURCE_NOT_FOUND', `Resource "${resourceId}" was not found`, {
        requestId: request.id,
        resourceId,
      });
    }

    // createGateway puts provider-backed methods first, so this label matches
    // the rail selected by the pipeline. Without a method, drop the proof
    // instead of inventing a rail; the pipeline receives an unpaid request.
    paymentMethod = resource.paymentMethods[0];
    const paymentValue = paymentProof(request, paymentMethod);
    const payment =
      paymentValue !== undefined && paymentMethod !== undefined
        ? { method: paymentMethod, payload: paymentValue }
        : undefined;
    // MPP carries its retry key in Idempotency-Key, separately from the credential
    const retryKey =
      paymentMethod === 'mpp' && resource.idempotency?.redelivery !== undefined
        ? mppRetryKey(request, resourceId)
        : undefined;

    // Its own header rather than a reserved body field: HTTP already carries
    // the payment proof out of band, and an authorization inside the body
    // would have to survive every backend input-binding mode intact
    const authorization = parseAuthorizationHeader(
      request.headers[AUTHORIZATION_HEADER],
      request.id,
    );

    const digest = bodyDigests.get(request);
    const canonicalRequest: CanonicalRequest = {
      requestId: request.id,
      resourceId,
      input: request.body ?? {},
      protocol: 'http',
      receivedAt: options.clock.nowIso(),
      ...(payment !== undefined ? { payment } : {}),
      ...(retryKey !== undefined ? { retryKey } : {}),
      ...(authorization !== undefined ? { authorization } : {}),
      ...(digest !== undefined ? { metadata: { [CONTENT_DIGEST_METADATA_KEY]: digest } } : {}),
    };

    const outcome = await options.pipeline.execute(canonicalRequest);

    if (outcome.kind === 'payment-required') {
      const envelope = toPaymentRequiredEnvelope(outcome);
      if (envelope.payment.provider === 'mpp') {
        const challenge = envelope.payment.envelope?.['wwwAuthenticate'];
        if (typeof challenge === 'string') reply.header('www-authenticate', challenge);
      } else if (envelope.payment.envelope !== undefined) {
        // v2 clients read this header. A v1-only proof gets a challenge
        // naming the unsupported version; the body keeps the full envelope.
        const v1Only =
          request.headers[X402_V1_PAYMENT_HEADER] !== undefined &&
          request.headers[PAYMENT_HEADER] === undefined;
        reply.header(
          PAYMENT_REQUIRED_HEADER,
          encodeHeaderDocument(
            v1Only
              ? { ...envelope.payment.envelope, error: 'invalid_x402_version' }
              : envelope.payment.envelope,
          ),
        );
      }
      // A challenge is per-request (fresh nonce window, fresh expiry). Caching
      // one would hand a later buyer an expired offer.
      reply.header('cache-control', 'no-store');
      if (envelope.payment.provider === 'mpp') {
        // Use Problem Details for unpaid MPP requests and refusals
        const { status: _envelopeStatus, ...members } = envelope;
        reply
          .header('content-type', 'application/problem+json')
          .status(402)
          .send({
            ...mppProblem(envelope.code, 402),
            status: 402,
            detail: envelope.message,
            ...members,
          });
        return;
      }
      reply.status(402).send(envelope);
      return;
    }

    if (outcome.payment) {
      reply.header(
        PAYMENT_RESPONSE_HEADER,
        encodeHeaderDocument(settlementResponse(outcome.payment)),
      );
      const receipt = outcome.payment.metadata?.['receipt'];
      // On redelivery, send Payment-Receipt only for 2xx responses. Preserve the
      // original-delivery behavior for compatibility.
      const success = outcome.backendStatus >= 200 && outcome.backendStatus < 300;
      if (
        outcome.payment.provider === 'mpp' &&
        typeof receipt === 'string' &&
        (success || outcome.redelivered !== true)
      ) {
        reply.header('payment-receipt', receipt);
      }
      // Payment headers identify this buyer's payment; MPP also requires
      // private caching for responses carrying `Payment-Receipt`
      reply.header('cache-control', 'private');
    }
    sendAuthorizationReceipt(reply, authorizationReceiptOf(outcome));
    // Mark redelivery with the same replay header as ACP
    if (outcome.redelivered === true) reply.header('idempotent-replayed', 'true');
    const contentType = relayedContentType(outcome.headers?.['content-type'], outcome.body);
    if (contentType !== undefined) reply.type(contentType);
    if (typeof outcome.body === 'string') {
      // Text from the backend, a page included, must not run as the gateway's origin
      reply.header('content-security-policy', 'sandbox');
      reply.header('x-content-type-options', 'nosniff');
    }
    reply.status(outcome.backendStatus).send(outcome.body);
  } catch (error) {
    const commerceError = toCommerceError(error);
    // Preserve the cause chain omitted from responses. Log 5xx failures at warn
    // and other errors at debug to limit noise from unauthenticated requests.
    const entry = { resourceId, requestId: request.id, err: toLogInfo(commerceError) };
    if (commerceError.httpStatus >= 500) {
      options.logger.warn(entry, 'http adapter: execution failed');
    } else {
      options.logger.debug(entry, 'http adapter: execution failed');
    }
    sendInvokeError(reply, commerceError, paymentMethod);
  }
}

// The backend's own Content-Type, when it is a text type that fits the body as
// relayed: a JSON type for a parsed JSON body, any other for a text body.
// Fastify sends text as text/plain otherwise, and refuses an object under a
// non-JSON type. The body always leaves as UTF-8, so a charset the backend
// named gives way.
function relayedContentType(header: string | undefined, body: unknown): string | undefined {
  if (header === undefined) return undefined;
  // Split on `;` outside quoted strings, so a quoted value keeps its own `;`
  const [essence = '', ...parameters] = (header.match(/(?:[^;"]|"(?:[^"\\]|\\.)*"?)+/g) ?? []).map(
    (part) => part.trim(),
  );
  const json = /[/+]json$/i.test(essence);
  if (!isTextType(essence) || json === (typeof body === 'string')) return undefined;
  const kept = parameters.filter(
    (parameter) => parameter !== '' && !/^charset\s*=/i.test(parameter),
  );
  return [essence, ...kept, 'charset=utf-8'].join('; ');
}

// The executor decodes every backend body as UTF-8, so a binary body has
// already changed by now and must not keep a binary type
function isTextType(essence: string): boolean {
  return (
    /^text\//i.test(essence) ||
    /[/+](?:json|xml)$/i.test(essence) ||
    /^application\/(?:java|ecma)script$/i.test(essence)
  );
}

// A provider outage is no verdict on the payment, so the client may retry the
// same proof after a short pause
const PROVIDER_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'PAYMENT_PROVIDER_UNAVAILABLE',
  'AUTHORIZATION_PROVIDER_UNAVAILABLE',
]);
const PROVIDER_RETRY_AFTER_SECONDS = 5;

// These codes and payment_identifier_ reasons produce MPP Problem Details
const MPP_PROBLEM_CODES: ReadonlySet<string> = new Set([
  'PAYMENT_INVALID',
  'PAYMENT_REPLAYED',
  'PAYMENT_SETTLEMENT_FAILED',
  'PAYMENT_PROVIDER_UNAVAILABLE',
]);

function sendAuthorizationReceipt(reply: FastifyReply, receipt: string | undefined): void {
  if (receipt !== undefined) reply.header(AUTHORIZATION_RECEIPT_HEADER, receipt);
}

function sendInvokeError(
  reply: FastifyReply,
  error: CommerceError,
  paymentMethod: PaymentMethodName | undefined,
): void {
  const details = error.details;
  const reason = typeof details?.['reason'] === 'string' ? details['reason'] : undefined;
  sendAuthorizationReceipt(reply, authorizationReceiptOf(error));
  if (PROVIDER_UNAVAILABLE_CODES.has(error.code)) {
    reply.header('retry-after', String(PROVIDER_RETRY_AFTER_SECONDS));
  }
  // Tell clients to wait before retrying an in-flight claim
  const retryAfter = details?.['retryAfterSeconds'];
  if (typeof retryAfter === 'number' && Number.isSafeInteger(retryAfter) && retryAfter >= 0) {
    reply.header('retry-after', String(retryAfter));
  }
  // Report a settled payment even if backend delivery fails. MPP forbids a
  // `Payment-Receipt` header on error responses, so send only this summary
  const settled = settlementResponseFromDetails(details);
  if (settled !== undefined) {
    reply.header(PAYMENT_RESPONSE_HEADER, encodeHeaderDocument(settled));
  }
  if (error.code === 'PAYMENT_SETTLEMENT_FAILED') {
    reply.header(PAYMENT_RESPONSE_HEADER, encodeHeaderDocument(settlementFailure(details)));
  }
  // Attach a fresh challenge to a 402 when the rail provides one
  const challenge = details?.['challenge'];
  if (error.httpStatus === 402 && isRecord(challenge)) {
    if (paymentMethod === 'mpp' && typeof challenge['wwwAuthenticate'] === 'string') {
      reply.header('www-authenticate', challenge['wwwAuthenticate']);
    } else if (paymentMethod === 'x402' && error.code !== 'PAYMENT_SETTLEMENT_FAILED') {
      // x402 includes the reason in the challenge; settlement refusals use
      // `PAYMENT-RESPONSE` alone
      reply.header(
        PAYMENT_REQUIRED_HEADER,
        encodeHeaderDocument({
          ...challenge,
          error: x402ErrorCode(error.code, details?.['reason'], details?.['network']),
        }),
      );
    }
    reply.header('cache-control', 'no-store');
  }

  const envelope = toErrorEnvelope(error);
  if (
    paymentMethod === 'mpp' &&
    (MPP_PROBLEM_CODES.has(error.code) || reason?.startsWith('payment_identifier_') === true)
  ) {
    // RFC 9457 `status` is the HTTP status, which replaces the envelope's
    // `status: 'error'`; the other envelope fields stay as extension members
    const { status: _envelopeStatus, ...members } = envelope;
    // draft-ietf-httpapi-idempotency-key-header-08 section 2.7 uses 422 for payload conflicts.
    // A client may treat 409 as "retry unchanged" and loop on a permanent conflict.
    const problemStatus = reason === 'payment_identifier_conflict' ? 422 : error.httpStatus;
    reply
      .header('content-type', 'application/problem+json')
      .status(problemStatus)
      .send({
        ...mppProblem(error.code, problemStatus, reason),
        status: problemStatus,
        // The reason token stays in `message` and `details.reason`
        detail: mppProblemDetail(reason, error.message),
        ...members,
      });
    return;
  }
  // Preserve the challenge when a missing Permit2 allowance changes 402 to 412
  const status =
    paymentMethod === 'x402'
      ? x402RefusalStatus(error.code, error.httpStatus, details?.['reason'])
      : error.httpStatus;
  reply.status(status).send(envelope);
}

// RFC 9651 section 4.2.5: a quoted string of printable ASCII, where only `"`
// and `\` are escaped
const SF_STRING = /^"((?:[\x20\x21\x23-\x5b\x5d-\x7e]|\\["\\])*)"$/;

// Accept Structured Field Strings from the Idempotency-Key draft and bare keys
// from ACP/Stripe clients. Normalize "abc" and abc to the same purchase key.
// The key unlocks a stored response, so validation errors must not quote it.
function mppRetryKey(request: FastifyRequest, resourceId: string): string | undefined {
  const value = request.headers['idempotency-key'];
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const key = trimmed.startsWith('"')
      ? SF_STRING.exec(trimmed)?.[1]?.replace(/\\(["\\])/g, '$1')
      : trimmed;
    if (key !== undefined && isUsableIdempotencyKey(key)) return key;
  }
  throw new CommerceError(
    'INPUT_INVALID',
    'The Idempotency-Key header must be 1 to 255 printable ASCII characters',
    { requestId: request.id, resourceId, details: { reason: 'payment_identifier_invalid' } },
  );
}

// Each rail has its own proof header. MPP uses HTTP authentication, and an
// `Authorization` value in another scheme is not a payment proof.
function paymentProof(
  request: FastifyRequest,
  method: PaymentMethodName | undefined,
): string | undefined {
  if (method === 'mpp') {
    const value = request.headers.authorization;
    return value !== undefined && /^Payment\s+\S/i.test(value) ? value : undefined;
  }
  const value = request.headers[PAYMENT_HEADER];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Base64 of a JSON document, the encoding every x402 v2 payment header uses.
 * Not imported from the x402 SDK: this module is reachable from the main
 * entry point, which must import no optional peer.
 */
function encodeHeaderDocument(document: unknown): string {
  return Buffer.from(JSON.stringify(document), 'utf8').toString('base64');
}

// Undefined when absent or unparseable, so the store applies its default. A
// parseable value below 1 is INPUT_INVALID, because SQLite reads a negative
// LIMIT as unbounded.
function parseLimit(value: unknown): number | undefined {
  if (Array.isArray(value)) return parseLimit(value[0]);
  let n: number | undefined;
  if (typeof value === 'number' && Number.isFinite(value)) n = Math.trunc(value);
  else if (typeof value === 'string' && value.length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) n = Math.trunc(parsed);
  }
  if (n === undefined) return undefined;
  if (n <= 0) {
    throw new CommerceError(
      'INPUT_INVALID',
      `Query parameter "limit" must be a positive integer (got ${n})`,
      {
        details: { field: 'limit' },
      },
    );
  }
  return n;
}

// The first value of a query parameter, or undefined when absent or empty
function parseText(value: unknown): string | undefined {
  if (Array.isArray(value)) return parseText(value[0]);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

// Reject invalid flags with INPUT_INVALID rather than returning an unfiltered list
function parseFlag(value: unknown, field: string): boolean {
  if (Array.isArray(value)) return parseFlag(value[0], field);
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new CommerceError('INPUT_INVALID', `Query parameter "${field}" must be true or false`, {
    details: { field },
  });
}
