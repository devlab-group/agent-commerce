/**
 * A real listening gateway with a real merchant behind it.
 *
 * Everything between an HTTP client and the merchant's socket is shipped code:
 * Fastify, the ACP adapter, the execution pipeline and the real backend
 * executor building the outbound request from `inputBindings`. Only the
 * receipt store is faked.
 *
 * The merchant is a plain `node:http` server that records what it was sent, so
 * a test can assert the method, path, query and body that crossed the wire,
 * which a mocked `BackendExecutor` cannot show.
 */

import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { GatewayConfig } from '../../../../src/config';
import type { Logger } from '../../../../src/core';
import { createGateway, type GatewayInstance } from '../../../../src/gateway';
import { createAcpAdapter } from '../../../../src/protocols/acp';
import { createFakeStore, type FakeStore } from '../../../unit/gateway/helpers';

/** The official examples, vendored from the same upstream commit as the schema */
export const ACP_EXAMPLES = JSON.parse(
  readFileSync('tests/fixtures/acp/2026-04-17/examples.agentic_checkout.json', 'utf8'),
) as Record<string, Record<string, unknown>>;

// Silences the gateway's pino instance for the run (see src/gateway/logger.ts)
process.env['NODE_ENV'] = 'test';

export const ACP_TOKEN = 'conformance-bearer-token';

export const ACP_OPERATIONS = {
  createCheckoutSession: 'acp_checkout_create',
  updateCheckoutSession: 'acp_checkout_update',
  getCheckoutSession: 'acp_checkout_get',
  completeCheckoutSession: 'acp_checkout_complete',
  cancelCheckoutSession: 'acp_checkout_cancel',
} as const;

/** What the merchant received */
export interface MerchantCall {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly body: unknown;
  /** Lowercased, as Node delivers them. What the gateway sent, not what the ACP client did */
  readonly headers: Record<string, string>;
}

/** How the merchant should answer the next call, when a test needs something specific */
export interface MerchantReply {
  readonly status: number;
  readonly body: unknown;
  /** Extra response headers, such as `Retry-After` */
  readonly headers?: Record<string, string>;
  /** Held open this long before replying, to provoke a gateway timeout */
  readonly delayMs?: number;
  /** Held open until this settles, for a test that must act while the merchant is mid-call */
  readonly until?: Promise<unknown>;
}

export interface AcpStack {
  readonly url: string;
  readonly calls: readonly MerchantCall[];
  /** Answer the next call (and only the next) with this */
  nextReply(reply: MerchantReply): void;
  /**
   * Hold replies until the supplied promise resolves to keep requests in
   * flight. A reply's own `until` promise takes precedence.
   */
  holdReplies(until: Promise<unknown>): void;
  /** In-memory gateway store for inspecting events, receipts and payment attempts */
  readonly store: FakeStore;
  close(): Promise<void>;
}

interface MerchantState {
  readonly calls: MerchantCall[];
  queued: MerchantReply | undefined;
  held: Promise<unknown> | undefined;
  // Indexed by session ID when the stateful fixture is enabled
  readonly sessions: Map<string, Record<string, unknown>> | undefined;
}

// The default merchant: conformant answers, taken from the snapshot's own examples
function defaultReply(method: string, path: string): MerchantReply {
  if (path.endsWith('/complete')) {
    return { status: 200, body: ACP_EXAMPLES['complete_checkout_session_response'] };
  }
  if (path.endsWith('/cancel')) {
    return { status: 200, body: ACP_EXAMPLES['cancel_checkout_session_response'] };
  }
  if (method === 'POST' && /\/checkout_sessions$/.test(path)) {
    return { status: 201, body: ACP_EXAMPLES['create_checkout_session_response'] };
  }
  if (method === 'POST') {
    return { status: 200, body: ACP_EXAMPLES['update_checkout_session_response'] };
  }
  return { status: 200, body: ACP_EXAMPLES['get_checkout_session_response'] };
}

const merchantError = (code: string, message: string) => ({
  type: 'invalid_request',
  code,
  message,
});

// The fixture uses the snapshot examples with the test session's ID. Create
// assigns a new ID, and reads return the stored session. The fixture returns
// 404 for an unknown ID and 405 for canceling a completed or canceled session
// (RFC §4.3, §4.5).
function statefulReply(
  sessions: Map<string, Record<string, unknown>>,
  method: string,
  path: string,
): MerchantReply {
  if (path === '/checkout_sessions') {
    const session = {
      ...ACP_EXAMPLES['create_checkout_session_response'],
      id: `cs_${sessions.size + 1}`,
    };
    sessions.set(session.id, session);
    return { status: 201, body: session };
  }
  const [, id = '', action] =
    /^\/checkout_sessions\/([^/]+)(?:\/(complete|cancel))?$/.exec(path) ?? [];
  const current = sessions.get(id);
  if (current === undefined) {
    return { status: 404, body: merchantError('not_found', 'merchant: unknown session') };
  }
  if (method === 'GET') return { status: 200, body: current };
  if (
    action === 'cancel' &&
    (current['status'] === 'completed' || current['status'] === 'canceled')
  ) {
    return { status: 405, body: merchantError('not_cancelable', 'merchant: session ended') };
  }
  const example = ACP_EXAMPLES[`${action ?? 'update'}_checkout_session_response`] ?? {};
  const order = example['order'] as Record<string, unknown> | undefined;
  const next = {
    ...example,
    id,
    ...(order !== undefined ? { order: { ...order, checkout_session_id: id } } : {}),
  };
  sessions.set(id, next);
  return { status: 200, body: next };
}

async function startMerchant(state: MerchantState): Promise<{ server: Server; origin: string }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://merchant.local');
      state.calls.push({
        method: req.method ?? '',
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: raw.length > 0 ? JSON.parse(raw) : undefined,
        headers: Object.fromEntries(
          Object.entries(req.headers).map(([name, value]) => [
            name,
            Array.isArray(value) ? value.join(',') : (value ?? ''),
          ]),
        ),
      });

      const reply =
        state.queued ??
        (state.sessions !== undefined
          ? statefulReply(state.sessions, req.method ?? '', url.pathname)
          : defaultReply(req.method ?? '', url.pathname));
      state.queued = undefined;
      const send = (): void => {
        res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
        res.end(JSON.stringify(reply.body));
      };
      const until = reply.until ?? state.held;
      if (until !== undefined) void until.then(send);
      else if (reply.delayMs === undefined) send();
      else setTimeout(send, reply.delayMs);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${port}` };
}

/**
 * The five checkout resources, wired the way an operator would: one resource
 * per operation, each `free`, `acp`-exposed, and binding the canonical envelope
 * onto a real merchant request through `inputBindings`
 */
function checkoutResources(origin: string, timeoutMs: number): GatewayConfig['resources'] {
  const sessionInput = {
    type: 'object' as const,
    properties: { path: { type: 'object' }, body: { type: 'object' } },
    required: ['path'],
    additionalProperties: false,
  };
  return [
    {
      id: ACP_OPERATIONS.createCheckoutSession,
      name: 'Create checkout session',
      inputSchema: {
        type: 'object',
        properties: { body: { type: 'object' } },
        required: ['body'],
        additionalProperties: false,
      },
      handler: {
        type: 'http',
        method: 'POST',
        url: `${origin}/checkout_sessions`,
        inputBindings: { body: 'body' },
        timeoutMs,
      },
      pricing: { type: 'free' },
      exposedVia: ['acp'],
      paymentMethods: [],
    },
    {
      id: ACP_OPERATIONS.updateCheckoutSession,
      name: 'Update checkout session',
      inputSchema: sessionInput,
      handler: {
        type: 'http',
        method: 'POST',
        url: `${origin}/checkout_sessions/{checkout_session_id}`,
        inputBindings: { path: 'path', body: 'body' },
        timeoutMs,
      },
      pricing: { type: 'free' },
      exposedVia: ['acp'],
      paymentMethods: [],
    },
    {
      id: ACP_OPERATIONS.getCheckoutSession,
      name: 'Retrieve checkout session',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'object' } },
        required: ['path'],
        additionalProperties: false,
      },
      handler: {
        type: 'http',
        method: 'GET',
        url: `${origin}/checkout_sessions/{checkout_session_id}`,
        inputBindings: { path: 'path' },
        timeoutMs,
      },
      pricing: { type: 'free' },
      exposedVia: ['acp'],
      paymentMethods: [],
    },
    {
      id: ACP_OPERATIONS.completeCheckoutSession,
      name: 'Complete checkout session',
      inputSchema: sessionInput,
      handler: {
        type: 'http',
        method: 'POST',
        url: `${origin}/checkout_sessions/{checkout_session_id}/complete`,
        inputBindings: { path: 'path', body: 'body' },
        timeoutMs,
      },
      pricing: { type: 'free' },
      exposedVia: ['acp'],
      paymentMethods: [],
    },
    {
      id: ACP_OPERATIONS.cancelCheckoutSession,
      name: 'Cancel checkout session',
      inputSchema: sessionInput,
      handler: {
        type: 'http',
        method: 'POST',
        url: `${origin}/checkout_sessions/{checkout_session_id}/cancel`,
        inputBindings: { path: 'path', body: 'body' },
        timeoutMs,
      },
      pricing: { type: 'free' },
      exposedVia: ['acp'],
      paymentMethods: [],
    },
  ];
}

export interface StartAcpStackOptions {
  /** Backend timeout, lowered by the test that provokes one */
  readonly backendTimeoutMs?: number;
  /** Declares that the merchant deduplicates by the derived Idempotency-Key */
  readonly merchantIdempotent?: boolean;
  /** Store sessions in memory so a test can follow one through its lifecycle */
  readonly stateful?: boolean;
  /** Override the default gateway logger so a test can inspect log output */
  readonly logger?: Logger;
}

export async function startAcpStack(options: StartAcpStackOptions = {}): Promise<AcpStack> {
  const state: MerchantState = {
    calls: [],
    queued: undefined,
    held: undefined,
    sessions: options.stateful === true ? new Map() : undefined,
  };
  const store = createFakeStore();
  const { server, origin } = await startMerchant(state);

  const config: GatewayConfig = {
    version: 1,
    merchant: { id: 'demo-store', name: 'Demo Store', publicBaseUrl: 'http://localhost:8080' },
    server: { port: 0, host: '127.0.0.1', allowedOrigins: [] },
    storage: { receipts: { driver: 'sqlite', path: ':memory:' } },
    protocols: {
      http: { enabled: false },
      mcp: { enabled: false, mountPath: '/mcp' },
      a2a: { enabled: false, mountPath: '/a2a' },
      acp: {
        enabled: true,
        mountPath: '/acp',
        auth: { type: 'bearer', token: ACP_TOKEN },
        idempotency: {
          path: ':memory:',
          retentionHours: 24,
          merchantIdempotent: options.merchantIdempotent ?? false,
        },
        checkout: { operations: ACP_OPERATIONS },
      },
    },
    resources: checkoutResources(origin, options.backendTimeoutMs ?? 5_000),
    payments: {},
  };

  const gateway: GatewayInstance = await createGateway({
    config,
    store,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    paymentProviders: [],
    protocolAdapters: [
      createAcpAdapter({
        mountPath: '/acp',
        token: ACP_TOKEN,
        operations: ACP_OPERATIONS,
        idempotency: {
          path: ':memory:',
          retentionHours: 24,
          merchantIdempotent: options.merchantIdempotent ?? false,
        },
      }),
    ],
  });
  const { url } = await gateway.listen();

  return {
    url,
    calls: state.calls,
    nextReply(reply) {
      state.queued = reply;
    },
    holdReplies(until) {
      state.held = until;
    },
    store,
    async close() {
      await gateway.close().catch(() => {});
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Headers a conformant ACP client sends. Individual tests override one piece */
export function acpHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${ACP_TOKEN}`,
    'api-version': '2026-04-17',
    'content-type': 'application/json',
    'idempotency-key': `idem-${Math.random().toString(36).slice(2)}`,
    ...extra,
  };
}

export interface AcpHttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

/** One request over a real socket, the way an ACP client makes it */
export async function acpFetch(
  stack: AcpStack,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<AcpHttpResult> {
  const headers = init.headers ?? acpHeaders();
  const response = await fetch(`${stack.url}${path}`, {
    method: init.method ?? 'POST',
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

export const CREATE_REQUEST = ACP_EXAMPLES['create_checkout_session_request'] as Record<
  string,
  unknown
>;
export const COMPLETE_REQUEST = ACP_EXAMPLES['complete_checkout_session_request'] as Record<
  string,
  unknown
>;
export const UPDATE_REQUEST = ACP_EXAMPLES['update_checkout_session_request'] as Record<
  string,
  unknown
>;
