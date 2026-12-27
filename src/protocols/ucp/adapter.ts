/**
 * Universal Commerce Protocol (UCP) adapter.
 *
 * The adapter registers `GET /.well-known/ucp` through `additionalHttpRoutes`
 * and serves checkout and order requests under its mount. Each new operation
 * runs its mapped resource through the pipeline once. For checkout changes
 * with an idempotency key, the adapter must claim the key first.
 *
 * The merchant processes payment credentials in the request body. Never log
 * or store them. The adapter strips `credential` fields from merchant data
 * before returning or saving a response.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type AdapterDescriptor,
  type AdapterHealth,
  type AdapterHttpRoute,
  type CommerceResource,
  type HttpProtocolAdapter,
  type ProtocolAdapterContext,
  type ReceiptStore,
  toCommerceError,
} from '../../core';
import { toLogInfo } from '../../core/errors';
import { hasMethodGroup, type StoreGroupMethods } from '../../core/store-method-groups';
import { descriptorStatus, exclusionNames } from '../../support/claims';
import record from '../../support/ucp.json' with { type: 'json' };
import { PACKAGE_VERSION } from '../../version';
import {
  UCP_DEFAULT_RETENTION_HOURS,
  UCP_EXTENSIONS,
  UCP_MIN_RETENTION_HOURS,
  UCP_OPERATIONS,
  UCP_SPEC_VERSION,
  UCP_WELL_KNOWN_PATH,
  type UcpOperation,
  type UcpOperationMapping,
} from './constants';
import { type UcpAnswer, ucpRefusal, ucpUnavailable } from './errors';
import { negotiateUcp } from './negotiation';
import { createPlatformProfiles } from './platform-profile';
import { createPlatformCheck, type UcpPlatform, type UcpPlatformCheck } from './platforms';
import { buildUcpProfile, invalid, type UcpProfile, type UcpProfileOptions } from './profile';
import {
  BODY_TOO_LARGE,
  matchUcpRoute,
  merchantHeaders,
  NOT_FOUND,
  readUcpRequest,
  setsPlatformIdentity,
  toResourceInput,
  type UcpRequest,
} from './requests';
import {
  BUSY,
  fromMerchantError,
  fromMerchantResponse,
  INTERNAL_ERROR,
  type UcpAttempt,
} from './responses';

// UCP requires `public` and a `max-age` of at least 60 seconds. Limit caching
// to five minutes because a platform may still trust a key in a cached profile
// after the merchant removes it.
const PROFILE_CACHE_CONTROL = 'public, max-age=300';

// Shared caches may treat requests authenticated with `X-API-Key` as public
// and expose personal data from checkouts and orders
const NO_STORE = { 'cache-control': 'no-store' };

// Startup recovery selects claims by prefix. ACP uses `/` and retries for
// paid requests use `payment:`.
const CLAIM_PREFIX = 'ucp:';

const NOT_RUNNING = ucpUnavailable('The UCP adapter is not running.', 5);
const STORE_UNAVAILABLE = ucpUnavailable('Idempotency keys cannot be checked right now.', 5);
const IN_PROGRESS = ucpUnavailable(
  'A request with this Idempotency-Key is still running.',
  1,
  'request_in_progress',
);
const KEY_REUSED = ucpRefusal(
  409,
  'idempotency_conflict',
  'This Idempotency-Key was already used with a different request body.',
);
// UCP uses 409 when the body changes under the same key. Sending 409 here
// could prompt a retry with a new key and place a second order.
const OUTCOME_UNKNOWN = ucpRefusal(
  500,
  'outcome_unknown',
  'An earlier request with this Idempotency-Key may have reached the merchant, and its outcome is unknown. Read the checkout before trying again.',
);

export interface UcpAdapterOptions extends Omit<UcpProfileOptions, 'publicBaseUrl' | 'orders'> {
  /** Allowed platforms. Requests with missing or invalid API keys get a 401 */
  readonly platforms: readonly UcpPlatform[];
  /**
   * Map each checkout operation to a resource ID exposed via `ucp`. To advertise
   * and serve orders, also map `getOrder` and supply at least one public key
   * in `signingKeys`. Omit both for checkout only.
   */
  readonly operations: UcpOperationMapping;
  /** Must support claiming, updating and recovering idempotency keys */
  readonly store: ReceiptStore;
  /** Hours from claiming a key until a completed response expires. Minimum 24, default 48 */
  readonly retentionHours?: number;
}

// Request handlers share this state from successful startup until `stop`
interface Running {
  readonly context: ProtocolAdapterContext;
  readonly profile: UcpProfile;
  readonly identify: UcpPlatformCheck;
  readonly platformProfile: ReturnType<typeof createPlatformProfiles>;
  readonly resources: ReadonlyMap<UcpOperation, CommerceResource>;
  readonly claims: StoreGroupMethods<'idempotency_claims'>;
}

export class UcpProtocolAdapter implements HttpProtocolAdapter {
  readonly name = 'ucp' as const;
  readonly mountPath: string;
  readonly descriptor: AdapterDescriptor;
  readonly additionalHttpRoutes: readonly AdapterHttpRoute[] = [
    {
      method: 'GET',
      path: UCP_WELL_KNOWN_PATH,
      handleHttp: async (_req, res) => this.handleProfile(res),
    },
  ];

  private readonly retentionHours: number;
  private running: Running | undefined;

  constructor(private readonly options: UcpAdapterOptions) {
    this.mountPath = options.mountPath;
    this.retentionHours = options.retentionHours ?? UCP_DEFAULT_RETENTION_HOURS;
    this.descriptor = {
      name: 'ucp',
      kind: 'protocol',
      implementationVersion: PACKAGE_VERSION,
      supportedSpec: UCP_SPEC_VERSION,
      // Advertise only the operations and extensions this merchant configured
      capabilities: [
        'rest transport',
        'well-known discovery',
        'API key authentication',
        'capability negotiation',
        ...(Object.keys(UCP_OPERATIONS) as UcpOperation[]).filter(
          (operation) => options.operations[operation] !== undefined,
        ),
        ...UCP_EXTENSIONS.filter((name) => (options[name] ?? false) !== false).map(
          (name) => `${name} extension`,
        ),
      ],
      status: descriptorStatus(record),
      unsupported: exclusionNames(record),
    };
  }

  async start(context: ProtocolAdapterContext): Promise<void> {
    const { publicBaseUrl, clock, logger } = context;
    const { operations, platforms, store } = this.options;
    // Validate the config and keys once at startup so a public profile request
    // can't trigger those checks again
    const profile = buildUcpProfile({
      ...this.options,
      publicBaseUrl,
      orders: operations.getOrder !== undefined,
    });
    const identify = createPlatformCheck(platforms, publicBaseUrl);
    const resources = resolveOperations(operations, context);
    if (!(this.retentionHours >= UCP_MIN_RETENTION_HOURS)) {
      throw invalid('retentionHours', `must be at least ${UCP_MIN_RETENTION_HOURS}`);
    }
    if (!hasMethodGroup(store, 'idempotency_claims')) {
      throw invalid('store', 'must implement the idempotency methods');
    }

    // An interrupted request may have reached the merchant. Mark each
    // outstanding UCP claim unresolved so a retry can't repeat the operation.
    const unresolved = await store.recoverIdempotencyKeys({
      release: false,
      endpointPrefix: CLAIM_PREFIX,
    });
    if (unresolved > 0) {
      logger.warn(
        { unresolved },
        'ucp adapter: requests were interrupted by the last shutdown; check their checkouts with the merchant',
      );
    }

    this.running = {
      context,
      profile,
      identify,
      platformProfile: createPlatformProfiles({ publicBaseUrl, clock, logger }),
      resources,
      claims: store,
    };
    logger.info(
      { mountPath: this.mountPath, discoveryPath: UCP_WELL_KNOWN_PATH },
      'ucp adapter started',
    );
  }

  private handleProfile(res: ServerResponse): void {
    if (this.running === undefined) {
      writeUcpAnswer(res, NOT_RUNNING);
      return;
    }
    writeUcpAnswer(res, {
      status: 200,
      body: this.running.profile,
      headers: { 'cache-control': PROFILE_CACHE_CONTROL },
    });
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const running = this.running;
    let answer: UcpAnswer;
    try {
      answer = running === undefined ? NOT_RUNNING : await this.answer(running, req);
    } catch (error) {
      running?.context.logger.error({ err: toLogInfo(error) }, 'ucp adapter: request failed');
      answer = INTERNAL_ERROR;
    }
    writeUcpAnswer(res, { ...answer, headers: { ...NO_STORE, ...answer.headers } });
  }

  refuseBusy(_req: IncomingMessage, res: ServerResponse, retryAfterSeconds: number): void {
    writeUcpAnswer(res, BUSY(retryAfterSeconds));
  }

  refuseTooLarge(_req: IncomingMessage, res: ServerResponse): void {
    writeUcpAnswer(res, BODY_TOO_LARGE);
  }

  /**
   * Match the route first, then authenticate the platform before reading the
   * body or fetching its profile. Negotiate extensions before validation so
   * the schema matches the capabilities both sides support.
   */
  private async answer(running: Running, req: IncomingMessage): Promise<UcpAnswer> {
    const { context, profile, identify, platformProfile, resources } = running;
    const route = matchUcpRoute(req.method, req.url, this.mountPath);
    if (!route.ok) return route;
    const { operation } = route;
    const resource = resources.get(operation);
    if (resource === undefined) return NOT_FOUND;

    const caller = identify(req.headers);
    if (!caller.ok) return caller;
    const request = await readUcpRequest(req, operation);
    if (!request.ok) return request;
    const platform = await platformProfile(caller.profileUrl);
    if (!platform.ok) return platform;
    const root = operation === 'getOrder' ? 'order' : 'checkout';
    const negotiated = negotiateUcp(profile, platform.profile, root);
    if (!negotiated.ok) return negotiated;
    const input = toResourceInput(route, request.body, negotiated.extensions);
    if (!input.ok) return input;

    const run = async (idempotencyKey?: string): Promise<UcpAttempt> => {
      const requestId = context.ids.next('ucp');
      const attempt = await context.pipeline
        .execute({
          requestId,
          resourceId: resource.id,
          input: input.input,
          protocol: 'ucp',
          receivedAt: context.clock.nowIso(),
          backendHeaders: merchantHeaders(req.headers, caller),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        })
        .then(
          (outcome): UcpAttempt =>
            outcome.kind === 'delivered'
              ? fromMerchantResponse(operation, outcome, negotiated, this.options.paymentHandlers)
              : {
                  answer: INTERNAL_ERROR,
                  claim: 'released',
                  problem: { reason: 'resource-is-priced' },
                },
          (thrown): UcpAttempt => {
            const error = toCommerceError(thrown);
            return {
              ...fromMerchantError(operation, error, negotiated.ucp),
              problem: { reason: 'execution-failed', err: toLogInfo(error) },
            };
          },
        );
      if (attempt.problem !== undefined) {
        context.logger.warn(
          {
            requestId,
            resourceId: resource.id,
            operation,
            platform: caller.platformId,
            status: attempt.answer.status,
            ...attempt.problem,
          },
          'ucp adapter: the merchant call had a problem',
        );
      }
      return attempt;
    };

    if (request.idempotency === undefined) return (await run()).answer;
    const endpoint = `${CLAIM_PREFIX}${caller.platformId}:${route.path}`;
    return this.runOnce(running, endpoint, request.idempotency, run);
  }

  // Run only with a fresh claim. Replay a stored response for a matching retry
  private async runOnce(
    { context, claims }: Running,
    endpoint: string,
    { key, fingerprint }: NonNullable<UcpRequest['idempotency']>,
    run: (idempotencyKey: string) => Promise<UcpAttempt>,
  ): Promise<UcpAnswer> {
    const { clock, logger, publicBaseUrl: deployment } = context;
    const scope = { deployment, endpoint, key };
    const expiresAt = new Date(clock.now().getTime() + this.retentionHours * 3_600_000);
    let claim: Awaited<ReturnType<typeof claims.claimIdempotencyKey>>;
    try {
      claim = await claims.claimIdempotencyKey(scope, fingerprint, expiresAt.toISOString());
    } catch (error) {
      logger.error({ err: toLogInfo(error) }, 'ucp adapter: idempotency key not claimed');
      return STORE_UNAVAILABLE;
    }
    switch (claim.kind) {
      case 'conflict':
        return KEY_REUSED;
      case 'in-flight':
        return IN_PROGRESS;
      case 'unresolved':
        return OUTCOME_UNKNOWN;
      case 'replay':
        return { status: claim.status, body: claim.body };
    }

    // Include the deployment, platform and path so identical keys from
    // different platforms or operations stay distinct at the merchant
    const attempt = await run(
      createHash('sha256').update(`ucp-operation:${deployment}:${endpoint}:${key}`).digest('hex'),
    ).catch((error): UcpAttempt => {
      // The adapter can fail after the merchant has already acted
      logger.error({ err: toLogInfo(error) }, 'ucp adapter: request failed');
      return { answer: INTERNAL_ERROR, claim: 'unresolved' };
    });
    const { status, body } = attempt.answer;
    try {
      await claims.updateIdempotencyKey(
        scope,
        attempt.claim === 'completed'
          ? { kind: 'completed', status, body }
          : { kind: attempt.claim },
      );
    } catch (error) {
      // Return the response even if the store couldn't save it. Any claim left
      // in flight blocks retries and becomes unresolved on restart.
      logger.error({ err: toLogInfo(error) }, 'ucp adapter: idempotency outcome not stored');
    }
    return attempt.answer;
  }

  async health(): Promise<AdapterHealth> {
    const checkedAt = this.running?.context.clock.nowIso() ?? new Date().toISOString();
    return this.running === undefined
      ? { status: 'fail', detail: 'UCP adapter has not been started.', checkedAt }
      : { status: 'pass', detail: `profile published at ${UCP_WELL_KNOWN_PATH}.`, checkedAt };
  }

  async stop(): Promise<void> {
    this.running = undefined;
  }
}

function resolveOperations(
  operations: UcpAdapterOptions['operations'],
  { resources }: ProtocolAdapterContext,
): ReadonlyMap<UcpOperation, CommerceResource> {
  const exposed = resources.listExposedVia('ucp');
  const resolved = new Map<UcpOperation, CommerceResource>();
  for (const operation of Object.keys(UCP_OPERATIONS) as UcpOperation[]) {
    const id = operations[operation];
    if (id === undefined && operation === 'getOrder') continue;
    const resource = exposed.find((candidate) => candidate.id === id);
    if (resource === undefined) {
      throw invalid(`operations.${operation}`, 'must name a resource that is exposed via ucp');
    }
    if (setsPlatformIdentity(resource)) {
      throw invalid(
        `operations.${operation}`,
        'maps to a resource that sets UCP-Agent or Agent-Platform-Profile, which the gateway fills in for each platform',
      );
    }
    resolved.set(operation, resource);
  }
  return resolved;
}

function writeUcpAnswer(res: ServerResponse, { status, body, headers }: UcpAnswer): void {
  // The mount may have sent a 413 while the handler was still reading the body
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export function createUcpAdapter(options: UcpAdapterOptions): UcpProtocolAdapter {
  return new UcpProtocolAdapter(options);
}
