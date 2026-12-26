/**
 * 2.12.1 wire baseline for the x402 and MPP rails before the provider lifecycle
 * contract (2.13.0). Each case captures the HTTP, MCP and A2A answers: status,
 * headers without `date`, `connection` and `keep-alive`, and the body. x402
 * cases also capture the A2A x402 extension. Some cases capture the stored
 * payment attempts and events too.
 *
 * MCP carries each rail's proof in `_meta` and A2A in `_payment`. A frozen
 * `Date` makes MPP challenge IDs, credentials and receipts repeatable. One
 * loopback server fakes the facilitator and the merchant backend and answers
 * each case's way.
 *
 * No golden may change while the contract moves. An mppx upgrade may change
 * MPP goldens; its commit names each difference.
 *
 * The 2.13.0 baseline covers both rail orders and discovery for the test
 * resources. At that version, the gateway served each two-rail resource on
 * its first rail. Record every buyer-visible change to these snapshots in
 * the commit that updates them.
 *
 * The 2.14.0 baseline covers the remaining routes before the UCP adapter:
 * health, readiness, the operator ledger, ACP with the requests its merchant
 * receives, and the paths UCP uses, which answer 404 while UCP is off.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Challenge, Credential } from 'mppx';
import { charge as clientCharge } from 'mppx/evm/client';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type GatewayConfig, parseConfig } from '../../src/config';
import {
  NOOP_LOGGER,
  PAYMENT_HEADER,
  PAYMENT_INPUT_FIELD,
  PAYMENT_REQUIRED_HEADER,
  type ReceiptStore,
} from '../../src/core';
import { createGateway, type GatewayInstance } from '../../src/gateway';
import { createConfiguredPaymentProviders } from '../../src/gateway/payment-providers';
import { MPP_MCP_CREDENTIAL_META_KEY } from '../../src/payments/mpp/transport';
import { createPaymentProof } from '../../src/payments/x402/client';
import { X402_MCP_PAYMENT_META_KEY } from '../../src/payments/x402/transport';
import { createA2aAdapter } from '../../src/protocols/a2a';
import { A2A_X402_EXTENSION_URI } from '../../src/protocols/a2a/x402-extension';
import { createMcpAdapter } from '../../src/protocols/mcp';
import { createSqliteReceiptStore } from '../../src/storage/receipts';
import { PACKAGE_VERSION } from '../../src/version';
import {
  acpHeaders,
  COMPLETE_REQUEST,
  CREATE_REQUEST,
  startAcpStack,
  UPDATE_REQUEST,
} from '../conformance/acp/support/gateway';
import { createFakeIdGenerator } from '../unit/core/execution/helpers';

process.env['NODE_ENV'] = 'test';

const GOLDEN = './goldens/2.12.1';
const TWO_RAIL_GOLDEN = './goldens/2.13.0';
const ROUTE_GOLDEN = './goldens/2.14.0';
const NOW = new Date('2026-12-18T00:00:00.000Z');
const NETWORK = 'eip155:84532';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x1111111111111111111111111111111111111111';
// Anvil account 2. LOCAL DEVELOPMENT ONLY - DO NOT FUND
const BUYER_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as const;
const BUYER = privateKeyToAccount(BUYER_KEY);
// A fixed nonce and validity window keep the x402 signature deterministic
const NONCE = `0x${'42'.repeat(32)}` as const;
const VALID_BEFORE = 4_102_444_800;
const TX = `0x${'ab'.repeat(32)}`;
const RETRY_KEY = 'golden-retry-key-0001';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const DROPPED_HEADERS = new Set(['date', 'connection', 'keep-alive']);

type Rail = 'x402' | 'mpp';
type Surface = 'http' | 'mcp' | 'a2a' | 'a2aExtension';

// How the fake facilitator and backend answer the current case
const state = {
  verify: 'ok' as 'ok' | 'invalid' | 'permit2' | 'down',
  settle: 'ok' as 'ok' | 'refused' | 'down',
  backend: 'ok' as 'ok' | 'fail',
};
let upstream: Server;
let upstreamUrl = '';

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function startUpstream(): Promise<void> {
  upstream = createServer(async (req, res) => {
    await readBody(req);
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const path = req.url ?? '';
    if (path === '/facilitator/supported') {
      reply(200, {
        kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK }],
        extensions: [],
        signers: {},
      });
    } else if (path === '/facilitator/verify') {
      if (state.verify === 'down') reply(500, { error: 'boom' });
      else if (state.verify === 'ok') reply(200, { isValid: true, payer: BUYER.address });
      else {
        const invalidReason =
          state.verify === 'permit2' ? 'permit2_allowance_required' : 'insufficient_funds';
        reply(200, { isValid: false, invalidReason, payer: BUYER.address });
      }
    } else if (path === '/facilitator/settle') {
      if (state.settle === 'down') reply(500, { error: 'boom' });
      else if (state.settle === 'ok') {
        reply(200, { success: true, transaction: TX, network: NETWORK, payer: BUYER.address });
      } else {
        reply(200, {
          success: false,
          errorReason: 'insufficient_funds',
          transaction: '',
          network: NETWORK,
          payer: BUYER.address,
        });
      }
    } else if (path.startsWith('/backend/')) {
      if (state.backend === 'ok') reply(200, { report: 'paid' });
      else reply(500, { error: 'backend down' });
    } else {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) =>
    upstream.listen(0, '127.0.0.1', () => {
      upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

function paidResource(rails: Rail | readonly Rail[], extra: Record<string, unknown> = {}) {
  const payments = [rails].flat();
  return {
    name: `Report paid with ${payments.join(' or ')}`,
    input: {
      type: 'object',
      properties: { symbol: { type: 'string' } },
      required: ['symbol'],
      additionalProperties: false,
    },
    backend: { type: 'http', method: 'GET', url: `${upstreamUrl}/backend/report` },
    pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
    expose: ['http', 'mcp', 'a2a'],
    payments,
    ...extra,
  };
}

const REDELIVERY = { idempotency: { redelivery: { retentionHours: 24 } } };

// Each rail's resources: its default settlement order, the other order, and redelivery
const RESOURCES = {
  x402: { authorization: 'x402_report', upfront: 'x402_upfront', redelivery: 'x402_redelivery' },
  mpp: { upfront: 'mpp_report', authorization: 'mpp_authorization', redelivery: 'mpp_redelivery' },
} as const;

// Two-rail resources keyed by their first listed rail
const TWO_RAIL_RESOURCES = { x402: 'x402_then_mpp', mpp: 'mpp_then_x402' } as const;

function goldenConfig(): GatewayConfig {
  return parseConfig(
    {
      version: 1,
      merchant: {
        id: 'golden-store',
        name: 'Golden Store',
        publicBaseUrl: 'https://gateway.example',
      },
      server: { port: 8080, host: '127.0.0.1' },
      storage: { receipts: { driver: 'sqlite', path: ':memory:' } },
      protocols: {
        http: { enabled: true },
        mcp: { enabled: true, mountPath: '/mcp' },
        a2a: { enabled: true, mountPath: '/a2a' },
      },
      resources: {
        x402_report: paidResource('x402'),
        x402_upfront: paidResource('x402', { paymentFlow: 'upfront' }),
        x402_redelivery: paidResource('x402', REDELIVERY),
        mpp_report: paidResource('mpp'),
        mpp_authorization: paidResource('mpp', { paymentFlow: 'authorization' }),
        mpp_redelivery: paidResource('mpp', REDELIVERY),
        x402_then_mpp: paidResource(['x402', 'mpp']),
        mpp_then_x402: paidResource(['mpp', 'x402']),
      },
      payments: {
        x402: {
          enabled: true,
          network: NETWORK,
          rpcUrl: `${upstreamUrl}/rpc`,
          payTo: PAY_TO,
          maxTimeoutSeconds: 120,
          facilitator: { mode: 'remote', url: `${upstreamUrl}/facilitator` },
        },
        mpp: {
          enabled: true,
          network: NETWORK,
          rpcUrl: `${upstreamUrl}/rpc`,
          asset: USDC,
          assetName: 'USDC',
          assetVersion: '2',
          recipient: PAY_TO,
          realm: 'gateway.example',
          challengeSecret: 'golden-mpp-challenge-secret-'.padEnd(32, 'x'),
          facilitator: { mode: 'remote', url: `${upstreamUrl}/facilitator` },
        },
      },
    },
    {},
  );
}

interface Running {
  readonly gw: GatewayInstance;
  readonly store: ReceiptStore;
}

async function startGateway(adminToken?: string): Promise<Running> {
  const base = goldenConfig();
  const config =
    adminToken === undefined ? base : { ...base, server: { ...base.server, adminToken } };
  const store = createSqliteReceiptStore({ path: ':memory:' });
  await store.init();
  const gw = await createGateway({
    config,
    store,
    paymentProviders: await createConfiguredPaymentProviders(config.payments, NOOP_LOGGER),
    protocolAdapters: [
      createMcpAdapter({ mountPath: '/mcp' }),
      createA2aAdapter({ mountPath: '/a2a', agentName: config.merchant.name, store }),
    ],
    logger: NOOP_LOGGER,
    ids: createFakeIdGenerator(),
  });
  return { gw, store };
}

interface Answer {
  readonly status: number;
  readonly headers: Record<string, unknown>;
  readonly decodedHeaders?: Record<string, unknown>;
  readonly body: unknown;
}

// Base64 or base64url JSON, as in PAYMENT-REQUIRED, PAYMENT-RESPONSE and Payment-Receipt
function decodedJson(value: unknown): unknown {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/_-]+=*$/.test(value)) return undefined;
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

// Keep the body's bytes: compact JSON is stored parsed, SSE frames line by line
function bodyOf(raw: string): unknown {
  const parsed = parseJson(raw);
  if (parsed !== undefined && JSON.stringify(parsed) === raw) return { json: parsed };
  if (raw.startsWith('event:')) {
    const lines = raw.split('\n').map((line) => {
      const data = line.startsWith('data: ') ? parseJson(line.slice(6)) : undefined;
      return data !== undefined && JSON.stringify(data) === line.slice(6) ? { data } : line;
    });
    return { sse: lines };
  }
  return { text: raw };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function answerOf(res: {
  statusCode: number;
  headers: Record<string, unknown>;
  body: string;
}): Answer {
  const headers = Object.fromEntries(
    Object.entries(res.headers)
      .filter(([name]) => !DROPPED_HEADERS.has(name))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const decoded = Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) => {
      const json = decodedJson(value);
      return json === undefined ? [] : [[name, json]];
    }),
  );
  return {
    status: res.statusCode,
    headers,
    ...(Object.keys(decoded).length > 0 ? { decodedHeaders: decoded } : {}),
    body: bodyOf(res.body),
  };
}

const INPUT = { symbol: 'ETH' };

function invokeHttp(gw: GatewayInstance, resource: string, headers: Record<string, string> = {}) {
  return gw.server.inject({
    method: 'POST',
    url: `/api/resources/${resource}/invoke`,
    headers: { 'content-type': 'application/json', ...headers },
    payload: JSON.stringify(INPUT),
  });
}

function callMcp(gw: GatewayInstance, resource: string, meta?: Record<string, unknown>) {
  return gw.server.inject({
    method: 'POST',
    url: '/mcp',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: resource, arguments: INPUT, ...(meta !== undefined ? { _meta: meta } : {}) },
    },
  });
}

function sendA2a(gw: GatewayInstance, message: Record<string, unknown>, extension = false) {
  return gw.server.inject({
    method: 'POST',
    url: '/a2a',
    headers: {
      'content-type': 'application/json',
      'a2a-version': '1.0',
      ...(extension ? { 'a2a-extensions': A2A_X402_EXTENSION_URI } : {}),
    },
    payload: JSON.stringify({
      jsonrpc: '2.0',
      id: 'golden',
      method: 'SendMessage',
      params: { message: { role: 'ROLE_USER', messageId: 'msg-golden', ...message } },
    }),
  });
}

function callA2a(gw: GatewayInstance, resource: string, payment?: string) {
  const input = { ...INPUT, ...(payment !== undefined ? { [PAYMENT_INPUT_FIELD]: payment } : {}) };
  return sendA2a(gw, {
    parts: [{ data: { resource, input }, mediaType: 'application/json' }],
  });
}

// The x402 offer and the MPP challenge each surface issues
async function x402Offer(gw: GatewayInstance, resource: string): Promise<Record<string, unknown>> {
  const res = await invokeHttp(gw, resource);
  const header = res.headers[PAYMENT_REQUIRED_HEADER];
  const envelope = decodedJson(header) as { accepts: Record<string, unknown>[] } | undefined;
  const offer = envelope?.accepts[0];
  if (offer === undefined) throw new Error('no x402 offer');
  return offer;
}

async function x402Proof(gw: GatewayInstance, resource: string, retryKey = false): Promise<string> {
  return createPaymentProof({
    buyerPrivateKey: BUYER_KEY,
    accepts: await x402Offer(gw, resource),
    ...(retryKey
      ? { extensions: { 'payment-identifier': { info: { required: false, id: RETRY_KEY } } } }
      : {}),
    overrides: { nonce: NONCE, validBefore: VALID_BEFORE },
  });
}

// Read the challenge from a JSON or SSE body
function mppChallengeOf(text: string): string {
  const match = /"wwwAuthenticate":("(?:[^"\\]|\\.)*")/.exec(text);
  if (!match?.[1]) throw new Error('no MPP challenge');
  return JSON.parse(match[1]) as string;
}

async function mppCredential(
  gw: GatewayInstance,
  resource: string,
  surface: Surface,
): Promise<string> {
  let header: unknown;
  if (surface === 'http') header = (await invokeHttp(gw, resource)).headers['www-authenticate'];
  else if (surface === 'mcp') header = mppChallengeOf((await callMcp(gw, resource)).body);
  else header = mppChallengeOf((await callA2a(gw, resource)).body);
  const challenge = Challenge.deserialize(String(header)) as never;
  const client = clientCharge({ account: BUYER, authorization: { name: 'USDC', version: '2' } });
  return String(await client.createCredential({ challenge, context: {} }));
}

// A proof for the surface's own carrier
type Proof = {
  readonly http: Record<string, string>;
  readonly meta: Record<string, unknown>;
  readonly field: string;
};

async function proofFor(
  gw: GatewayInstance,
  rail: Rail,
  surface: Surface,
  resource: string,
  retryKey = false,
): Promise<Proof> {
  if (rail === 'x402') {
    const signed = await x402Proof(gw, resource, retryKey);
    return {
      http: { [PAYMENT_HEADER]: signed },
      meta: { [X402_MCP_PAYMENT_META_KEY]: decodedJson(signed) },
      field: signed,
    };
  }
  const credential = await mppCredential(gw, resource, surface);
  return {
    http: { authorization: credential, ...(retryKey ? { 'idempotency-key': RETRY_KEY } : {}) },
    meta: { [MPP_MCP_CREDENTIAL_META_KEY]: Credential.deserialize(credential) },
    field: credential,
  };
}

const MALFORMED: Record<Rail, Proof> = {
  x402: {
    http: { [PAYMENT_HEADER]: 'not-a-proof' },
    meta: { [X402_MCP_PAYMENT_META_KEY]: 'not a payment payload' },
    field: 'not-a-proof',
  },
  mpp: {
    http: { authorization: 'Payment not-a-credential' },
    meta: { [MPP_MCP_CREDENTIAL_META_KEY]: { challenge: {}, payload: {} } },
    field: 'Payment not-a-credential',
  },
};

async function send(
  gw: GatewayInstance,
  surface: Surface,
  resource: string,
  proof?: Proof,
): Promise<Answer> {
  if (surface === 'http') return answerOf(await invokeHttp(gw, resource, proof?.http));
  if (surface === 'mcp') return answerOf(await callMcp(gw, resource, proof?.meta));
  if (surface === 'a2a') return answerOf(await callA2a(gw, resource, proof?.field));
  // The x402 extension: a task asks for payment, then a message on it pays
  const required = await sendA2a(
    gw,
    { parts: [{ data: { resource, input: INPUT }, mediaType: 'application/json' }] },
    true,
  );
  if (proof === undefined) return answerOf(required);
  const { task } = required.json<{ result: { task: { id: string; contextId: string } } }>().result;
  const payload = parseJson(Buffer.from(proof.field, 'base64').toString('utf8')) ?? proof.field;
  return answerOf(
    await sendA2a(
      gw,
      {
        taskId: task.id,
        contextId: task.contextId,
        parts: [{ text: 'Here is the payment authorization.' }],
        metadata: { 'x402.payment.status': 'payment-submitted', 'x402.payment.payload': payload },
      },
      true,
    ),
  );
}

interface Case {
  readonly rails: readonly Rail[];
  readonly surfaces?: readonly Surface[];
  readonly verify?: typeof state.verify;
  readonly settle?: typeof state.settle;
  readonly backend?: typeof state.backend;
  readonly resource?: 'authorization' | 'upfront' | 'redelivery';
  // Capture the stored attempts and events after the last request
  readonly stored?: boolean;
  check?(store: ReceiptStore): Promise<void>;
  run(gw: GatewayInstance, rail: Rail, surface: Surface, resource: string): Promise<Answer>;
}

const BOTH: readonly Rail[] = ['x402', 'mpp'];
const pay = async (gw: GatewayInstance, rail: Rail, surface: Surface, resource: string) =>
  send(gw, surface, resource, await proofFor(gw, rail, surface, resource));
const payTwice = async (gw: GatewayInstance, rail: Rail, surface: Surface, resource: string) => {
  const proof = await proofFor(gw, rail, surface, resource, true);
  await send(gw, surface, resource, proof);
  return send(gw, surface, resource, proof);
};

const CASES: Record<string, Case> = {
  'no-proof': { rails: BOTH, run: (gw, _rail, surface, resource) => send(gw, surface, resource) },
  malformed: {
    rails: BOTH,
    run: (gw, rail, surface, resource) => send(gw, surface, resource, MALFORMED[rail]),
  },
  'v1-only-header': {
    rails: ['x402'],
    surfaces: ['http'],
    run: async (gw, _rail, _surface, resource) =>
      answerOf(await invokeHttp(gw, resource, { 'x-payment': await x402Proof(gw, resource) })),
  },
  'permit2-allowance': { rails: ['x402'], verify: 'permit2', run: pay },
  'verify-refused': { rails: BOTH, verify: 'invalid', stored: true, run: pay },
  'provider-unavailable': { rails: BOTH, verify: 'down', run: pay },
  'settlement-refused': { rails: BOTH, settle: 'refused', stored: true, run: pay },
  'settlement-uncertain': { rails: BOTH, settle: 'down', stored: true, run: pay },
  'replay-unfinished': { rails: BOTH, settle: 'down', run: payTwice },
  paid: { rails: BOTH, stored: true, run: pay },
  'replay-settled': { rails: BOTH, run: payTwice },
  'backend-failure-authorization': {
    rails: BOTH,
    backend: 'fail',
    resource: 'authorization',
    stored: true,
    run: pay,
  },
  'backend-failure-upfront': {
    rails: BOTH,
    backend: 'fail',
    resource: 'upfront',
    stored: true,
    run: pay,
  },
  redelivery: {
    rails: BOTH,
    resource: 'redelivery',
    // The retry gets the stored response; only the first request settles
    check: async (store) =>
      expect((await store.listPaymentAttempts()).map(({ status }) => status)).toEqual(['settled']),
    run: payTwice,
  },
};

// The surfaces each rail's case runs on: MPP's retry key is an HTTP header
function surfacesOf(name: string, test: Case, rail: Rail): readonly Surface[] {
  if (test.surfaces !== undefined) return test.surfaces;
  if (rail === 'mpp') return name === 'redelivery' ? ['http'] : ['http', 'mcp', 'a2a'];
  return ['http', 'mcp', 'a2a', 'a2aExtension'];
}

async function storedOf(store: ReceiptStore): Promise<unknown> {
  return {
    attempts: await store.listPaymentAttempts(),
    events: (await store.listEvents()).map(({ type, data }) => ({ type, data })),
  };
}

function normalized(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
    .replaceAll(upstreamUrl, 'http://upstream.invalid')
    .replaceAll(PACKAGE_VERSION, '<package-version>')
    .replaceAll(UUID, '<uuid>');
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  await startUpstream();
});
afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

// Use a fresh gateway and store for each surface to isolate its response
async function captureOf(name: string, test: Case, rail: Rail, resource: string): Promise<string> {
  const capture: Record<string, unknown> = {};
  for (const surface of surfacesOf(name, test, rail)) {
    Object.assign(state, {
      verify: test.verify ?? 'ok',
      settle: test.settle ?? 'ok',
      backend: test.backend ?? 'ok',
    });
    const { gw, store } = await startGateway();
    try {
      const answer = await test.run(gw, rail, surface, resource);
      capture[surface] = test.stored ? { ...answer, stored: await storedOf(store) } : answer;
      await test.check?.(store);
    } finally {
      await gw.close();
      await store.close();
    }
  }
  return normalized(capture);
}

describe('2.12.1 goldens: rail answers over HTTP, MCP and A2A', () => {
  for (const [name, test] of Object.entries(CASES)) {
    for (const rail of test.rails) {
      it(`${rail} ${name}`, async () => {
        const resource =
          RESOURCES[rail][test.resource ?? (rail === 'x402' ? 'authorization' : 'upfront')];
        await expect(await captureOf(name, test, rail, resource)).toMatchFileSnapshot(
          `${GOLDEN}/${rail}-${name}.json`,
        );
      });
    }
  }
});

describe('2.13.0 goldens: a resource that lists both rails', () => {
  // Use the first listed rail for cases that need no extra resource configuration
  const cases = Object.entries(CASES).filter(
    ([, test]) => test.rails === BOTH && test.resource === undefined,
  );
  for (const [name, test] of cases) {
    for (const rail of BOTH) {
      it(`${rail} first: ${name}`, async () => {
        await expect(
          await captureOf(name, test, rail, TWO_RAIL_RESOURCES[rail]),
        ).toMatchFileSnapshot(`${TWO_RAIL_GOLDEN}/${rail}-first-${name}.json`);
      });
    }
  }

  it.each([
    ['http', 'x402'],
    ['http', 'mpp'],
    ['mcp', 'x402'],
    ['mcp', 'mpp'],
    ['a2a', 'x402'],
    ['a2a', 'mpp'],
    ['a2aExtension', 'x402'],
  ] as const)('%s: a buyer pays with %s when it is listed second', async (surface, rail) => {
    Object.assign(state, { verify: 'ok', settle: 'ok', backend: 'ok' });
    const { gw, store } = await startGateway();
    try {
      const resource = TWO_RAIL_RESOURCES[rail === 'x402' ? 'mpp' : 'x402'];

      const paid = await pay(gw, rail, surface, resource);

      expect(paid.status).toBe(200);
      expect(JSON.stringify(paid.body)).toContain('{"report":"paid"}');
      expect(await store.listPaymentAttempts()).toMatchObject([
        { provider: rail, resourceId: resource, status: 'settled', externalReference: TX },
      ]);
    } finally {
      await gw.close();
      await store.close();
    }
  });

  it('discovery: MCP tools, the Agent Card, the resource list and the well-known document', async () => {
    const { gw, store } = await startGateway();
    try {
      const tools = await gw.server.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      });
      const get = async (url: string) =>
        answerOf(await gw.server.inject({ method: 'GET', url })).body;
      await expect(
        normalized({
          tools: answerOf(tools).body,
          agentCard: await get('/.well-known/agent-card.json'),
          resources: await get('/api/resources'),
          wellKnown: await get('/.well-known/agent-commerce'),
        }),
      ).toMatchFileSnapshot(`${TWO_RAIL_GOLDEN}/discovery.json`);
    } finally {
      await gw.close();
      await store.close();
    }
  });
});

const ADMIN_TOKEN = 'golden-admin-token';

// Added by Node's HTTP client, whose values change between Node versions
const CLIENT_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'connection',
  'content-length',
  'host',
  'sec-fetch-mode',
  'user-agent',
]);

// UCP's paths at a mount and at the root, which exist only with the adapter on
const UCP_PATHS = [
  ['GET', '/.well-known/ucp'],
  ['POST', '/ucp/checkout-sessions'],
  ['GET', '/ucp/orders/order_1'],
  ['POST', '/checkout-sessions'],
  ['GET', '/orders/order_1'],
] as const;

describe('2.14.0 goldens: the remaining routes', () => {
  it('health, readiness, the operator ledger after a purchase, and the UCP paths', async () => {
    Object.assign(state, { verify: 'ok', settle: 'ok', backend: 'ok' });
    const { gw, store } = await startGateway(ADMIN_TOKEN);
    try {
      const paid = await pay(gw, 'x402', 'http', RESOURCES.x402.authorization);
      expect(paid.status).toBe(200);
      const [attempt] = await store.listPaymentAttempts();
      const [transaction] = (await store.listTransactions?.({}))?.transactions ?? [];
      if (attempt === undefined || transaction === undefined) throw new Error('no purchase');

      const answers: Record<string, Answer> = {};
      const authorization = `Bearer ${ADMIN_TOKEN}`;
      const capture = async (method: 'GET' | 'POST', url: string, payload?: object) => {
        answers[`${method} ${url}`] = answerOf(
          await gw.server.inject({
            method,
            url,
            headers: { authorization },
            ...(payload !== undefined ? { payload } : {}),
          }),
        );
      };
      answers['GET /api/receipts without the admin token'] = answerOf(
        await gw.server.inject({ method: 'GET', url: '/api/receipts' }),
      );
      for (const url of [
        '/health',
        '/ready',
        '/api/receipts',
        '/api/receipts?undelivered=true',
        '/api/events',
        '/api/payment-attempts',
        '/api/payment-attempts?uncertain=true',
        '/api/transactions',
        '/api/transactions?state=no_such_state',
        '/api/transactions?limit=0',
        `/api/transactions/${transaction.id}`,
        '/api/transactions/no_such_transaction',
      ]) {
        await capture('GET', url);
      }
      const resolution = { status: 'settled', actor: 'golden', reason: 'golden' };
      await capture('POST', `/api/payment-attempts/${attempt.id}/resolve`, resolution);
      await capture('POST', '/api/payment-attempts/no_such_attempt/resolve', resolution);
      await capture('POST', '/api/resources/no_such_resource/invoke', INPUT);
      for (const [method, url] of UCP_PATHS) {
        await capture(method, url, method === 'POST' ? {} : undefined);
        expect(answers[`${method} ${url}`]?.status).toBe(404);
      }
      expect(answers['GET /api/transactions']?.status).toBe(200);
      expect(answers['GET /api/receipts without the admin token']?.status).toBe(401);
      // Events hold a measured duration, whose digits also change the content length
      const stable = normalized(answers)
        .replaceAll(/"durationMs": \d+/g, '"durationMs": "<ms>"')
        .replaceAll(/"content-length": "\d+"/g, '"content-length": "<bytes>"');
      await expect(stable).toMatchFileSnapshot(`${ROUTE_GOLDEN}/routes.json`);
    } finally {
      await gw.close();
      await store.close();
    }
  });

  it('ACP: discovery, one checkout lifecycle, refusals and the merchant requests', async () => {
    const stack = await startAcpStack({ stateful: true });
    try {
      const answers: Record<string, Answer> = {};
      const call = async (
        name: string,
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {},
      ) => {
        const res = await fetch(`${stack.url}${path}`, {
          method,
          headers: acpHeaders({ 'idempotency-key': `golden-${name}`, ...headers }),
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        answers[name] = answerOf({
          statusCode: res.status,
          headers: Object.fromEntries(res.headers),
          body: await res.text(),
        });
      };
      const sessions = '/acp/checkout_sessions';
      const create = { 'idempotency-key': 'golden-create' };
      await call('discovery', 'GET', '/.well-known/acp.json');
      await call('create', 'POST', sessions, CREATE_REQUEST, { 'request-id': 'golden-request' });
      await call('create replayed', 'POST', sessions, CREATE_REQUEST, create);
      await call(
        'create key reused',
        'POST',
        sessions,
        { ...CREATE_REQUEST, currency: 'eur' },
        create,
      );
      await call('update', 'POST', `${sessions}/cs_1`, UPDATE_REQUEST);
      await call('get', 'GET', `${sessions}/cs_1`);
      await call('complete', 'POST', `${sessions}/cs_1/complete`, COMPLETE_REQUEST);
      await call('cancel refused by the merchant', 'POST', `${sessions}/cs_1/cancel`);
      await call('second create', 'POST', sessions, CREATE_REQUEST);
      await call('cancel', 'POST', `${sessions}/cs_2/cancel`);
      await call('unknown session', 'GET', `${sessions}/cs_9`);
      await call('wrong token', 'GET', `${sessions}/cs_1`, undefined, {
        authorization: 'Bearer x',
      });
      await call('wrong version', 'GET', `${sessions}/cs_1`, undefined, {
        'api-version': '2026-01-01',
      });
      await call('wrong method', 'DELETE', `${sessions}/cs_1`);
      await call('unknown path', 'POST', '/acp/carts', {});
      const merchantRequests = stack.calls.map((sent) => ({
        ...sent,
        headers: Object.fromEntries(
          Object.entries(sent.headers).filter(([name]) => !CLIENT_HEADERS.has(name)),
        ),
      }));

      expect(answers['create key reused']?.status).toBe(422);
      expect(answers['complete']?.status).toBe(200);
      await expect(normalized({ answers, merchantRequests })).toMatchFileSnapshot(
        `${ROUTE_GOLDEN}/acp.json`,
      );
    } finally {
      await stack.close();
    }
  });
});
