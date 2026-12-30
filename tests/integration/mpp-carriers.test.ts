/**
 * One MPP payment over each surface, through the real gateway and adapters.
 *
 * HTTP carries MPP in its own authentication headers. MCP and A2A carry the
 * same credential string in `_payment`. The provider and the x402 settlement
 * provider are real; only the x402 HTTP facilitator client is mocked.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Challenge, Receipt } from 'mppx';
import { Mppx } from 'mppx/client';
import { charge as clientCharge } from 'mppx/evm/client';
import type { LocalAccount } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAp2AuthorizationProvider } from '../../src/authorization/ap2';
import { AP2_CHECKOUT_PROFILE } from '../../src/authorization/ap2/constants';
import { computeInputHash } from '../../src/authorization/ap2/profile';
import type { GatewayConfig } from '../../src/config';
import {
  AUTHORIZATION_HEADER,
  type AuthorizationProvider,
  type BackendExecutor,
  type Clock,
  PAYMENT_HEADER,
  PAYMENT_INPUT_FIELD,
  type ReceiptStore,
} from '../../src/core';
import { CHALLENGE_CLAIM_GRACE_MS } from '../../src/core/execution/pipeline/challenge-claim';
import { createGateway, type GatewayInstance } from '../../src/gateway';
import { createMppPaymentProvider, type MppProviderOptions } from '../../src/payments/mpp/provider';
import { createA2aAdapter } from '../../src/protocols/a2a';
import { createMcpAdapter } from '../../src/protocols/mcp';
import { createSqliteReceiptStore } from '../../src/storage/receipts';
import {
  checkoutPayload,
  createParties,
  mintMandate,
  signCheckoutJwt,
} from '../unit/authorization-ap2/fixtures';
import { createFakeStore } from '../unit/gateway/helpers';

const SETTLED_TX = `0x${'ab'.repeat(32)}`;

process.env['NODE_ENV'] = 'test';

const facilitator = vi.hoisted(() => ({ verify: vi.fn(), settle: vi.fn() }));
vi.mock('@x402/core/http', () => ({
  FacilitatorResponseError: class extends Error {},
  HTTPFacilitatorClient: class {
    verify(...args: unknown[]) {
      return facilitator.verify(...args);
    }
    settle(...args: unknown[]) {
      return facilitator.settle(...args);
    }
  },
}));

const ASSET = '0x1111111111111111111111111111111111111111' as const;
const AUTHORIZATION = { name: 'MockUSDC', version: '2' };
const recipient = privateKeyToAccount(generatePrivateKey()).address;
const buyer = privateKeyToAccount(generatePrivateKey());
const REPORT = { report: 'paid' };

type EvmChallenge = Parameters<ReturnType<typeof clientCharge>['createCredential']>[0]['challenge'];

let gateway: GatewayInstance | undefined;

beforeEach(() => {
  facilitator.verify.mockReset().mockResolvedValue({ isValid: true });
  facilitator.settle
    .mockReset()
    .mockResolvedValue({ success: true, transaction: SETTLED_TX, network: 'eip155:31337' });
});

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
        id: 'market_report',
        name: 'Market report',
        description: 'A paid report.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: { type: 'http', method: 'GET', url: 'http://backend.local/report' },
        pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
        exposedVia: ['http', 'mcp', 'a2a'],
        paymentMethods: ['mpp'],
      },
    ],
    payments: {},
  };
}

const backend: BackendExecutor = {
  async call() {
    return { status: 200, body: REPORT, headers: {}, durationMs: 1 };
  },
};

async function startGateway(
  store: ReceiptStore = createFakeStore(),
  backendExecutor: BackendExecutor = backend,
  mpp: Partial<MppProviderOptions> = {},
  extra: {
    readonly clock?: Clock;
    readonly config?: GatewayConfig;
    readonly authorizationProviders?: readonly AuthorizationProvider[];
  } = {},
): Promise<GatewayInstance> {
  gateway = await createGateway({
    config: extra.config ?? config(),
    store,
    ...(extra.clock !== undefined ? { clock: extra.clock } : {}),
    ...(extra.authorizationProviders !== undefined
      ? { authorizationProviders: extra.authorizationProviders }
      : {}),
    paymentProviders: [
      createMppPaymentProvider({
        network: 'eip155:31337',
        recipient,
        asset: ASSET,
        assetName: AUTHORIZATION.name,
        assetVersion: AUTHORIZATION.version,
        realm: 'gateway.test',
        challengeSecret: 's'.repeat(32),
        rpcUrl: 'http://127.0.0.1:19321', // never contacted: the facilitator client is mocked
        facilitator: {
          mode: 'remote',
          url: 'https://facilitator.example.com',
          auth: { type: 'none' },
        },
        ...(extra.clock !== undefined ? { clock: extra.clock } : {}),
        ...mpp,
      }),
    ],
    protocolAdapters: [createMcpAdapter(), createA2aAdapter()],
    backend: backendExecutor,
  });
  return gateway;
}

async function credentialFor(
  wwwAuthenticate: unknown,
  account: LocalAccount = buyer,
): Promise<string> {
  expect(typeof wwwAuthenticate).toBe('string');
  const challenge = Challenge.deserialize(wwwAuthenticate as string) as unknown as EvmChallenge;
  const client = clientCharge({ account, authorization: AUTHORIZATION });
  return String(await client.createCredential({ challenge, context: {} }));
}

function invokeHttp(gw: GatewayInstance, headers: Record<string, string> = {}, body = '{}') {
  return gw.server.inject({
    method: 'POST',
    url: '/api/resources/market_report/invoke',
    headers: { 'content-type': 'application/json', ...headers },
    payload: body,
  });
}

interface McpToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

async function callMcp(gw: GatewayInstance, args: Record<string, unknown>): Promise<McpToolResult> {
  const res = await gw.server.inject({
    method: 'POST',
    url: '/mcp',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'market_report', arguments: args },
    },
  });
  // Streamable HTTP can frame the reply as a single SSE event
  const raw = res.body.startsWith('event:')
    ? (res.body.split('\n').find((line) => line.startsWith('data:')) ?? '').slice(5)
    : res.body;
  return (JSON.parse(raw) as { result: McpToolResult }).result;
}

async function callA2a(
  gw: GatewayInstance,
  input: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const res = await gw.server.inject({
    method: 'POST',
    url: '/a2a',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
    payload: JSON.stringify({
      jsonrpc: '2.0',
      id: 'req-1',
      method: 'SendMessage',
      params: {
        message: {
          role: 'ROLE_USER',
          messageId: 'msg-1',
          parts: [{ data: { resource: 'market_report', input }, mediaType: 'application/json' }],
        },
      },
    }),
  });
  const body = res.json<{
    result?: { task?: { artifacts: { parts: { data: Record<string, unknown> }[] }[] } };
  }>();
  return body.result?.task?.artifacts[0]?.parts[0]?.data;
}

function wwwAuthenticateOf(envelope: Record<string, unknown> | undefined): unknown {
  const payment = envelope?.['payment'] as { envelope?: { wwwAuthenticate?: unknown } } | undefined;
  return payment?.envelope?.wwwAuthenticate;
}

const failingBackend: BackendExecutor = {
  async call() {
    throw new Error('backend down');
  },
};

describe('MPP over HTTP', () => {
  it('answers an unpaid request with a payment-required problem document', async () => {
    const gw = await startGateway();

    const challenged = await invokeHttp(gw);

    expect(challenged.statusCode).toBe(402);
    expect(challenged.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(challenged.headers['www-authenticate']).toMatch(/^Payment /);
    expect(challenged.json()).toMatchObject({
      type: 'https://paymentauth.org/problems/payment-required',
      title: 'Payment Required',
      status: 402,
      detail: expect.stringContaining('Payment of 0.01 USDC is required'),
      code: 'PAYMENT_REQUIRED',
      resourceId: 'market_report',
      payment: { provider: 'mpp' },
    });
  });

  it('accepts the mppx fetch retry from a problem-document challenge', async () => {
    const gw = await startGateway();
    const client = Mppx.create({
      methods: [clientCharge({ account: buyer, authorization: AUTHORIZATION })],
      polyfill: false,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const res = await gw.server.inject({
          method: 'POST',
          url: new URL(request.url).pathname,
          headers: Object.fromEntries(request.headers),
          payload: await request.text(),
        });
        return new Response(res.body, {
          status: res.statusCode,
          headers: res.headers as Record<string, string>,
        });
      },
    });

    const paid = await client.fetch('http://gateway.test/api/resources/market_report/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(paid.status).toBe(200);
    expect(await paid.json()).toEqual(REPORT);
    expect(paid.headers.get('payment-receipt')).not.toBeNull();
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
  });

  it('challenges with WWW-Authenticate, accepts Authorization: Payment and returns Payment-Receipt', async () => {
    const gw = await startGateway();

    const challenged = await invokeHttp(gw);
    expect(challenged.statusCode).toBe(402);
    expect(challenged.headers['payment-required']).toBeUndefined();
    const credential = await credentialFor(challenged.headers['www-authenticate']);

    const paid = await invokeHttp(gw, { authorization: credential });

    expect(paid.statusCode).toBe(200);
    expect(paid.json()).toEqual(REPORT);
    const receipt = Receipt.deserialize(String(paid.headers['payment-receipt']));
    // Check the EVM receipt's challenge and chain identifiers
    expect(receipt).toMatchObject({
      method: 'evm',
      reference: SETTLED_TX,
      status: 'success',
      challengeId: Challenge.deserialize(String(challenged.headers['www-authenticate'])).id,
      chainId: 31337,
    });
    expect(paid.headers['cache-control']).toBe('private');
  });

  it('persists a settled payment and rejects the credential replay', async () => {
    const store = createSqliteReceiptStore({ path: ':memory:' });
    await store.init();
    const gw = await startGateway(store);
    const credential = await credentialFor((await invokeHttp(gw)).headers['www-authenticate']);

    expect((await invokeHttp(gw, { authorization: credential })).statusCode).toBe(200);
    const replayed = await invokeHttp(gw, { authorization: credential });

    // A spent credential returns 402 with a new challenge and the
    // invalid-challenge problem type
    expect(replayed.statusCode).toBe(402);
    expect(replayed.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(replayed.json()).toMatchObject({
      type: 'https://paymentauth.org/problems/invalid-challenge',
      status: 402,
      code: 'PAYMENT_REPLAYED',
    });
    expect(replayed.headers['www-authenticate']).toMatch(/^Payment /);
    const [receipt] = await store.listReceipts();
    expect(receipt?.payment).toMatchObject({
      provider: 'mpp',
      status: 'settled',
      externalReference: SETTLED_TX,
      network: 'eip155:31337',
    });
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    await store.close();
  });

  it('answers a rejected credential with a fresh challenge the client can pay', async () => {
    const gw = await startGateway();
    const first = (await invokeHttp(gw)).headers['www-authenticate'];
    facilitator.verify.mockResolvedValueOnce({
      isValid: false,
      invalidReason: 'insufficient_funds',
    });

    const refused = await invokeHttp(gw, { authorization: await credentialFor(first) });

    expect(refused.statusCode).toBe(402);
    expect(refused.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(refused.json()).toMatchObject({
      type: 'https://paymentauth.org/problems/verification-failed',
      title: 'Verification Failed',
      status: 402,
      detail: 'The payment was refused: insufficient_funds.',
      code: 'PAYMENT_INVALID',
      details: { reason: 'insufficient_funds' },
    });
    expect(refused.headers['cache-control']).toBe('no-store');
    const fresh = refused.headers['www-authenticate'];
    expect(fresh).not.toBe(first);
    const paid = await invokeHttp(gw, { authorization: await credentialFor(fresh) });
    expect(paid.statusCode).toBe(200);
  });

  it('reports a spent nonce as an already-used challenge', async () => {
    const gw = await startGateway();
    const first = (await invokeHttp(gw)).headers['www-authenticate'];
    facilitator.verify.mockResolvedValueOnce({
      isValid: false,
      invalidReason: 'invalid_exact_evm_nonce_already_used',
    });

    const refused = await invokeHttp(gw, { authorization: await credentialFor(first) });

    expect(refused.statusCode).toBe(402);
    expect(refused.json()).toMatchObject({
      type: 'https://paymentauth.org/problems/invalid-challenge',
      title: 'Invalid Challenge',
      status: 402,
      detail: 'The challenge has already been used for a payment.',
      code: 'PAYMENT_INVALID',
      details: { reason: 'challenge_already_used' },
    });
    const fresh = refused.headers['www-authenticate'];
    expect(fresh).toMatch(/^Payment /);
    expect(fresh).not.toBe(first);
    expect(facilitator.settle).not.toHaveBeenCalled();
  });

  it('refuses a spent credential with 409 and no challenge while its settlement is uncertain', async () => {
    const store = createSqliteReceiptStore({ path: ':memory:' });
    await store.init();
    const gw = await startGateway(store);
    const credential = await credentialFor((await invokeHttp(gw)).headers['www-authenticate']);
    facilitator.settle.mockRejectedValueOnce(new Error('socket hang up'));
    expect((await invokeHttp(gw, { authorization: credential })).statusCode).toBe(502);
    expect((await store.listPaymentAttempts())[0]?.status).toBe('settlement-uncertain');

    // Simulate a landed transfer by making verification report a spent nonce
    facilitator.verify.mockResolvedValueOnce({
      isValid: false,
      invalidReason: 'invalid_exact_evm_nonce_already_used',
    });
    const retry = await invokeHttp(gw, { authorization: credential });

    expect(retry.statusCode).toBe(409);
    expect(retry.json()).toMatchObject({ code: 'PAYMENT_REPLAYED' });
    expect(retry.headers['www-authenticate']).toBeUndefined();
  });

  it('withholds the response and rechallenges after settlement refusal', async () => {
    let backendCalls = 0;
    const counting: BackendExecutor = {
      async call() {
        backendCalls += 1;
        return { status: 200, body: REPORT, headers: {}, durationMs: 1 };
      },
    };
    const gw = await startGateway(createFakeStore(), counting, { paymentFlow: 'authorization' });
    const first = (await invokeHttp(gw)).headers['www-authenticate'];
    facilitator.settle.mockResolvedValueOnce({
      success: false,
      errorReason: 'insufficient_funds',
      transaction: '',
      network: 'eip155:31337',
    });

    const refused = await invokeHttp(gw, { authorization: await credentialFor(first) });

    expect(backendCalls).toBe(1);
    expect(refused.statusCode).toBe(402);
    expect(refused.json()).toMatchObject({
      type: 'https://paymentauth.org/problems/verification-failed',
      code: 'PAYMENT_SETTLEMENT_FAILED',
    });
    expect(refused.json()).not.toHaveProperty('report');
    const fresh = refused.headers['www-authenticate'];
    expect(fresh).toMatch(/^Payment /);
    expect(fresh).not.toBe(first);
    const settlement = JSON.parse(
      Buffer.from(String(refused.headers['payment-response']), 'base64').toString('utf8'),
    );
    expect(settlement).toMatchObject({ success: false, errorReason: 'insufficient_funds' });
    expect(refused.headers['payment-receipt']).toBeUndefined();
  });

  it('does not settle or reuse a credential after backend failure', async () => {
    const store = createSqliteReceiptStore({ path: ':memory:' });
    await store.init();
    const gw = await startGateway(store, failingBackend, { paymentFlow: 'authorization' });
    const credential = await credentialFor((await invokeHttp(gw)).headers['www-authenticate']);

    const failed = await invokeHttp(gw, { authorization: credential });

    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ code: 'BACKEND_ERROR' });
    expect(failed.json().details ?? {}).not.toHaveProperty('payment');
    expect(failed.headers['payment-receipt']).toBeUndefined();
    expect(failed.headers['payment-response']).toBeUndefined();
    expect((await store.listPaymentAttempts())[0]).toMatchObject({
      status: 'rejected',
      rejectionReason: 'backend_failed',
    });

    // The unspent nonce still passes the facilitator check, so the gateway's
    // reservation is what refuses the second presentation
    const again = await invokeHttp(gw, { authorization: credential });

    expect(again.statusCode).toBe(402);
    expect(again.json()).toMatchObject({
      type: 'https://paymentauth.org/problems/invalid-challenge',
      code: 'PAYMENT_REPLAYED',
    });
    expect(again.headers['www-authenticate']).toMatch(/^Payment /);
    expect(facilitator.settle).not.toHaveBeenCalled();
    await store.close();
  });

  it('reports an upfront settlement after backend failure without Payment-Receipt', async () => {
    const gw = await startGateway(createFakeStore(), failingBackend, { paymentFlow: 'upfront' });
    const credential = await credentialFor((await invokeHttp(gw)).headers['www-authenticate']);

    const res = await invokeHttp(gw, { authorization: credential });

    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    expect(res.json()).toMatchObject({ code: 'BACKEND_ERROR' });
    // MPP puts the receipt in the error body, not a Payment-Receipt header
    expect(res.headers['payment-receipt']).toBeUndefined();
    expect(res.headers['payment-response']).toBeDefined();
    const receipt = Receipt.deserialize(String(res.json().details.payment.receipt));
    expect(receipt).toMatchObject({ method: 'evm', reference: SETTLED_TX, status: 'success' });
  });

  it('binds the digest of the request body bytes into the challenge', async () => {
    const gw = await startGateway();

    const challenged = await invokeHttp(gw, {}, '{ }');

    const digest = createHash('sha256').update('{ }').digest('base64');
    expect(Challenge.deserialize(String(challenged.headers['www-authenticate'])).digest).toBe(
      `sha-256=:${digest}:`,
    );
  });

  it('refuses a credential sent with a different body, then settles it with the original', async () => {
    const gw = await startGateway();
    const credential = await credentialFor(
      (await invokeHttp(gw, {}, '{ }')).headers['www-authenticate'],
    );

    // The same JSON in different bytes is a different body
    const swapped = await invokeHttp(gw, { authorization: credential }, '{}');

    expect(swapped.statusCode).toBe(402);
    expect(swapped.json()).toMatchObject({
      type: 'https://paymentauth.org/problems/verification-failed',
      detail: 'The request body differs from the one the challenge was issued for.',
      message: 'body_digest_mismatch',
      code: 'PAYMENT_INVALID',
    });
    expect(facilitator.settle).not.toHaveBeenCalled();
    const paid = await invokeHttp(gw, { authorization: credential }, '{ }');
    expect(paid.statusCode).toBe(200);
  });

  it('treats an Authorization header in another scheme as no payment', async () => {
    const gw = await startGateway();
    const res = await invokeHttp(gw, { authorization: 'Bearer operator-token' });
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ code: 'PAYMENT_REQUIRED' });
  });

  it('ignores an MPP credential sent in the x402 payment header', async () => {
    const gw = await startGateway();
    const credential = await credentialFor((await invokeHttp(gw)).headers['www-authenticate']);
    const res = await invokeHttp(gw, { [PAYMENT_HEADER]: credential });
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ code: 'PAYMENT_REQUIRED' });
    expect(facilitator.verify).not.toHaveBeenCalled();
    expect(facilitator.settle).not.toHaveBeenCalled();
  });
});

describe('MPP over MCP and A2A', () => {
  it('settles a credential passed in the MCP _payment argument', async () => {
    const gw = await startGateway();
    const challenged = await callMcp(gw, {});
    const credential = await credentialFor(wwwAuthenticateOf(challenged.structuredContent));

    const paid = await callMcp(gw, { [PAYMENT_INPUT_FIELD]: credential });

    expect(paid.isError).not.toBe(true);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
  });

  it('settles a credential passed in the A2A _payment input field', async () => {
    const gw = await startGateway();
    const credential = await credentialFor(wwwAuthenticateOf(await callA2a(gw, {})));

    const paid = await callA2a(gw, { [PAYMENT_INPUT_FIELD]: credential });

    expect(paid).toEqual(REPORT);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
  });
});

describe('single-use MPP challenges across payers', () => {
  const secondBuyer = privateKeyToAccount(generatePrivateKey());

  it('refuses a second payer using the same challenge without settling (SQLite)', async () => {
    const store = createSqliteReceiptStore({ path: ':memory:' });
    await store.init();
    try {
      const gw = await startGateway(store);
      const challengeHeader = (await invokeHttp(gw)).headers['www-authenticate'];
      const firstCred = await credentialFor(challengeHeader, buyer);
      const secondCred = await credentialFor(challengeHeader, secondBuyer);

      const first = await invokeHttp(gw, { authorization: firstCred });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toEqual(REPORT);

      const second = await invokeHttp(gw, { authorization: secondCred });
      expect(second.statusCode).toBe(402);
      expect(second.headers['content-type']).toContain('application/problem+json');
      expect(second.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/invalid-challenge',
        title: 'Invalid Challenge',
        code: 'PAYMENT_INVALID',
        message: 'challenge_already_used',
        details: { reason: 'challenge_already_used' },
      });
      expect(second.headers['www-authenticate']).toMatch(/^Payment /);
      expect(second.headers['payment-receipt']).toBeUndefined();
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
      expect(await store.listPaymentAttempts()).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  it('allows only one of two concurrent payers racing on the same challenge', async () => {
    const store = createSqliteReceiptStore({ path: ':memory:' });
    await store.init();
    try {
      const gw = await startGateway(store);
      const challengeHeader = (await invokeHttp(gw)).headers['www-authenticate'];
      const firstCred = await credentialFor(challengeHeader, buyer);
      const secondCred = await credentialFor(challengeHeader, secondBuyer);

      const [a, b] = await Promise.all([
        invokeHttp(gw, { authorization: firstCred }),
        invokeHttp(gw, { authorization: secondCred }),
      ]);

      const statuses = [a.statusCode, b.statusCode].sort((x, y) => x - y);
      expect(statuses).toEqual([200, 402]);
      const refused = a.statusCode === 402 ? a : b;
      expect(refused.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/invalid-challenge',
        code: 'PAYMENT_INVALID',
        details: { reason: 'challenge_already_used' },
      });
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
      expect(await store.listPaymentAttempts()).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  it.each([
    ['unchanged', 'http://localhost:8080'],
    ['changed', 'https://shop.example'],
  ])(
    'still refuses a second payer after a restart with publicBaseUrl %s',
    async (_, publicBaseUrl) => {
      const dir = mkdtempSync(join(tmpdir(), 'agent-commerce-mpp-challenge-'));
      const dbPath = join(dir, 'receipts.sqlite');
      try {
        const firstStore = createSqliteReceiptStore({ path: dbPath });
        await firstStore.init();
        const firstGw = await startGateway(firstStore);
        const challengeHeader = (await invokeHttp(firstGw)).headers['www-authenticate'];
        const firstCred = await credentialFor(challengeHeader, buyer);
        const secondCred = await credentialFor(challengeHeader, secondBuyer);

        expect((await invokeHttp(firstGw, { authorization: firstCred })).statusCode).toBe(200);
        await firstGw.close();
        await firstStore.close();
        gateway = undefined;

        const reopened = createSqliteReceiptStore({ path: dbPath });
        await reopened.init();
        let secondGw: GatewayInstance | undefined;
        try {
          const restarted = config();
          secondGw = await startGateway(
            reopened,
            backend,
            {},
            { config: { ...restarted, merchant: { ...restarted.merchant, publicBaseUrl } } },
          );
          const refused = await invokeHttp(secondGw, { authorization: secondCred });
          expect(refused.statusCode).toBe(402);
          expect(refused.json()).toMatchObject({
            type: 'https://paymentauth.org/problems/invalid-challenge',
            code: 'PAYMENT_INVALID',
            details: { reason: 'challenge_already_used' },
          });
          expect(facilitator.settle).toHaveBeenCalledTimes(1);
        } finally {
          await secondGw?.close();
          gateway = undefined;
          await reopened.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('refuses a second payer even on a store without idempotency claims', async () => {
    const store = createFakeStore();
    const gw = await startGateway(store);
    const challengeHeader = (await invokeHttp(gw)).headers['www-authenticate'];
    const firstCred = await credentialFor(challengeHeader, buyer);
    const secondCred = await credentialFor(challengeHeader, secondBuyer);

    expect((await invokeHttp(gw, { authorization: firstCred })).statusCode).toBe(200);
    const second = await invokeHttp(gw, { authorization: secondCred });
    expect(second.statusCode).toBe(402);
    expect(second.json()).toMatchObject({
      code: 'PAYMENT_INVALID',
      details: { reason: 'challenge_already_used' },
    });
    expect(store.events.findLast(({ type }) => type === 'payment.rejected')?.data).toEqual({
      reason: 'challenge_already_used',
    });
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
  });

  it('answers 409 without a challenge when the refused payer has an uncertain settlement', async () => {
    const store = createFakeStore();
    store.findPaymentAttemptByReplayKey = async (key) => store.attempts.get(key);
    const firstGw = await startGateway(store);
    const challengeHeader = (await invokeHttp(firstGw)).headers['www-authenticate'];
    const firstCred = await credentialFor(challengeHeader, buyer);
    const secondCred = await credentialFor(challengeHeader, secondBuyer);
    facilitator.settle.mockRejectedValueOnce(new Error('socket hang up'));
    await invokeHttp(firstGw, { authorization: firstCred });
    expect([...store.attempts.values()].map(({ status }) => status)).toEqual([
      'settlement-uncertain',
    ]);
    await firstGw.close();

    // This store retains attempts across restarts but loses challenge claims.
    // A second payer can claim the challenge while the first payment is unresolved.
    const secondGw = await startGateway(store);
    expect((await invokeHttp(secondGw, { authorization: secondCred })).statusCode).toBe(200);
    const resent = await invokeHttp(secondGw, { authorization: firstCred });

    expect(resent.statusCode).toBe(409);
    expect(resent.json()).toMatchObject({
      code: 'PAYMENT_REPLAYED',
      details: { attemptStatus: 'settlement-uncertain' },
    });
    expect(resent.headers['www-authenticate']).toBeUndefined();
    expect(store.events.findLast(({ type }) => type === 'payment.rejected')?.data).toEqual({
      reason: 'PAYMENT_REPLAYED',
    });
    expect(facilitator.settle).toHaveBeenCalledTimes(2);
  });

  it('does not burn the challenge when an earlier payer fails verification', async () => {
    const store = createSqliteReceiptStore({ path: ':memory:' });
    await store.init();
    try {
      const gw = await startGateway(store);
      const challengeHeader = (await invokeHttp(gw)).headers['www-authenticate'];
      const failedCred = await credentialFor(challengeHeader, secondBuyer);
      const validCred = await credentialFor(challengeHeader, buyer);

      facilitator.verify.mockResolvedValueOnce({
        isValid: false,
        invalidReason: 'insufficient_funds',
      });
      const failed = await invokeHttp(gw, { authorization: failedCred });
      expect(failed.statusCode).toBe(402);
      expect(facilitator.settle).not.toHaveBeenCalled();

      const paid = await invokeHttp(gw, { authorization: validCred });
      expect(paid.statusCode).toBe(200);
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
    } finally {
      await store.close();
    }
  });

  it('refuses a second payer across surfaces (HTTP then A2A)', async () => {
    const store = createSqliteReceiptStore({ path: ':memory:' });
    await store.init();
    try {
      const gw = await startGateway(store);
      // Use an unbound A2A challenge so both HTTP and A2A accept its digest
      const challengeHeader = wwwAuthenticateOf(await callA2a(gw, {}));
      const firstCred = await credentialFor(challengeHeader, buyer);
      const secondCred = await credentialFor(challengeHeader, secondBuyer);

      expect((await invokeHttp(gw, { authorization: firstCred })).statusCode).toBe(200);
      const refused = await callA2a(gw, { [PAYMENT_INPUT_FIELD]: secondCred });
      expect(refused).toMatchObject({
        status: 'error',
        code: 'PAYMENT_INVALID',
        details: { reason: 'challenge_already_used' },
      });
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
    } finally {
      await store.close();
    }
  });

  it('fails closed without settling when the challenge claim store throws', async () => {
    const base = createSqliteReceiptStore({ path: ':memory:' });
    await base.init();
    const broken: ReceiptStore = {
      ...base,
      claimIdempotencyKey: async () => {
        throw new Error('disk full');
      },
    };
    try {
      const gw = await startGateway(broken);
      const challengeHeader = (await invokeHttp(gw)).headers['www-authenticate'];
      const cred = await credentialFor(challengeHeader, buyer);

      const res = await invokeHttp(gw, { authorization: cred });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ code: 'STORAGE_ERROR' });
      expect(facilitator.settle).not.toHaveBeenCalled();
    } finally {
      await base.close();
    }
  });

  it.each(['sqlite', 'memory'] as const)(
    'retains the claim past challenge expiry during the grace window (%s)',
    async (mode) => {
      let nowMs = Date.now();
      const clock: Clock = {
        now: () => new Date(nowMs),
        nowIso: () => new Date(nowMs).toISOString(),
        monotonicMs: () => nowMs,
      };
      const sqlite =
        mode === 'sqlite' ? createSqliteReceiptStore({ path: ':memory:', clock }) : undefined;
      await sqlite?.init();
      const store: ReceiptStore = sqlite ?? createFakeStore();
      try {
        const gw = await startGateway(store, backend, { challengeTtlSeconds: 60 }, { clock });
        const challengeHeader = (await invokeHttp(gw)).headers['www-authenticate'];
        const firstCred = await credentialFor(challengeHeader, buyer);
        const secondCred = await credentialFor(challengeHeader, secondBuyer);

        expect((await invokeHttp(gw, { authorization: firstCred })).statusCode).toBe(200);

        // Payer B submits just before challenge expiry; the clock crosses expiresAt
        // during facilitator.verify() before the claim check runs.
        nowMs += 59_000;
        facilitator.verify.mockImplementationOnce(async () => {
          nowMs += 5_000;
          return { isValid: true };
        });

        const second = await invokeHttp(gw, { authorization: secondCred });
        expect(second.statusCode).toBe(402);
        expect(second.json()).toMatchObject({
          type: 'https://paymentauth.org/problems/invalid-challenge',
          code: 'PAYMENT_INVALID',
          details: { reason: 'challenge_already_used' },
        });
        expect(facilitator.settle).toHaveBeenCalledTimes(1);

        // Still held just before the 10-minute grace window ends
        nowMs += CHALLENGE_CLAIM_GRACE_MS - 10_000;
        // Sanity: verify() rejects directly once past expiresAt
        const expired = await invokeHttp(gw, { authorization: secondCred });
        expect(expired.statusCode).toBe(402);
        expect(expired.json()).toMatchObject({
          code: 'PAYMENT_INVALID',
          details: { reason: 'challenge_expired' },
        });
      } finally {
        await sqlite?.close();
      }
    },
  );

  it('keeps the challenge claimed as completed when reservePaymentAttempt hits a storage error', async () => {
    const base = createSqliteReceiptStore({ path: ':memory:' });
    await base.init();
    let failFirstReserve = true;
    const flaky: ReceiptStore = {
      ...base,
      reservePaymentAttempt: async (reservation) => {
        if (failFirstReserve) {
          failFirstReserve = false;
          throw new Error('transient sqlite busy');
        }
        return base.reservePaymentAttempt(reservation);
      },
    };
    try {
      const gw = await startGateway(flaky);
      const challengeHeader = (await invokeHttp(gw)).headers['www-authenticate'];
      const firstCred = await credentialFor(challengeHeader, buyer);
      const secondCred = await credentialFor(challengeHeader, secondBuyer);

      // First payer's claim is persisted as completed even though payment reservation threw
      const failed = await invokeHttp(gw, { authorization: firstCred });
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).toMatchObject({ code: 'STORAGE_ERROR' });
      expect(facilitator.settle).not.toHaveBeenCalled();

      // Claim is completed immediately, never left as an unresolved or non-expiring in_flight row
      expect(await base.recoverIdempotencyKeys({ release: false })).toBe(0);
      const summary = await base.summary({ orphanHoldMinAgeMs: 0 });
      expect(summary.unresolvedIdempotencyKeys).toBe(0);
      expect(summary.unresolvedPaymentKeys).toBe(0);

      // A second payer is still refused without settling
      const second = await invokeHttp(gw, { authorization: secondCred });
      expect(second.statusCode).toBe(402);
      expect(second.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/invalid-challenge',
        code: 'PAYMENT_INVALID',
        details: { reason: 'challenge_already_used' },
      });
      expect(facilitator.settle).not.toHaveBeenCalled();

      // The original payer can still retry and succeed once storage recovers
      const retried = await invokeHttp(gw, { authorization: firstCred });
      expect(retried.statusCode).toBe(200);
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
    } finally {
      await base.close();
    }
  });

  // Require AP2 on each resource and sign test mandates for the provider to verify
  async function requireMandates(store: ReceiptStore) {
    const parties = await createParties();
    const nowSec = Math.floor(Date.now() / 1000);
    const ap2 = createAp2AuthorizationProvider({
      config: {
        enabled: true,
        specVersion: '0.2.0',
        mode: 'direct',
        trust: {
          mandateIssuers: parties.mandateIssuers,
          checkoutIssuers: parties.checkoutIssuers,
        },
        clockSkewSeconds: 60,
        replay: { path: ':memory:' },
      },
      store,
    });
    const gatedConfig: GatewayConfig = {
      ...config(),
      resources: config().resources.map((res) => ({
        ...res,
        authorization: { required: ['ap2'] },
      })),
    };
    const mintFor = async (jti: string) => {
      const checkoutJwt = await signCheckoutJwt(
        parties.checkoutSigner,
        checkoutPayload({
          iat: nowSec - 30,
          exp: nowSec + 300,
          jti,
          agent_commerce: {
            profile: AP2_CHECKOUT_PROFILE,
            resource_id: 'market_report',
            input_hash: computeInputHash({}),
            amount: '0.01',
            currency: 'USDC',
            destination: recipient,
            network: 'eip155:31337',
            asset: ASSET,
            payment_method: 'mpp',
          },
        }),
      );
      const presentation = await mintMandate(parties.mandateSigner, checkoutJwt, {
        payloadOverrides: { iat: nowSec - 10, exp: nowSec + 300 },
      });
      return Buffer.from(JSON.stringify({ method: 'ap2', payload: presentation }), 'utf8').toString(
        'base64url',
      );
    };
    return { ap2, gatedConfig, mintFor };
  }

  it('releases the AP2 mandate when the challenge claim cannot be stored', async () => {
    const base = createSqliteReceiptStore({ path: ':memory:' });
    await base.init();
    const claimIdempotencyKey = vi
      .fn(base.claimIdempotencyKey)
      .mockRejectedValueOnce(new Error('disk full'));
    const { ap2, gatedConfig, mintFor } = await requireMandates(base);
    try {
      const gw = await startGateway(
        { ...base, claimIdempotencyKey },
        backend,
        {},
        { config: gatedConfig, authorizationProviders: [ap2] },
      );
      const headers = {
        authorization: await credentialFor((await invokeHttp(gw)).headers['www-authenticate']),
        [AUTHORIZATION_HEADER]: await mintFor('checkout_mpp_1'),
      };

      const failed = await invokeHttp(gw, headers);
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).toMatchObject({ code: 'STORAGE_ERROR' });
      expect(facilitator.settle).not.toHaveBeenCalled();

      // The retry can succeed only if the gateway released the mandate
      expect((await invokeHttp(gw, headers)).statusCode).toBe(200);
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
    } finally {
      ap2.close();
      await base.close();
    }
  });

  it('releases the refused second payer AP2 mandate so it remains usable on a fresh challenge', async () => {
    const store = createSqliteReceiptStore({ path: ':memory:' });
    await store.init();
    const { ap2, gatedConfig, mintFor } = await requireMandates(store);
    try {
      const gw = await startGateway(
        store,
        backend,
        {},
        {
          config: gatedConfig,
          authorizationProviders: [ap2],
        },
      );
      const challengeHeader = (await invokeHttp(gw)).headers['www-authenticate'];
      const firstCred = await credentialFor(challengeHeader, buyer);
      const secondCred = await credentialFor(challengeHeader, secondBuyer);
      const firstMandate = await mintFor('checkout_mpp_1');
      const secondMandate = await mintFor('checkout_mpp_2');

      const first = await invokeHttp(gw, {
        authorization: firstCred,
        [AUTHORIZATION_HEADER]: firstMandate,
      });
      expect(first.statusCode).toBe(200);

      // Second payer's challenge is refused and their AP2 mandate hold is released
      const refused = await invokeHttp(gw, {
        authorization: secondCred,
        [AUTHORIZATION_HEADER]: secondMandate,
      });
      expect(refused.statusCode).toBe(402);
      expect(refused.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/invalid-challenge',
        code: 'PAYMENT_INVALID',
        details: { reason: 'challenge_already_used' },
      });
      expect(facilitator.settle).toHaveBeenCalledTimes(1);

      // Second payer reuses the released AP2 mandate with the replacement challenge
      const freshCred = await credentialFor(refused.headers['www-authenticate'], secondBuyer);
      const retried = await invokeHttp(gw, {
        authorization: freshCred,
        [AUTHORIZATION_HEADER]: secondMandate,
      });
      expect(retried.statusCode).toBe(200);
      expect(facilitator.settle).toHaveBeenCalledTimes(2);
    } finally {
      ap2.close();
      await store.close();
    }
  });
});
