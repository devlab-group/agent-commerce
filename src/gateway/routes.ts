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
} from '../core';
import { AUTHORIZATION_RECEIPT_HEADER, authorizationReceiptOf } from '../core/domain/wire';
import { toLogInfo } from '../core/errors';
import { journalOf, resolveManually } from '../core/execution/reconcile';
import { isRecord } from '../core/is-record';
import { carrierOf, type HttpAnswer, httpChallenge, httpProofs } from '../payments/carriers';
import {
  encodeHeaderDocument,
  settlementFailure,
  settlementResponse,
  settlementResponseFromDetails,
} from '../payments/payment-response';
import { buildOperatorTokenHook, HEALTH_PATH } from './access-control';
import type { AdapterRuntime } from './adapters';
import { toPublicResource } from './public-resource';
import { createReadinessProbe } from './readiness';
import { buildWellKnownDocument } from './well-known';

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
    {
      preParsing: async (request, _reply, payload) => {
        const resource = options.resources.get((request.params as { id: string }).id);
        // Capture the original body for MPP challenge binding whenever the
        // resource lists MPP, regardless of rail order
        const derive = resource?.paymentMethods
          .map((method) => carrierOf(method)?.http.requestMetadata)
          .find((candidate) => candidate !== undefined);
        return derive !== undefined ? payload.pipe(bodyMetadataStream(request, derive)) : payload;
      },
    },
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

// Keep carrier metadata alongside the request while Fastify parses the body
const bodyMetadata = new WeakMap<FastifyRequest, Readonly<Record<string, unknown>>>();

// Pass the body through unchanged and derive metadata after reading it
function bodyMetadataStream(
  request: FastifyRequest,
  derive: (body: Uint8Array) => Readonly<Record<string, unknown>>,
): Transform {
  const chunks: Buffer[] = [];
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      if (chunks.length > 0) bodyMetadata.set(request, derive(Buffer.concat(chunks)));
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

    // A resource without rails needs no proof. Otherwise prefer an offered
    // proof and pass through an unoffered one if it is the only kind supplied,
    // so the pipeline can explain why it issued another challenge.
    const proofs = resource.paymentMethods.length > 0 ? httpProofs(request.raw) : [];
    const offered = proofs.filter(({ method }) => resource.paymentMethods.includes(method));
    const payment = offered[0] ?? proofs[0];
    // Use the first listed rail for errors and retry keys until a proof selects a rail
    paymentMethod = offered[0]?.method ?? resource.paymentMethods[0];
    if (offered.length > 1) {
      throw new CommerceError('INPUT_INVALID', 'Send one payment proof per request', {
        requestId: request.id,
        resourceId,
        details: { reason: 'multiple_payment_credentials' },
      });
    }
    // Read a separate retry key, such as MPP's `Idempotency-Key`, when redelivery is enabled
    const retryKey =
      resource.idempotency?.redelivery !== undefined
        ? carrierOf(paymentMethod)?.http.retryKey?.(request.headers, {
            requestId: request.id,
            resourceId,
          })
        : undefined;

    // Its own header rather than a reserved body field: HTTP already carries
    // the payment proof out of band, and an authorization inside the body
    // would have to survive every backend input-binding mode intact
    const authorization = parseAuthorizationHeader(
      request.headers[AUTHORIZATION_HEADER],
      request.id,
    );

    const metadata = bodyMetadata.get(request);
    const canonicalRequest: CanonicalRequest = {
      requestId: request.id,
      resourceId,
      input: request.body ?? {},
      protocol: 'http',
      receivedAt: options.clock.nowIso(),
      ...(payment !== undefined ? { payment } : {}),
      ...(retryKey !== undefined ? { retryKey } : {}),
      ...(authorization !== undefined ? { authorization } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    };

    const outcome = await options.pipeline.execute(canonicalRequest);

    if (outcome.kind === 'payment-required') {
      // A challenge is per-request (fresh nonce window, fresh expiry). Caching
      // one would hand a later buyer an expired offer.
      reply.header('cache-control', 'no-store');
      sendAnswer(reply, httpChallenge(outcome, request.headers));
      return;
    }

    if (outcome.payment) {
      reply.header(
        PAYMENT_RESPONSE_HEADER,
        encodeHeaderDocument(settlementResponse(outcome.payment)),
      );
      reply.headers(
        carrierOf(outcome.payment.provider)?.http.paid?.(outcome.payment, outcome) ?? {},
      );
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

function sendAuthorizationReceipt(reply: FastifyReply, receipt: string | undefined): void {
  if (receipt !== undefined) reply.header(AUTHORIZATION_RECEIPT_HEADER, receipt);
}

function sendInvokeError(
  reply: FastifyReply,
  error: CommerceError,
  paymentMethod: PaymentMethodName | undefined,
): void {
  const details = error.details;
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
  // Keep a 402 challenge out of caches shared with later buyers
  if (error.httpStatus === 402 && isRecord(details?.['challenge'])) {
    reply.header('cache-control', 'no-store');
  }
  sendAnswer(
    reply,
    carrierOf(paymentMethod)?.http.refusal(error) ?? {
      status: error.httpStatus,
      headers: {},
      body: toErrorEnvelope(error),
    },
  );
}

function sendAnswer(reply: FastifyReply, answer: HttpAnswer): void {
  reply.headers(answer.headers).status(answer.status).send(answer.body);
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
