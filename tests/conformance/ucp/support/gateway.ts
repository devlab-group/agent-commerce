/**
 * Test the gateway over HTTP with Fastify, the UCP adapter, the pipeline,
 * the HTTP backend executor and SQLite. The merchant and platform profile
 * servers listen on loopback. The merchant omits `ucp` by default so tests
 * can check what the gateway adds.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GatewayConfig } from '../../../../src/config';
import type { Logger, PaymentProvider, ReceiptStore } from '../../../../src/core';
import { createGateway } from '../../../../src/gateway';
import {
  createUcpAdapter,
  type UcpAdapterOptions,
  type UcpProtocolAdapter,
} from '../../../../src/protocols/ucp/adapter';
import { createSqliteReceiptStore } from '../../../../src/storage/receipts';
import { makeGatewayConfig } from '../../../unit/gateway/helpers';
import {
  CHECKOUT_RESPONSE,
  EC_KEY,
  ORDER_RESPONSE,
  platformProfile,
} from '../../../unit/protocols-ucp/fixtures';

// Silence the gateway's default logger unless LOG_LEVEL is set
process.env['NODE_ENV'] = 'test';

export const PAYMENT_HANDLERS = {
  'com.google.pay': [{ id: 'gpay_1234', version: '2026-01-11' }],
};

const { ucp: _checkoutUcp, ...checkout } = CHECKOUT_RESPONSE;
const { ucp: _orderUcp, ...order } = ORDER_RESPONSE;
/** Checkout as the merchant returns it, before the gateway adds `ucp` */
export const CHECKOUT = checkout;
export const ORDER = order;
export const COMPLETED = {
  ...checkout,
  status: 'completed',
  order: { id: 'order_123', permalink_url: 'https://business.example.com/orders/123' },
};

export interface MerchantCall {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

export interface MerchantReply {
  readonly status: number;
  /** Send strings unchanged and encode other values as JSON */
  readonly body: unknown;
  readonly headers?: Record<string, string>;
  /** Delay this reply until the promise resolves */
  readonly until?: Promise<unknown>;
}

export interface UcpStack {
  readonly url: string;
  /** Requests recorded by the merchant */
  readonly calls: MerchantCall[];
  /** Paths the gateway requested from the platform profile server */
  readonly profileFetches: string[];
  /** Override the default response for the next merchant call only */
  nextReply(reply: MerchantReply): void;
  /** Delay all replies that lack their own `until` promise */
  holdReplies(until: Promise<unknown>): void;
  readonly adapter: UcpProtocolAdapter;
  readonly store: ReceiptStore;
  close(): Promise<void>;
}

export interface StartUcpStackOptions extends Partial<Omit<UcpAdapterOptions, 'store'>> {
  readonly publicBaseUrl?: string;
  /** Send requests to this merchant. The built-in recorder's `calls` array stays empty */
  readonly merchantOrigin?: string;
  /** Profiles by path. Unlisted paths get all four test capabilities */
  readonly profiles?: Readonly<Record<string, unknown>>;
  /** Reuse this SQLite file across gateway restarts */
  readonly storePath?: string;
  /** Override selected SQLite store methods for this test */
  readonly storeOverrides?: (store: ReceiptStore) => Partial<ReceiptStore>;
  readonly backendTimeoutMs?: number;
  /** Customize the default resources before starting the gateway */
  readonly resources?: (resources: GatewayConfig['resources']) => GatewayConfig['resources'];
  readonly logger?: Logger;
  readonly paymentProviders?: readonly PaymentProvider[];
}

function defaultReply(method: string, path: string): MerchantReply {
  if (path.startsWith('/orders/')) return { status: 200, body: ORDER };
  if (path.endsWith('/complete')) return { status: 200, body: COMPLETED };
  if (path.endsWith('/cancel')) return { status: 200, body: { ...CHECKOUT, status: 'canceled' } };
  return { status: method === 'POST' ? 201 : 200, body: CHECKOUT };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function resourcesFor(origin: string, timeoutMs: number): GatewayConfig['resources'] {
  const resource = (id: string, method: 'GET' | 'POST' | 'PUT', path: string, body: boolean) => ({
    id,
    name: id,
    inputSchema: { type: 'object' as const },
    handler: {
      type: 'http' as const,
      method,
      url: `${origin}${path}`,
      inputBindings: { path: 'path', ...(body ? { body: 'body' } : {}) },
      timeoutMs,
    },
    pricing: { type: 'free' as const },
    exposedVia: ['ucp' as const],
    paymentMethods: [],
  });
  return [
    resource('create', 'POST', '/checkouts', true),
    resource('get', 'GET', '/checkouts/{id}', false),
    resource('update', 'PUT', '/checkouts/{id}', true),
    resource('complete', 'POST', '/checkouts/{id}/complete', true),
    resource('cancel', 'POST', '/checkouts/{id}/cancel', false),
    resource('order', 'GET', '/orders/{id}', false),
  ];
}

export const OPERATIONS = {
  createCheckout: 'create',
  getCheckout: 'get',
  updateCheckout: 'update',
  completeCheckout: 'complete',
  cancelCheckout: 'cancel',
  getOrder: 'order',
};

export async function startUcpStack(options: StartUcpStackOptions = {}): Promise<UcpStack> {
  const {
    publicBaseUrl = 'http://127.0.0.1:8080',
    merchantOrigin: ownMerchant,
    profiles = {},
    storePath,
    storeOverrides,
    backendTimeoutMs = 5_000,
    resources = (all) => all,
    logger,
    paymentProviders = [],
    ...adapterOptions
  } = options;

  const calls: MerchantCall[] = [];
  let queued: MerchantReply | undefined;
  let held: Promise<unknown> | undefined;
  const merchant = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const { method = '', url: path = '', headers } = req;
    calls.push({ method, path, headers, body: raw === '' ? undefined : JSON.parse(raw) });
    const reply = queued ?? defaultReply(method, path);
    queued = undefined;
    await (reply.until ?? held);
    const isText = typeof reply.body === 'string';
    res.writeHead(reply.status, {
      'content-type': isText ? 'text/html' : 'application/json',
      ...reply.headers,
    });
    res.end(isText ? reply.body : JSON.stringify(reply.body));
  });

  const profileFetches: string[] = [];
  const platformServer = createServer((req, res) => {
    const path = req.url ?? '';
    profileFetches.push(path);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(profiles[path] ?? platformProfile()));
  });

  const [merchantOrigin, platformOrigin] = await Promise.all([
    listen(merchant),
    listen(platformServer),
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'agent-commerce-ucp-'));
  const sqlite = createSqliteReceiptStore({ path: storePath ?? join(dir, 'receipts.sqlite') });
  const store = storeOverrides === undefined ? sqlite : overlay(sqlite, storeOverrides(sqlite));

  const adapter = createUcpAdapter({
    mountPath: '/ucp',
    paymentHandlers: PAYMENT_HANDLERS,
    signingKeys: [EC_KEY],
    discount: true,
    fulfillment: true,
    operations: OPERATIONS,
    platforms: [
      {
        id: 'google',
        apiKey: 'google-key',
        profiles: [`${platformOrigin}/google`, `${platformOrigin}/google-2`],
      },
      { id: 'other', apiKey: 'other-key', profiles: [`${platformOrigin}/other`] },
    ],
    store,
    ...adapterOptions,
  });
  const gateway = await createGateway({
    config: makeGatewayConfig({
      merchant: { id: 'demo-store', name: 'Demo Store', publicBaseUrl },
      resources: resources(resourcesFor(ownMerchant ?? merchantOrigin, backendTimeoutMs)),
      payments: {},
    }),
    store,
    ...(logger !== undefined ? { logger } : {}),
    paymentProviders,
    protocolAdapters: [adapter],
  });
  const { url } = await gateway.listen();
  profileOrigins.set(url, platformOrigin);

  return {
    url,
    calls,
    profileFetches,
    nextReply(reply) {
      queued = reply;
    },
    holdReplies(until) {
      held = until;
    },
    adapter,
    store,
    async close() {
      await gateway.close().catch(() => {});
      for (const server of [merchant, platformServer]) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function overlay(store: ReceiptStore, overrides: Partial<ReceiptStore>): ReceiptStore {
  return new Proxy(store, {
    get(target, name) {
      if (name in overrides) return Reflect.get(overrides, name);
      const value = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const profileOrigins = new Map<string, string>();

export interface UcpRequestInit {
  readonly method?: string;
  /** Encode as JSON unless `raw` supplies the exact request text */
  readonly body?: unknown;
  readonly raw?: string;
  readonly platform?: 'google' | 'other';
  /** Profile path in `UCP-Agent`. Defaults to `/google` or `/other` by platform */
  readonly profile?: string;
  readonly key?: string;
  /** Override default headers or remove one by setting it to `undefined` */
  readonly headers?: Readonly<Record<string, string | undefined>>;
}

export interface UcpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

/** Build the platform's request headers with any test overrides */
export function ucpHeaders(stack: Pick<UcpStack, 'url'>, init: UcpRequestInit = {}) {
  const { platform = 'google', profile = `/${platform}`, key } = init;
  const hasBody = init.body !== undefined || init.raw !== undefined;
  const headers = Object.entries({
    'x-api-key': `${platform}-key`,
    'ucp-agent': `profile="${profileOrigins.get(stack.url)}${profile}"`,
    'content-type': hasBody ? 'application/json' : undefined,
    'idempotency-key': key,
    ...init.headers,
  }).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return Object.fromEntries(headers);
}

/** Call the UCP mount over HTTP and parse the JSON response */
export async function ucpFetch(
  stack: Pick<UcpStack, 'url'>,
  path: string,
  init: UcpRequestInit = {},
): Promise<UcpResult> {
  const raw = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
  const response = await fetch(`${stack.url}/ucp${path}`, {
    method: init.method ?? 'POST',
    headers: ucpHeaders(stack, init),
    ...(raw !== undefined ? { body: raw } : {}),
  });
  return {
    status: response.status,
    headers: response.headers,
    body: (await response.json()) as Record<string, unknown>,
  };
}
