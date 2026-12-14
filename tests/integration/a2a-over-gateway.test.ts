/**
 * The Agent Card fetched the way a client fetches it: over a real
 * `createGateway()` Fastify instance with a real `createA2aAdapter()` mounted.
 * Only a test that traverses the gateway shows the card is reachable at its
 * fixed path.
 *
 * Fakes: ReceiptStore and BackendExecutor. The adapter and the gateway are the
 * real ones.
 */
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayConfig } from '../../src/config';
import type { BackendExecutor } from '../../src/core';
import { createGateway, type GatewayInstance } from '../../src/gateway';
import { MOUNT_MAX_CONCURRENT_REQUESTS } from '../../src/gateway/adapters';
import { createA2aAdapter } from '../../src/protocols/a2a';
import type { A2aAgentCard, A2aTask } from '../../src/protocols/a2a/types';
import { createMcpAdapter } from '../../src/protocols/mcp';
import { createFakeStore } from '../unit/gateway/helpers';

process.env['NODE_ENV'] = 'test';

let gateway: GatewayInstance | undefined;

afterEach(async () => {
  await gateway?.close().catch(() => {});
  gateway = undefined;
});

function config(): GatewayConfig {
  return {
    version: 1,
    merchant: { id: 'demo-store', name: 'Demo Store', publicBaseUrl: 'http://localhost:8080' },
    server: { port: 0, host: '127.0.0.1', allowedOrigins: [] },
    storage: { receipts: { driver: 'sqlite', path: ':memory:' } },
    protocols: {
      http: { enabled: true },
      mcp: { enabled: true, mountPath: '/mcp' },
      a2a: { enabled: true, mountPath: '/a2a' },
      acp: { enabled: false, mountPath: '/acp' },
    },
    resources: [
      {
        id: 'weather_basic',
        name: 'Basic Weather',
        description: 'Current weather for a city.',
        inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
        handler: { type: 'http', method: 'GET', url: 'http://backend.local/weather/{city}' },
        pricing: { type: 'free' },
        exposedVia: ['http', 'mcp', 'a2a'],
        paymentMethods: [],
      },
      {
        id: 'mcp_only',
        name: 'MCP Only',
        inputSchema: { type: 'object', properties: {} },
        handler: { type: 'http', method: 'GET', url: 'http://backend.local/mcp-only' },
        pricing: { type: 'free' },
        exposedVia: ['mcp'],
        paymentMethods: [],
      },
    ],
    payments: {},
  };
}

// No merchant is reachable from a test; the adapter must never call one anyway
const backendCalls: unknown[] = [];
const backend: BackendExecutor = {
  async call(_handler, request) {
    backendCalls.push(request.input);
    return { status: 200, body: { forecast: 'sunny' }, headers: {}, durationMs: 1 };
  },
};

async function startGateway(): Promise<GatewayInstance> {
  gateway = await createGateway({
    config: config(),
    store: createFakeStore(),
    paymentProviders: [],
    protocolAdapters: [createMcpAdapter(), createA2aAdapter()],
    backend,
  });
  return gateway;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id: string | number | null;
  result?: { task?: A2aTask };
  error?: { code: number; message: string };
}

async function rpc(
  gw: GatewayInstance,
  payload: unknown,
  headers: Record<string, string> = { 'a2a-version': '1.0' },
): Promise<{ statusCode: number; body: JsonRpcResponse }> {
  const res = await gw.server.inject({
    method: 'POST',
    url: '/a2a',
    headers: { 'content-type': 'application/json', ...headers },
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  return { statusCode: res.statusCode, body: res.json<JsonRpcResponse>() };
}

function sendMessage(data: unknown, id: string | number = 'req-1'): unknown {
  return {
    jsonrpc: '2.0',
    id,
    method: 'SendMessage',
    params: {
      message: {
        role: 'ROLE_USER',
        messageId: 'msg-1',
        parts: [{ data, mediaType: 'application/json' }],
      },
    },
  };
}

describe('A2A agent card over the real gateway', () => {
  it('serves the card at the spec-fixed path with the gateway public base URL', async () => {
    const gw = await startGateway();

    const res = await gw.server.inject({ method: 'GET', url: '/.well-known/agent-card.json' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    const card = res.json<A2aAgentCard>();
    expect(card.supportedInterfaces).toEqual([
      {
        url: 'http://localhost:8080/a2a',
        protocolBinding: 'JSONRPC',
        protocolVersion: '1.0',
      },
    ]);
    expect(card.skills.map((s) => s.id)).toEqual(['weather_basic']);
    expect(card).not.toHaveProperty('url');
  });

  it('revalidates the card through the gateway with its ETag', async () => {
    const gw = await startGateway();
    const url = '/.well-known/agent-card.json';

    const first = await gw.server.inject({ method: 'GET', url });
    const etag = String(first.headers['etag']);
    expect(first.headers['cache-control']).toMatch(/max-age=\d+/);

    const revalidated = await gw.server.inject({
      method: 'GET',
      url,
      headers: { 'if-none-match': etag },
    });
    expect(revalidated.statusCode).toBe(304);
    expect(revalidated.body).toBe('');
  });

  it('leaves the gateway own well-known document and the MCP mount untouched', async () => {
    const gw = await startGateway();

    const wellKnown = await gw.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' });
    expect(wellKnown.statusCode).toBe(200);

    // POST is MCP's only method; a 200 here would mean the A2A card route had
    // swallowed the neighboring mount
    const mcp = await gw.server.inject({ method: 'GET', url: '/mcp' });
    expect(mcp.statusCode).toBe(405);
  });
});

describe('A2A JSON-RPC transport over the real gateway', () => {
  it('carries a call through the gateway, the adapter and the pipeline to a delivery', async () => {
    const gw = await startGateway();
    const { statusCode, body } = await rpc(
      gw,
      sendMessage({ resource: 'weather_basic', input: { city: 'Berlin' } }),
    );

    expect(statusCode).toBe(200);
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe('req-1');
    expect(body.error).toBeUndefined();
    const task = body.result?.task;
    expect(task?.status.state).toBe('TASK_STATE_COMPLETED');
    expect(task?.artifacts[0]?.parts[0]?.data).toEqual({ forecast: 'sunny' });
  });

  it('refuses a resource the config does not expose over a2a, as a failed task', async () => {
    const gw = await startGateway();
    const { body } = await rpc(gw, sendMessage({ resource: 'mcp_only', input: {} }));

    // A commerce answer, not a broken frame: the JSON-RPC layer stays clean
    expect(body.error).toBeUndefined();
    expect(body.result?.task?.status.state).toBe('TASK_STATE_FAILED');
    expect(body.result?.task?.artifacts[0]?.parts[0]?.data['code']).toBe('RESOURCE_NOT_FOUND');
  });

  it('answers input that fails the resource schema with a failed task', async () => {
    const gw = await startGateway();
    const { body } = await rpc(gw, sendMessage({ resource: 'weather_basic', input: { city: 42 } }));

    expect(body.error).toBeUndefined();
    expect(body.result?.task?.status.state).toBe('TASK_STATE_FAILED');
    expect(body.result?.task?.artifacts[0]?.parts[0]?.data['code']).toBe('INPUT_INVALID');
  });

  it('rejects the legacy message/send method name as unknown', async () => {
    const gw = await startGateway();
    const { body } = await rpc(gw, {
      jsonrpc: '2.0',
      id: 1,
      method: 'message/send',
      params: { message: { role: 'ROLE_USER', parts: [{ data: { resource: 'weather_basic' } }] } },
    });
    expect(body.error?.code).toBe(-32601);
  });

  it.each([
    ['a known but unsupported operation', 'SendStreamingMessage', -32004],
    ['a lookup of an unknown task', 'GetTask', -32001],
    ['a cancellation of an unknown task', 'CancelTask', -32001],
    ['a completely unknown method', 'DoSomething', -32601],
  ])('distinguishes %s', async (_label, method, code) => {
    const gw = await startGateway();
    // GetTask and CancelTask require an id
    const { body } = await rpc(gw, { jsonrpc: '2.0', id: 1, method, params: { id: 'task-1' } });
    expect(body.error?.code).toBe(code);
  });

  it.each([
    ['malformed JSON', '{"jsonrpc":', -32700],
    ['a non-object request', '"hello"', -32600],
    ['a batch request', '[{"jsonrpc":"2.0","id":1,"method":"SendMessage"}]', -32600],
  ])('rejects %s', async (_label, payload, code) => {
    const gw = await startGateway();
    const { statusCode, body } = await rpc(gw, payload);
    expect(statusCode).toBe(200);
    expect(body.error?.code).toBe(code);
  });

  it.each([
    ['a wrong jsonrpc version', { jsonrpc: '1.0', id: 1, method: 'SendMessage' }, -32600],
    ['a missing method', { jsonrpc: '2.0', id: 1 }, -32600],
    ['non-object params', { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: [] }, -32602],
  ])('rejects %s', async (_label, payload, code) => {
    const gw = await startGateway();
    const { body } = await rpc(gw, payload);
    expect(body.error?.code).toBe(code);
    expect(body.id).toBe(1);
  });

  it('maps an invalid invocation envelope to invalid params', async () => {
    const gw = await startGateway();
    const { body } = await rpc(gw, sendMessage({ input: { city: 'Berlin' } }));
    expect(body.error?.code).toBe(-32602);
  });

  it('maps a legal but unsupported A2A structure to unsupported operation', async () => {
    const gw = await startGateway();
    const { body } = await rpc(gw, {
      jsonrpc: '2.0',
      id: 'req-1',
      method: 'SendMessage',
      params: {
        message: {
          role: 'ROLE_USER',
          messageId: 'msg-1',
          parts: [{ text: 'give me the weather' }],
        },
      },
    });
    expect(body.error?.code).toBe(-32005);
  });

  it.each([
    ['a missing version header', {}],
    ['an older version', { 'a2a-version': '0.3' }],
    ['an unknown version', { 'a2a-version': '2.0' }],
  ])('returns VersionNotSupportedError with the request id for %s', async (_label, headers) => {
    const gw = await startGateway();
    const { statusCode, body } = await rpc(gw, sendMessage({ resource: 'weather_basic' }), {
      'content-type': 'application/json',
      ...headers,
    });
    expect(statusCode).toBe(200);
    expect(body.id).toBe('req-1');
    expect(body.error?.code).toBe(-32009);
    expect(body.error?.message).toContain('1.0');
  });

  it('answers 405 to a GET on the JSON-RPC mount', async () => {
    const gw = await startGateway();
    const res = await gw.server.inject({ method: 'GET', url: '/a2a' });
    expect(res.statusCode).toBe(405);
    expect(res.headers['allow']).toBe('POST');
    expect(res.json<JsonRpcResponse>().error?.code).toBe(-32600);
  });

  it('leaks no internals in any error message', async () => {
    const gw = await startGateway();
    const responses = await Promise.all([
      rpc(gw, '{"jsonrpc":'),
      rpc(gw, sendMessage({ resource: 7 })),
      rpc(gw, { jsonrpc: '2.0', id: 1, method: 'GetTask' }),
      rpc(gw, sendMessage({ resource: 'weather_basic' }), { 'content-type': 'application/json' }),
    ]);
    for (const { body } of responses) {
      expect(body.error?.code).toBeTypeOf('number');
      const message = body.error?.message ?? '';
      expect(message).not.toMatch(/\bat .*:\d+:\d+/); // stack frame
      expect(message).not.toMatch(/[/\\](src|node_modules)[/\\]/); // path
      expect(message).not.toMatch(/Error:|SQLITE|ZodError|TypeError/);
    }
  });
});

describe('A2A in gateway discovery', () => {
  it('publishes the A2A descriptor through the existing adapter mechanism', async () => {
    const gw = await startGateway();
    const doc = (
      await gw.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' })
    ).json<{
      protocols: Record<string, { enabled: boolean; mountPath?: string }>;
      adapters: {
        name: string;
        status: string;
        supportedSpec: string;
        unsupported?: string[];
        health: { status: string };
      }[];
    }>();

    const a2a = doc.adapters.find((adapter) => adapter.name === 'a2a');
    expect(a2a?.status).toBe('stable');
    expect(a2a?.supportedSpec).toBe('1.0.1');
    expect(a2a?.unsupported).toContain('SendStreamingMessage');
    expect(a2a?.health.status).toBe('pass');
    expect(doc.protocols['a2a']).toEqual({ enabled: true, mountPath: '/a2a' });

    // The neighboring adapter's own entry is untouched
    expect(doc.adapters.find((adapter) => adapter.name === 'mcp')?.status).toBe('stable');
  });

  it('omits the adapter entirely when a2a is not mounted', async () => {
    gateway = await createGateway({
      config: {
        ...config(),
        protocols: { ...config().protocols, a2a: { enabled: false, mountPath: '/a2a' } },
      },
      store: createFakeStore(),
      paymentProviders: [],
      protocolAdapters: [createMcpAdapter()],
      backend,
    });

    const doc = (
      await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' })
    ).json<{ adapters: { name: string }[] }>();
    expect(doc.adapters.map((adapter) => adapter.name)).toEqual(['mcp']);

    // Nothing serves the card path when no adapter claims it
    const card = await gateway.server.inject({
      method: 'GET',
      url: '/.well-known/agent-card.json',
    });
    expect(card.statusCode).toBe(404);
  });

  it('keeps MCP serving when the A2A adapter fails to start', async () => {
    const broken = createA2aAdapter();
    broken.start = async () => {
      throw new Error('a2a could not start');
    };

    gateway = await createGateway({
      config: config(),
      store: createFakeStore(),
      paymentProviders: [],
      protocolAdapters: [createMcpAdapter(), broken],
      backend,
    });

    const doc = (
      await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' })
    ).json<{ adapters: { name: string; health: { status: string; detail?: string } }[] }>();

    const a2a = doc.adapters.find((adapter) => adapter.name === 'a2a');
    expect(a2a?.health.status).toBe('fail');
    // The failure reason is internal; the anonymous route must not carry it
    expect(a2a?.health.detail).toBeUndefined();
    expect(doc.adapters.find((adapter) => adapter.name === 'mcp')?.health.status).toBe('pass');

    // MCP still answers, and no A2A route was mounted
    expect((await gateway.server.inject({ method: 'GET', url: '/mcp' })).statusCode).toBe(405);
    expect(
      (await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-card.json' }))
        .statusCode,
    ).toBe(404);
  });
});

/**
 * The request body reaches the adapter unconsumed. Fastify's built-in
 * `application/json` parser would otherwise hand the adapter a drained stream,
 * so this is driven through the gateway router, never the adapter directly.
 */
describe('A2A request body handoff through the real gateway', () => {
  it('carries a large body and non-ASCII input through intact', async () => {
    const gw = await startGateway();
    // Big enough to arrive in several socket chunks, so a handler that reads only
    // the first one fails here. `inject()` delivers a body as one chunk, so this
    // test goes over a real socket.
    const city = `Köln-${'ß'.repeat(40_000)}`;
    const { url } = await gw.listen();
    const res = await fetch(`${url}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify(sendMessage({ resource: 'weather_basic', input: { city } })),
    });
    const body = (await res.json()) as JsonRpcResponse;

    expect(body.error).toBeUndefined();
    expect(body.result?.task?.status.state).toBe('TASK_STATE_COMPLETED');
    expect(backendCalls.at(-1)).toEqual({ city });
  });

  it('reads the body when the client sends no content-type at all', async () => {
    const gw = await startGateway();
    const res = await gw.server.inject({
      method: 'POST',
      url: '/a2a',
      headers: { 'a2a-version': '1.0' },
      payload: JSON.stringify(
        sendMessage({ resource: 'weather_basic', input: { city: 'Berlin' } }),
      ),
    });

    expect(res.json<JsonRpcResponse>().result?.task?.status.state).toBe('TASK_STATE_COMPLETED');
  });
});

// One adapter's failure is never another's, and never the process's
describe('A2A adapter isolation', () => {
  it('keeps A2A serving when the MCP adapter fails to start', async () => {
    const brokenMcp = createMcpAdapter();
    brokenMcp.start = async () => {
      throw new Error('mcp could not start');
    };

    gateway = await createGateway({
      config: config(),
      store: createFakeStore(),
      paymentProviders: [],
      protocolAdapters: [brokenMcp, createA2aAdapter()],
      backend,
    });

    const card = await gateway.server.inject({
      method: 'GET',
      url: '/.well-known/agent-card.json',
    });
    expect(card.statusCode).toBe(200);

    const { body } = await rpc(
      gateway,
      sendMessage({ resource: 'weather_basic', input: { city: 'Berlin' } }),
    );
    expect(body.result?.task?.status.state).toBe('TASK_STATE_COMPLETED');

    expect((await gateway.server.inject({ method: 'GET', url: '/mcp' })).statusCode).toBe(404);
  });

  it('fails one request safely when the A2A handler throws, leaving the gateway alive', async () => {
    const adapter = createA2aAdapter();
    const realHandleHttp = adapter.handleHttp.bind(adapter);
    let explode = true;
    adapter.handleHttp = async (req, res) => {
      if (explode) throw new Error('handler exploded: /var/secret/path');
      return realHandleHttp(req, res);
    };

    gateway = await createGateway({
      config: config(),
      store: createFakeStore(),
      paymentProviders: [],
      protocolAdapters: [createMcpAdapter(), adapter],
      backend,
    });

    const failed = await gateway.server.inject({
      method: 'POST',
      url: '/a2a',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      payload: JSON.stringify(
        sendMessage({ resource: 'weather_basic', input: { city: 'Berlin' } }),
      ),
    });
    expect(failed.statusCode).toBe(500);
    expect(failed.payload).not.toContain('/var/secret/path');

    // The process is fine and every other surface still answers, including this
    // adapter's card route and, once it stops throwing, its mount
    explode = false;
    expect(
      (await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-card.json' }))
        .statusCode,
    ).toBe(200);
    expect((await gateway.server.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    const { body } = await rpc(
      gateway,
      sendMessage({ resource: 'weather_basic', input: { city: 'Berlin' } }),
    );
    expect(body.result?.task?.status.state).toBe('TASK_STATE_COMPLETED');
  });
});

describe('busy refusals over the real gateway', () => {
  const BUSY = 'Too many requests are in progress; retry shortly.';

  interface Answer {
    status: number;
    headers: Headers;
    body: unknown;
  }

  async function call(base: string, path: string, init: RequestInit = {}): Promise<Answer> {
    const res = await fetch(`${base}${path}`, init);
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: JSON.parse(text) as unknown };
  }

  const post = (base: string, path: string) =>
    call(base, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: '{}',
    });

  // Open requests without sending their bodies so they hold the adapter's slots.
  // Probe the mount until it returns a busy response.
  async function fill(base: string, path: string, held: net.Socket[]): Promise<Answer> {
    const { hostname, port } = new URL(base);
    for (let i = 0; i < MOUNT_MAX_CONCURRENT_REQUESTS; i += 1) {
      const socket = net.connect(Number(port), hostname);
      socket.on('error', () => {});
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n`,
      );
      held.push(socket);
    }
    let busy: Answer | undefined;
    await vi.waitFor(async () => {
      busy = await post(base, path);
      expect(busy.status).toBe(503);
    });
    return busy as Answer;
  }

  async function listening(): Promise<string> {
    const gw = await startGateway();
    return gw.server.listen({ port: 0, host: '127.0.0.1' });
  }

  it.each([
    ['MCP', '/mcp'],
    ['A2A', '/a2a'],
  ])('answers an excess %s request with a JSON-RPC error and Retry-After', async (_label, path) => {
    const base = await listening();
    const held: net.Socket[] = [];
    try {
      const busy = await fill(base, path, held);

      expect(busy.headers.get('retry-after')).toBe('1');
      expect(busy.headers.get('content-type')).toBe('application/json');
      expect(busy.body).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: BUSY },
      });
    } finally {
      for (const socket of held) socket.destroy();
    }
  });

  it('answers the Agent Card route in its own error shape while A2A is full', async () => {
    const base = await listening();
    const held: net.Socket[] = [];
    try {
      await fill(base, '/a2a', held);
      const card = await call(base, '/.well-known/agent-card.json');

      expect(card.status).toBe(503);
      expect(card.headers.get('retry-after')).toBe('1');
      expect(card.body).toEqual({ error: BUSY });
    } finally {
      for (const socket of held) socket.destroy();
    }
  });
});
