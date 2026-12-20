// `createGateway()`: the Fastify server, usable with injected fakes and without `run.ts`

import type { IncomingMessage } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import type { GatewayConfig } from '../config';
import {
  type AuthorizationProvider,
  type BackendExecutor,
  type Clock,
  CommerceError,
  type CommerceResource,
  type EventSink,
  type ExecutionPipeline,
  type IdGenerator,
  type Logger,
  type PaymentProvider,
  type ProtocolAdapter,
  type ProtocolAdapterContext,
  type ReceiptStore,
  type ResourceRegistry,
  systemClock,
} from '../core';
import { PAYMENT_KEY_ENDPOINT_PREFIX } from '../core/domain/store-records';
import { describeError } from '../core/errors';
import {
  assertRetrySupport,
  createExecutionPipeline,
  createResourceRegistry,
  createStoreEventSink,
  HttpBackendExecutor,
} from '../core/execution';
import type { PaymentScorer } from '../core/execution/pipeline/context';
import { hasMethodGroup } from '../core/store-method-groups';
import { buildAccessControlHook } from './access-control';
import {
  type AdapterRuntime,
  MOUNT_BODY_LIMIT_BYTES,
  startAndMountAdapters,
  stopAdapters,
} from './adapters';
import { createDefaultIdGenerator } from './ids';
import { buildNotFoundHandler, createGatewayLogger, fastifyLoggerOptions } from './logger';
import { registerRoutes } from './routes';

const REQUEST_ID_HEADER = 'x-request-id';
// The audit request id is always minted: a caller-chosen one could repeat
// another flow's id and interleave its audit rows with that flow's. A
// caller's X-Request-Id in this bounded form survives only as the
// `clientRequestId` binding on the request's log lines.
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

function clientRequestIdOf(raw: IncomingMessage): string | undefined {
  const header = raw.headers[REQUEST_ID_HEADER];
  const value = Array.isArray(header) ? header[0] : header;
  return value !== undefined && CLIENT_REQUEST_ID_PATTERN.test(value) ? value : undefined;
}

export interface GatewayOptions {
  readonly config: GatewayConfig;
  readonly store: ReceiptStore;
  readonly paymentProviders: readonly PaymentProvider[];
  /** Defaults to none; each resource declares the methods it requires */
  readonly authorizationProviders?: readonly AuthorizationProvider[];
  readonly protocolAdapters: readonly ProtocolAdapter[];
  readonly logger?: Logger;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  /** Override for tests */
  readonly backend?: BackendExecutor;
}

export interface GatewayInstance {
  readonly pipeline: ExecutionPipeline;
  readonly resources: ResourceRegistry;
  listen(): Promise<{ url: string }>;
  /**
   * Stops accepting connections and drains in-flight requests before stopping
   * adapters, then resolves when both are done.
   */
  close(): Promise<void>;
  /** Fastify instance, for `.inject()` in tests */
  readonly server: FastifyInstance;
}

// Ingress labels a proof with `paymentMethods[0]`, while the pipeline selects
// the first method backed by a provider. Move backed methods first, preserving
// declared order within each group, so both paths select the same rail.
function withProviderBackedMethodsFirst(
  resource: CommerceResource,
  providers: readonly PaymentProvider[],
): CommerceResource {
  const backed = (method: string) => providers.some((provider) => provider.name === method);
  const ordered = [
    ...resource.paymentMethods.filter(backed),
    ...resource.paymentMethods.filter((method) => !backed(method)),
  ];
  return ordered.some((method, i) => method !== resource.paymentMethods[i])
    ? { ...resource, paymentMethods: ordered }
    : resource;
}

// Mark interrupted payment claims unresolved: a retry then returns 409 after a possible charge.
// Require getIdempotencyKey too: the retry gate cannot write payment claims without it, and older
// claim stores may ignore endpointPrefix and mark ACP claims unresolved.
async function recoverPaymentKeys(store: ReceiptStore, logger: Logger): Promise<void> {
  if (
    !hasMethodGroup(store, 'idempotency_claims') ||
    !hasMethodGroup(store, 'response_redelivery')
  ) {
    return;
  }
  let recovered: number;
  try {
    recovered = await store.recoverIdempotencyKeys({
      release: false,
      endpointPrefix: PAYMENT_KEY_ENDPOINT_PREFIX,
    });
  } catch (error) {
    throw new CommerceError('STORAGE_ERROR', 'Payment retry keys could not be recovered', {
      cause: error,
    });
  }
  if (recovered > 0) {
    logger.warn({ recovered }, 'Payment retry keys left in flight are now unresolved');
  }
}

function warnLegacyProviders(providers: readonly PaymentProvider[], logger: Logger): void {
  for (const provider of providers) {
    if (provider.lifecycle !== undefined) continue;
    logger.warn(
      { provider: provider.name },
      'Payment provider declares no lifecycle: settle() and its metadata conventions are deprecated, and 3.0.0 requires lifecycle and charge()',
    );
  }
}

// Read optional scoring hooks from provider instances outside the frozen PaymentProvider interface
function providerScorers(providers: readonly PaymentProvider[]): [string, PaymentScorer][] {
  return providers.flatMap((provider) => {
    const { scorer } = provider as { readonly scorer?: PaymentScorer };
    return scorer === undefined ? [] : [[provider.name, scorer]];
  });
}

// Notify scorers after the store sink attempts to write each event
function observedBy(sink: EventSink, scorers: readonly PaymentScorer[], logger: Logger): EventSink {
  if (scorers.length === 0) return sink;
  return {
    async emit(event) {
      await sink.emit(event);
      for (const scorer of scorers) {
        try {
          scorer.observe(event);
        } catch (error) {
          logger.error(
            { err: describeError(error), scorer: scorer.name, eventType: event.type },
            'Payment scorer failed to observe an event',
          );
        }
      }
    },
  };
}

export async function createGateway(options: GatewayOptions): Promise<GatewayInstance> {
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? createDefaultIdGenerator();
  const logger = options.logger ?? createGatewayLogger({ name: options.config.merchant.id }).core;
  const backend = options.backend ?? new HttpBackendExecutor({ logger });

  const authorizationProviders = options.authorizationProviders ?? [];
  warnLegacyProviders(options.paymentProviders, logger);

  const resources = createResourceRegistry(
    options.config.resources.map((resource) =>
      withProviderBackedMethodsFirst(resource, options.paymentProviders),
    ),
  );
  // Validate retry dependencies before accepting requests. Recover payment keys even
  // when no resource enables redelivery; removing the option then leaves no keys in flight.
  for (const resource of resources.list()) {
    assertRetrySupport(resource, options.store, options.config.merchant.publicBaseUrl);
  }
  await recoverPaymentKeys(options.store, logger);

  const scored = providerScorers(options.paymentProviders);
  const scorers = scored.map(([, scorer]) => scorer);
  const events = observedBy(
    createStoreEventSink({ store: options.store, logger }),
    scorers,
    logger,
  );
  const pipeline = createExecutionPipeline({
    resources,
    paymentProviders: options.paymentProviders,
    authorizationProviders,
    store: options.store,
    backend,
    events,
    logger,
    clock,
    ids,
    deployment: options.config.merchant.publicBaseUrl,
    scorers: Object.fromEntries(scored),
  });

  const server = Fastify({
    // Same cap as adapter mounts, which enforce it on the socket instead
    bodyLimit: MOUNT_BODY_LIMIT_BYTES,
    genReqId: () => ids.next('req'),
    childLoggerFactory: (parent, bindings, childOptions, rawReq) => {
      const clientRequestId = clientRequestIdOf(rawReq);
      return parent.child(
        clientRequestId !== undefined ? { ...bindings, clientRequestId } : bindings,
        childOptions,
      );
    },
    logger: fastifyLoggerOptions({ name: `${options.config.merchant.id}-http` }),
  });

  // Fastify's default 404 handler logs the raw URL, query string included
  server.setNotFoundHandler(buildNotFoundHandler());

  // Check Host except for GET and HEAD /health, then apply CORS before handlers.
  // allowedOrigins defaults to [], which rejects requests with an Origin header.
  // Operator routes register their own admin-token hook in routes.ts.
  server.addHook(
    'onRequest',
    buildAccessControlHook({
      publicBaseUrl: options.config.merchant.publicBaseUrl,
      allowedOrigins: options.config.server.allowedOrigins,
    }),
  );

  const adapterRuntimes: AdapterRuntime[] = [];

  registerRoutes({
    server,
    config: options.config,
    pipeline,
    resources,
    store: options.store,
    paymentProviders: options.paymentProviders,
    authorizationProviders,
    clock,
    adapterRuntimes,
    logger,
  });

  const context: ProtocolAdapterContext = {
    pipeline,
    resources,
    events,
    logger,
    clock,
    ids,
    publicBaseUrl: options.config.merchant.publicBaseUrl,
  };

  const started = await startAndMountAdapters({
    server,
    adapters: options.protocolAdapters,
    context,
    logger,
    clock,
  });
  adapterRuntimes.push(...started);

  await server.ready();

  return {
    pipeline,
    resources,
    async listen(): Promise<{ url: string }> {
      const url = await server.listen({
        port: options.config.server.port,
        host: options.config.server.host,
      });
      return { url };
    },
    async close(): Promise<void> {
      // Drain requests before adapters close stores they may still use.
      // Node's initial close() sweep misses sockets that become idle later;
      // sweep again to avoid waiting for their keep-alive timeout.
      const sweep = setInterval(() => server.server.closeIdleConnections(), 100);
      sweep.unref();
      try {
        await server.close();
      } finally {
        clearInterval(sweep);
      }
      await stopAdapters(adapterRuntimes, logger);
      // A2A background tasks can still queue reports while adapters stop
      await Promise.all(
        scorers.map((scorer) =>
          scorer.close().catch((error: unknown) => {
            logger.error(
              { err: describeError(error), scorer: scorer.name },
              'Payment scorer failed to close',
            );
          }),
        ),
      );
    },
    server,
  };
}
