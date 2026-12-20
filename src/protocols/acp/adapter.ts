/**
 * ACP (Agentic Commerce Protocol) adapter, experimental.
 *
 * Serves two paths: the configured mount (`/acp`), where the five stable
 * checkout routes live, and the specification-fixed `/.well-known/acp.json`,
 * declared through `additionalHttpRoutes` so the gateway needs no ACP-specific
 * routing.
 *
 * A request that passes every protocol guard runs its mapped resource through
 * the pipeline, under an idempotency claim when it carries a key. This file
 * never calls a merchant backend and never inspects a payment object.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type AdapterDescriptor,
  type AdapterHealth,
  type AdapterHttpRoute,
  type Clock,
  CommerceError,
  type CommerceResource,
  type DeliveredOutcome,
  type HttpProtocolAdapter,
  type ProtocolAdapterContext,
  type ReceiptStore,
  toCommerceError,
} from '../../core';
import { toLogInfo } from '../../core/errors';
import { hasMethodGroup, type StoreGroupMethods } from '../../core/store-method-groups';
import { PACKAGE_VERSION } from '../../version';
import { createBearerCheck } from '../http';
import { toCanonicalRequest } from './checkout-mapping';
import {
  ACP_CHECKOUT_OPERATIONS,
  ACP_IDEMPOTENCY_KEY_HEADER,
  ACP_IDEMPOTENT_REPLAYED_HEADER,
  ACP_IN_FLIGHT_RETRY_AFTER_SECONDS,
  ACP_REQUEST_ID_HEADER,
  ACP_WELL_KNOWN_PATH,
  type AcpCheckoutOperation,
} from './constants';
import { buildDescriptor } from './descriptor';
import { type AcpDiscoveryMetadata, buildAcpDiscoveryDocument } from './discovery';
import {
  type AcpFailure,
  type AcpResponseHeaders,
  acpFailure,
  writeAcpFailure,
  writeAcpJson,
} from './errors';
import { operationKey, requestFingerprint } from './idempotency/fingerprint';
import {
  type AcpIdempotencyClaim,
  type AcpIdempotencyScope,
  type AcpIdempotencyStore,
  type AcpStoredResponse,
  createAcpIdempotencyStore,
  warnOrphanedClaims,
} from './idempotency/store';
import {
  ACP_BODY_TOO_LARGE,
  type AcpGuardedRequest,
  acpEchoHeaders,
  guardAcpRequest,
} from './request-guards';
import {
  ACP_BUSY,
  type AcpResponse,
  asResponse,
  isMerchantRateLimit,
  mapCommerceErrorToAcp,
  toAcpResponse,
} from './response-mapping';
import { validateAcpDocument } from './validation';

// Discovery is fixed for the life of the process, so edge caches may keep it
const DISCOVERY_CACHE_CONTROL = 'public, max-age=3600';

// RFC 9110 §15.5.6 requires `Allow` on a 405. The merchant refused the request
// method, so list the remaining method on `/checkout_sessions/{id}` and use
// an empty value on POST-only routes.
const ALLOW_AFTER_MERCHANT_405: Readonly<Record<AcpCheckoutOperation, string>> = {
  createCheckoutSession: '',
  getCheckoutSession: 'POST',
  updateCheckoutSession: 'GET',
  completeCheckoutSession: '',
  cancelCheckoutSession: '',
};

/**
 * Whether this attempt could have changed anything at the merchant. `no` must
 * be proven, because only `no` frees an idempotency key for a retry; `unknown`
 * and `yes` are treated alike and differ only in the log.
 */
type MerchantReach = 'no' | 'unknown' | 'yes';

interface AcpCheckoutAttempt {
  readonly response: AcpResponse;
  readonly reached: MerchantReach;
}

/**
 * The codes the pipeline raises strictly before it calls the merchant. An
 * allowlist, so a new code counts as ambiguous rather than freeing a key.
 * `STORAGE_ERROR` is absent: the pipeline raises it only when reserving a
 * payment attempt, which a free checkout resource never does, so on this route
 * it can only be unexpected and counts as ambiguous.
 */
const PRE_BACKEND_ERROR_CODES: ReadonlySet<string> = new Set([
  'CONFIG_INVALID',
  'RESOURCE_NOT_FOUND',
  'INPUT_INVALID',
  'PROTOCOL_UNSUPPORTED',
  'GATEWAY_BUSY',
  'PAYMENT_REQUIRED',
  'PAYMENT_INVALID',
  'PAYMENT_REPLAYED',
  'PAYMENT_PROVIDER_UNAVAILABLE',
  'PAYMENT_SETTLEMENT_FAILED',
  'AUTHORIZATION_REQUIRED',
  'AUTHORIZATION_INVALID',
  'AUTHORIZATION_REPLAYED',
  'AUTHORIZATION_PROVIDER_UNAVAILABLE',
]);

// Treat merchant 429 as unprocessed and release the key. A 503 may follow
// partial work, so its outcome stays unknown.
function reachedFor(error: CommerceError): MerchantReach {
  return PRE_BACKEND_ERROR_CODES.has(error.code) || isMerchantRateLimit(error) ? 'no' : 'unknown';
}

function notReached(failure: AcpFailure): AcpCheckoutAttempt {
  return { response: asResponse(failure), reached: 'no' };
}

// Common dispatch interface for the receipt store and legacy file
interface IdempotencyBackend {
  claim(scope: AcpIdempotencyScope, fingerprint: string): Promise<AcpIdempotencyClaim>;
  complete(scope: AcpIdempotencyScope, response: AcpStoredResponse): Promise<void>;
  markUnresolved(scope: AcpIdempotencyScope): Promise<void>;
  release(scope: AcpIdempotencyScope): Promise<void>;
}

function backendOverReceiptStore(
  store: StoreGroupMethods<'idempotency_claims'>,
  clock: Clock,
  retentionHours: number,
): IdempotencyBackend {
  const retentionMs = retentionHours * 60 * 60 * 1000;
  return {
    claim: (scope, fingerprint) =>
      store.claimIdempotencyKey(
        scope,
        fingerprint,
        new Date(clock.now().getTime() + retentionMs).toISOString(),
      ),
    complete: (scope, { status, body }) =>
      store.updateIdempotencyKey(scope, { kind: 'completed', status, body }),
    markUnresolved: (scope) => store.updateIdempotencyKey(scope, { kind: 'unresolved' }),
    release: (scope) => store.updateIdempotencyKey(scope, { kind: 'released' }),
  };
}

function backendOverFileStore(store: AcpIdempotencyStore): IdempotencyBackend {
  return {
    claim: async (scope, fingerprint) => store.claim(scope, fingerprint),
    complete: async (scope, response) => store.complete(scope, response),
    markUnresolved: async (scope) => store.markUnresolved(scope),
    release: async (scope) => store.release(scope),
  };
}

export interface AcpAdapterOptions {
  readonly mountPath: string;
  /** The configured bearer token. Never logged, never echoed, never published */
  readonly token: string;
  /** Which canonical resource implements each ACP checkout operation */
  readonly operations: Readonly<Record<AcpCheckoutOperation, string>>;
  /**
   * Holds checkout idempotency claims when it implements the idempotency
   * methods. The adapter never closes it.
   */
  readonly store?: ReceiptStore;
  /** How long checkout idempotency records are kept, and the file fallback */
  readonly idempotency: {
    /**
     * Required when no suitable `store` is supplied; the adapter opens and
     * closes this fallback file itself.
     * @deprecated Pass a receipt store. Configured gateways use this path for legacy import.
     */
    readonly path?: string;
    readonly retentionHours: number;
    /**
     * Declare that the merchant deduplicates by the derived `Idempotency-Key`.
     * Allows a fresh retry after a 5xx. Defaults to false.
     */
    readonly merchantIdempotent?: boolean;
  };
  readonly discovery?: AcpDiscoveryMetadata;
}

export class AcpProtocolAdapter implements HttpProtocolAdapter {
  readonly name = 'acp' as const;
  readonly mountPath: string;
  readonly descriptor: AdapterDescriptor;
  readonly additionalHttpRoutes: readonly AdapterHttpRoute[];

  private readonly isAuthorized: (authorizationHeader: string | undefined) => boolean;
  private readonly operations: Readonly<Record<AcpCheckoutOperation, string>>;
  private readonly idempotencyOptions: AcpAdapterOptions['idempotency'];
  /**
   * The deployment an idempotency claim is scoped to, `context.publicBaseUrl`.
   * Not readonly because it is known only once the adapter starts.
   */
  private deployment: string | undefined;
  private readonly discoveryMetadata: AcpDiscoveryMetadata | undefined;
  private readonly store: ReceiptStore | undefined;
  private idempotency: IdempotencyBackend | undefined;
  // Track the file opened by this adapter so borrowed receipt stores stay open
  private fileStore: AcpIdempotencyStore | undefined;
  private resources: ReadonlyMap<AcpCheckoutOperation, CommerceResource> = new Map();

  private context: ProtocolAdapterContext | undefined;
  private started = false;
  // Built once at start: the document is fixed by config, and a per-request
  // build would be work an unauthenticated GET could trigger at will
  private discovery: Record<string, unknown> | undefined;

  constructor(options: AcpAdapterOptions) {
    this.mountPath = options.mountPath;
    this.isAuthorized = createBearerCheck(options.token);
    this.operations = options.operations;
    this.idempotencyOptions = options.idempotency;
    this.store = options.store;
    this.discoveryMetadata = options.discovery;
    this.descriptor = buildDescriptor(PACKAGE_VERSION);
    this.additionalHttpRoutes = [
      {
        method: 'GET',
        path: ACP_WELL_KNOWN_PATH,
        handleHttp: (req, res) => this.handleDiscovery(req, res),
      },
    ];
  }

  async start(context: ProtocolAdapterContext): Promise<void> {
    this.context = context;
    this.started = false;

    const document = buildAcpDiscoveryDocument({
      publicBaseUrl: context.publicBaseUrl,
      mountPath: this.mountPath,
      ...(this.discoveryMetadata !== undefined ? { metadata: this.discoveryMetadata } : {}),
    });
    // Configured metadata is free text (a currency that is not ISO 4217, an
    // intervention type ACP does not define), so the document is validated
    // against the pinned snapshot before it is published. A failure stops only
    // this adapter.
    const invalid = validateAcpDocument('discoveryResponse', document);
    if (invalid !== undefined) {
      throw new CommerceError(
        'CONFIG_INVALID',
        `ACP discovery document does not conform to the ${this.descriptor.supportedSpec} snapshot at "${invalid.path ?? '$'}" (${invalid.code}) - check protocols.acp.discovery`,
        { details: { path: invalid.path ?? '$', code: invalid.code } },
      );
    }

    // Config already refuses a mapping to a resource that is not acp-exposed;
    // the adapter checks again, as MCP and A2A do
    const exposed = new Map(
      context.resources.listExposedVia('acp').map((resource) => [resource.id, resource]),
    );
    const resolved = new Map<AcpCheckoutOperation, CommerceResource>();
    for (const operation of ACP_CHECKOUT_OPERATIONS) {
      const resourceId = this.operations[operation];
      const resource = exposed.get(resourceId);
      if (resource === undefined) {
        throw new CommerceError(
          'CONFIG_INVALID',
          `ACP operation "${operation}" is mapped to resource "${resourceId}", which is not exposed via acp`,
          { details: { operation, resourceId } },
        );
      }
      resolved.set(operation, resource);
    }
    this.resources = resolved;

    this.deployment = context.publicBaseUrl;
    this.idempotency = await this.openIdempotency(context);

    this.discovery = document;
    this.started = true;
    context.logger.info(
      {
        mountPath: this.mountPath,
        discoveryPath: ACP_WELL_KNOWN_PATH,
        idempotencyRetentionHours: this.idempotencyOptions.retentionHours,
      },
      'acp adapter started',
    );
  }

  // Recover claims at adapter start, not when the shared store opens for
  // another consumer
  private async openIdempotency(context: ProtocolAdapterContext): Promise<IdempotencyBackend> {
    const { path, retentionHours, merchantIdempotent } = this.idempotencyOptions;
    const release = merchantIdempotent === true;
    const store = this.store;
    // Select the receipt store only when all idempotency methods are present
    if (hasMethodGroup(store, 'idempotency_claims')) {
      // Recover ACP HTTP paths (`/`) separately from paid retry claims (`payment:`).
      // Releasing a paid retry claim could allow duplicate settlement.
      const recovered = await store.recoverIdempotencyKeys({ release, endpointPrefix: '/' });
      warnOrphanedClaims(context.logger, recovered, release);
      return backendOverReceiptStore(store, context.clock, retentionHours);
    }
    if (path === undefined) {
      throw new CommerceError(
        'CONFIG_INVALID',
        'ACP idempotency needs a receipt store with idempotency methods or a file - set protocols.acp.idempotency.path',
        { details: { path: 'protocols.acp.idempotency.path' } },
      );
    }
    this.fileStore = createAcpIdempotencyStore({
      path,
      retentionHours,
      releaseOrphans: release,
      logger: context.logger,
    });
    return backendOverFileStore(this.fileStore);
  }

  /** `GET /.well-known/acp.json`: public, unauthenticated, cacheable */
  async handleDiscovery(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!this.started || this.discovery === undefined) {
        writeAcpFailure(
          res,
          acpFailure(
            503,
            'service_unavailable',
            'service_unavailable',
            'The ACP adapter is not running.',
          ),
        );
        return;
      }
      if (req.method !== 'GET') {
        writeAcpFailure(
          res,
          acpFailure(
            405,
            'invalid_request',
            'method_not_allowed',
            'The ACP discovery document is read-only.',
          ),
          { allow: 'GET' },
        );
        return;
      }
      writeAcpJson(res, 200, this.discovery, { 'cache-control': DISCOVERY_CACHE_CONTROL });
    } catch (err) {
      this.fail(res, err, 'acp adapter: discovery request failed');
    }
  }

  /** `<mountPath>/checkout_sessions...`: the five stable checkout routes */
  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!this.started) {
        // Reachable during shutdown, which stops adapters before the server
        writeAcpFailure(
          res,
          acpFailure(
            503,
            'service_unavailable',
            'service_unavailable',
            'The ACP adapter is not running.',
          ),
          acpEchoHeaders(req),
        );
        return;
      }

      const guarded = await guardAcpRequest(req, {
        mountPath: this.mountPath,
        isAuthorized: this.isAuthorized,
      });
      if (!guarded.ok) {
        writeAcpFailure(res, guarded, guarded.headers);
        return;
      }

      const request = guarded.value;
      const response = await this.dispatch(request);
      writeAcpJson(res, response.status, response.body, this.responseHeaders(request, response));
    } catch (err) {
      this.fail(res, err, 'acp adapter: request handling failed', acpEchoHeaders(req));
    }
  }

  /** Send the ACP busy error with a retry delay and usable correlation headers */
  refuseBusy(req: IncomingMessage, res: ServerResponse, retryAfterSeconds: number): void {
    writeAcpFailure(res, ACP_BUSY, {
      ...acpEchoHeaders(req),
      'retry-after': String(retryAfterSeconds),
    });
  }

  /** Use the same ACP 413 and header echoes as the adapter's body reader */
  refuseTooLarge(req: IncomingMessage, res: ServerResponse): void {
    writeAcpFailure(res, ACP_BODY_TOO_LARGE, acpEchoHeaders(req));
  }

  /**
   * One request, at most one execution. A body-bearing route claims its
   * idempotency key before the work starts, so a retry arriving meanwhile finds
   * the claim; the read-only GET carries no key.
   */
  private async dispatch(request: AcpGuardedRequest): Promise<AcpResponse> {
    const store = this.idempotency;
    const deployment = this.deployment;
    const key = request.idempotencyKey;
    if (store === undefined || deployment === undefined || key === undefined) {
      return (await this.runCheckout(request)).response;
    }

    const scope: AcpIdempotencyScope = { deployment, endpoint: request.route.path, key };
    const claim = await store.claim(scope, requestFingerprint(request.body));

    switch (claim.kind) {
      case 'in-flight':
        return {
          ...asResponse(
            acpFailure(
              409,
              'invalid_request',
              'idempotency_in_flight',
              'A request with this Idempotency-Key is still being processed.',
            ),
          ),
          retryAfterSeconds: ACP_IN_FLIGHT_RETRY_AFTER_SECONDS,
        };
      case 'unresolved':
        // Neither re-run nor replayed: an earlier attempt reached the merchant
        // and its outcome is unknown (see the idempotency store)
        return asResponse(
          acpFailure(
            409,
            'invalid_request',
            'idempotency_unresolved',
            'An earlier request with this Idempotency-Key reached the merchant and its outcome is unknown. Check the operation with the merchant before retrying.',
          ),
        );
      case 'conflict':
        return asResponse(
          acpFailure(
            422,
            'invalid_request',
            'idempotency_conflict',
            'This Idempotency-Key was already used for a different request body.',
          ),
        );
      case 'replay':
        return { status: claim.status, body: claim.body, replayed: true };
      default:
        break;
    }

    let outcome: AcpCheckoutAttempt;
    try {
      outcome = await this.runCheckout(request, operationKey(scope));
    } catch (err) {
      // An adapter bug, not a merchant verdict; the merchant may have been
      // called, so the claim is kept
      await store.markUnresolved(scope);
      throw err;
    }

    // A 2xx or 4xx is an outcome, even a refusal, and answers every retry
    if (outcome.response.status < 500) {
      await store.complete(scope, outcome.response);
    } else if (outcome.reached === 'no' || this.idempotencyOptions.merchantIdempotent === true) {
      // Release when no call ran, the merchant returned 429, or the merchant
      // deduplicates retries by the derived key
      await store.release(scope);
    } else {
      // A timeout, a merchant status ACP cannot relay or a non-ACP reply: the
      // merchant may have acted, and freeing the key could turn one checkout
      // into two orders
      await store.markUnresolved(scope);
    }
    return outcome.response;
  }

  // One accepted request, one `pipeline.execute()`
  private async runCheckout(
    request: AcpGuardedRequest,
    idempotencyKey?: string,
  ): Promise<AcpCheckoutAttempt> {
    const context = this.context;
    const resource = this.resources.get(request.route.operation);
    if (context === undefined || resource === undefined) {
      return notReached(
        acpFailure(
          503,
          'service_unavailable',
          'service_unavailable',
          'The ACP adapter is not running.',
        ),
      );
    }

    const canonical = toCanonicalRequest({
      request,
      resourceId: resource.id,
      requestId: context.ids.next('acp'),
      receivedAt: context.clock.nowIso(),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });

    try {
      const outcome = await context.pipeline.execute(canonical);
      if (outcome.kind === 'payment-required') {
        // Config refuses a paid checkout resource and ACP cannot carry a
        // gateway challenge, so this is a broken deployment. Nothing about the
        // challenge is disclosed.
        context.logger.error(
          { resourceId: resource.id, requestId: canonical.requestId },
          'acp adapter: mapped checkout resource returned payment-required - it must be priced free',
        );
        return notReached(
          acpFailure(
            500,
            'processing_error',
            'processing_error',
            'The server could not process this checkout operation.',
          ),
        );
      }
      const mapped = toAcpResponse(request.route.operation, outcome as DeliveredOutcome);
      if (mapped.logDetail !== undefined) {
        // The merchant answered, but not with ACP: the details go to the log,
        // the caller gets the refusal in `response`
        context.logger.error(
          { resourceId: resource.id, requestId: canonical.requestId, ...mapped.logDetail },
          'acp adapter: refusing to forward a non-conformant merchant response',
        );
      }
      // Delivered, so the merchant ran the operation even if its answer is
      // refused as non-ACP; the order may exist, so the key is not freed
      return { response: mapped.response, reached: 'yes' };
    } catch (err) {
      const error = toCommerceError(err);
      context.logger.warn(
        {
          resourceId: resource.id,
          requestId: canonical.requestId,
          reached: reachedFor(error),
          err: toLogInfo(error),
        },
        'acp adapter: checkout execution failed',
      );
      return {
        response: asResponse(mapCommerceErrorToAcp(error, request.route.operation)),
        reached: reachedFor(error),
      };
    }
  }

  // Protocol-owned headers only. No merchant header is proxied: `Retry-After`
  // is written from seconds the mapping parsed and capped.
  private responseHeaders(
    request: AcpGuardedRequest,
    response?: AcpResponse,
  ): Readonly<Record<string, string>> {
    const replayed = response?.replayed === true;
    return {
      ...(request.requestId !== undefined ? { [ACP_REQUEST_ID_HEADER]: request.requestId } : {}),
      ...(request.idempotencyKey !== undefined
        ? { [ACP_IDEMPOTENCY_KEY_HEADER]: request.idempotencyKey }
        : {}),
      ...(replayed ? { [ACP_IDEMPOTENT_REPLAYED_HEADER]: 'true' } : {}),
      ...(response?.retryAfterSeconds !== undefined
        ? { 'retry-after': String(response.retryAfterSeconds) }
        : {}),
      // Use the same `Allow` for live and replayed merchant 405 responses
      ...(response?.status === 405
        ? { allow: ALLOW_AFTER_MERCHANT_405[request.route.operation] }
        : {}),
    };
  }

  private fail(
    res: ServerResponse,
    err: unknown,
    message: string,
    headers: AcpResponseHeaders = {},
  ): void {
    // Nothing from `err` reaches the client
    this.context?.logger.error({ err: toLogInfo(err) }, message);
    writeAcpFailure(
      res,
      acpFailure(500, 'processing_error', 'internal_error', 'Internal server error.'),
      headers,
    );
  }

  async health(): Promise<AdapterHealth> {
    const checkedAt = this.context?.clock.nowIso() ?? new Date().toISOString();
    if (!this.started || this.discovery === undefined) {
      return { status: 'fail', detail: 'ACP adapter has not been started.', checkedAt };
    }
    return {
      status: 'pass',
      detail: `checkout service published at ${this.mountPath}.`,
      checkedAt,
    };
  }

  async stop(): Promise<void> {
    this.started = false;
    this.discovery = undefined;
    this.resources = new Map();
    this.fileStore?.close();
    this.fileStore = undefined;
    this.idempotency = undefined;
    this.deployment = undefined;
    this.context = undefined;
  }
}

export function createAcpAdapter(options: AcpAdapterOptions): AcpProtocolAdapter {
  return new AcpProtocolAdapter(options);
}
