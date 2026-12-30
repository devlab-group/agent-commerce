import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Quiet output, and no pino-pretty worker thread for each of the many Fastify
// instances this file creates
process.env['NODE_ENV'] = 'test';

import type {
  AdapterHealthComponent,
  AuthorizationProvider,
  BackendExecutor,
  CanonicalRequest,
  Clock,
  ExecutionOutcome,
  ExecutionPipeline,
  IdGenerator,
  Logger,
  ReceiptStore,
} from '../../../src/core';
import {
  AUTHORIZATION_HEADER,
  CommerceError,
  DELIVERY_SUMMARY_META_KEY,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
} from '../../../src/core';
import {
  AUTHORIZATION_RECEIPT_DETAIL,
  AUTHORIZATION_RECEIPT_HEADER,
} from '../../../src/core/domain/wire';
import type { PaymentScorer } from '../../../src/core/execution/pipeline/context';
import { MOUNT_BODY_LIMIT_BYTES } from '../../../src/gateway/adapters';
import { createGateway, type GatewayInstance } from '../../../src/gateway/server';
import type { X402PaymentProvider } from '../../../src/payments/x402/provider';
import { PACKAGE_VERSION } from '../../../src/version';
import {
  createFakeHttpAdapter,
  createFakePaymentProvider,
  createFakeProtocolAdapter,
  createFakeStore,
  makeGatewayConfig,
} from './helpers';

function createFakeClock(): Clock {
  let counter = 0;
  return {
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    nowIso: () => '2026-01-01T00:00:00.000Z',
    monotonicMs: () => {
      counter += 1;
      return counter;
    },
  };
}

function createFakeIdGenerator(): IdGenerator {
  let n = 0;
  return { next: (prefix?: string) => `${prefix ?? 'id'}-${++n}` };
}

const NOOP_LOGGER: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => NOOP_LOGGER,
};

const ADMIN_TOKEN = 'test-admin-token';
function adminHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function createFakeBackend(
  impl?: (
    handler: unknown,
    request: { requestId: string; resourceId: string; input: unknown },
  ) => Promise<{
    status: number;
    headers: Record<string, string>;
    body: unknown;
    durationMs: number;
  }>,
): BackendExecutor {
  return {
    call:
      (impl as BackendExecutor['call'] | undefined) ??
      (async () => ({ status: 200, headers: {}, body: { ok: true }, durationMs: 1 })),
  };
}

/**
 * Wraps `execute()` on the gateway's own pipeline instance, the object the
 * invoke route closed over, to assert on the exact `CanonicalRequest` the
 * route built
 */
function spyOnPipelineExecute(gateway: GatewayInstance): CanonicalRequest[] {
  const captured: CanonicalRequest[] = [];
  const original = gateway.pipeline.execute.bind(gateway.pipeline);
  (gateway.pipeline as { execute: ExecutionPipeline['execute'] }).execute = async (request) => {
    captured.push(request);
    return original(request);
  };
  return captured;
}

let gateways: GatewayInstance[] = [];

async function buildGateway(
  options: Partial<Parameters<typeof createGateway>[0]> = {},
): Promise<GatewayInstance> {
  const gateway = await createGateway({
    config: makeGatewayConfig(),
    store: createFakeStore(),
    paymentProviders: [],
    protocolAdapters: [],
    backend: createFakeBackend(),
    logger: NOOP_LOGGER,
    clock: createFakeClock(),
    ids: createFakeIdGenerator(),
    ...options,
  });
  gateways.push(gateway);
  return gateway;
}

// Give the fake x402 provider a challenge envelope for refusal responses
function x402Provider(overrides: Parameters<typeof createFakePaymentProvider>[0] = {}) {
  return createFakePaymentProvider({
    createRequirement: async (ctx) => ({
      id: 'requirement-1',
      requestId: ctx.requestId,
      resourceId: ctx.resource.id,
      provider: 'x402',
      amount: ctx.amount,
      currency: ctx.currency,
      destination: '0xMERCHANT',
      network: 'eip155:31337',
      challenge: {
        provider: 'x402',
        version: '2',
        accepts: [{ scheme: 'exact' }],
        envelope: { x402Version: 2, accepts: [{ scheme: 'exact' }] },
      },
    }),
    ...overrides,
  });
}

function decodeHeader(value: unknown): Record<string, unknown> {
  expect(typeof value).toBe('string');
  return JSON.parse(Buffer.from(value as string, 'base64').toString('utf8'));
}

async function invokePaid(gateway: GatewayInstance) {
  return gateway.server.inject({
    method: 'POST',
    url: '/api/resources/market_report/invoke',
    headers: { [PAYMENT_HEADER]: 'proof' },
    payload: {},
  });
}

afterEach(async () => {
  await Promise.all(gateways.map((g) => g.close().catch(() => {})));
  gateways = [];
});

describe('createGateway HTTP surface', () => {
  it('mints the audit request id even when the client sends a well-formed x-request-id', async () => {
    const gateway = await buildGateway();
    const captured = spyOnPipelineExecute(gateway);
    for (let i = 0; i < 2; i++) {
      await gateway.server.inject({
        method: 'POST',
        url: '/api/resources/weather_basic/invoke',
        headers: { 'x-request-id': 'client-flow-abc.123:v2' },
        payload: { city: 'Berlin' },
      });
    }
    // Two flows sending the same client id still get distinct audit keys
    expect(captured).toHaveLength(2);
    expect(captured[0]?.requestId).not.toBe('client-flow-abc.123:v2');
    expect(captured[0]?.requestId).not.toBe(captured[1]?.requestId);
  });

  it('keeps a caller X-Request-Id only as the clientRequestId log binding, and only in its bounded form', async () => {
    const gateway = await buildGateway();
    const child = vi.spyOn(gateway.server.log, 'child');
    for (const id of ['client-flow-abc.123:v2', 'x'.repeat(5000), 'legit-id/../with-slash']) {
      await gateway.server.inject({
        method: 'GET',
        url: '/health',
        headers: { 'x-request-id': id },
      });
    }
    const bindings = child.mock.calls.map(
      ([binding]) => (binding as Record<string, unknown>)['clientRequestId'],
    );
    expect(bindings).toEqual(['client-flow-abc.123:v2', undefined, undefined]);
  });

  it('GET /health always returns 200', async () => {
    const gateway = await buildGateway();
    const res = await gateway.server.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('GET /ready is 200 when store and adapters are healthy', async () => {
    const gateway = await buildGateway({ protocolAdapters: [createFakeProtocolAdapter()] });
    const res = await gateway.server.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json().ready).toBe(true);
  });

  it('GET /ready is 503 when the store is unhealthy', async () => {
    const store = createFakeStore();
    store.healthStatus = 'fail';
    const gateway = await buildGateway({ store });
    const res = await gateway.server.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().ready).toBe(false);
  });

  it('GET /ready is 503 when a required adapter is unhealthy', async () => {
    const badAdapter = createFakeProtocolAdapter({
      health: async () => ({ status: 'fail', checkedAt: 'x' }),
    });
    const gateway = await buildGateway({ protocolAdapters: [badAdapter] });
    const res = await gateway.server.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
  });

  it('GET /ready is 503 when a payment provider is unhealthy', async () => {
    const badProvider = {
      ...createFakePaymentProvider(),
      health: async () => ({ status: 'fail' as const, checkedAt: 'x' }),
    };
    const gateway = await buildGateway({ paymentProviders: [badProvider] });
    const res = await gateway.server.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().ready).toBe(false);
    expect(res.json().paymentProviders).toEqual([
      { name: 'x402', status: 'fail', detail: 'payment-provider-unreachable' },
    ]);
  });

  it('GET /ready is 200 when the only payment provider reports warn (degraded, still serving)', async () => {
    const warnProvider = {
      ...createFakePaymentProvider(),
      health: async () => ({ status: 'warn' as const, checkedAt: 'x' }),
    };
    const gateway = await buildGateway({ paymentProviders: [warnProvider] });
    const res = await gateway.server.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json().ready).toBe(true);
    expect(res.json().paymentProviders[0].detail).toBe('payment-provider-degraded');
  });

  it('GET /.well-known/agent-commerce exposes merchant, adapters and the x402 destination, and never the private key', async () => {
    const gateway = await buildGateway({
      paymentProviders: [createFakePaymentProvider()],
      protocolAdapters: [createFakeProtocolAdapter()],
    });
    const res = await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.merchant.id).toBe('demo-store');
    expect(body.payments.x402.payTo).toBe('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(body.payments.x402.network).toBe('eip155:31337');
    expect(body.payments.x402.paymentFlow).toBe('authorization');
    expect(body.payments.x402).not.toHaveProperty('resourcePaymentFlows');
    expect(body.adapters).toHaveLength(1);
    expect(body.paymentProviders).toHaveLength(1);
    expect(body.store.name).toBe('fake-store');

    const raw = res.payload;
    expect(raw).not.toContain('TOTALLY_SECRET_KEY');
    expect(raw).not.toContain('signerPrivateKey');
  });

  it("publishes each rail's payment flow and its per-resource overrides", async () => {
    const base = makeGatewayConfig();
    const x402 = base.payments.x402;
    if (x402 === undefined) throw new Error('fixture has no x402');
    const gateway = await buildGateway({
      config: {
        ...base,
        payments: {
          x402: {
            ...x402,
            paymentFlow: 'upfront',
            resourcePaymentFlows: { market_report: 'authorization' },
          },
        },
      },
    });
    const body = (
      await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' })
    ).json();
    expect(body.payments.x402).toMatchObject({
      paymentFlow: 'upfront',
      resourcePaymentFlows: { market_report: 'authorization' },
    });
  });

  // These wire identifiers are in deployed clients, so a rename breaks them.
  // The MCP server name, x402 resource URI and local chain name belong to other areas.
  it('publishes the agent-commerce wire identity at /.well-known/agent-commerce', async () => {
    const gateway = await buildGateway();
    const res = await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' });
    expect(res.statusCode).toBe(200);
    // The spec names the wire contract and changes only with it, never with the package version
    expect(res.json().gateway).toEqual({
      implementationVersion: PACKAGE_VERSION,
      supportedSpec: 'agent-commerce/v1.0.0',
    });
    expect(DELIVERY_SUMMARY_META_KEY).toBe('agent-commerce/delivery');
  });

  it('serves /.well-known adapter health from the memoized readiness probe, detail dropped', async () => {
    let healthCalls = 0;
    const adapter = createFakeProtocolAdapter({
      health: async () => {
        healthCalls += 1;
        return {
          status: 'warn',
          detail: 'internal-host:5432',
          checkedAt: '2026-01-01T00:00:00.000Z',
        };
      },
    });
    const gateway = await buildGateway({ protocolAdapters: [adapter] });

    await gateway.server.inject({ method: 'GET', url: '/ready' });
    const first = await gateway.server.inject({
      method: 'GET',
      url: '/.well-known/agent-commerce',
    });
    await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' });

    // The fake clock moves 1 ms per read, so every call lands inside one TTL window
    expect(healthCalls).toBe(1);
    expect(first.json().adapters[0].health).toEqual({
      status: 'warn',
      checkedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(first.payload).not.toContain('internal-host');
  });

  it('never publishes rpcUrl on /.well-known', async () => {
    const base = makeGatewayConfig();
    const config = makeGatewayConfig({
      payments: {
        x402: {
          ...(base.payments.x402 as NonNullable<typeof base.payments.x402>),
          rpcUrl: 'https://base-mainnet.g.alchemy.com/v2/SUPER-SECRET-ALCHEMY-KEY',
        },
      },
    });
    const gateway = await buildGateway({ config });
    const res = await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' });
    expect(res.statusCode).toBe(200);
    expect(res.payload).not.toContain('SUPER-SECRET-ALCHEMY-KEY');
    expect(res.payload).not.toContain('alchemy.com');
    expect(res.json().payments.x402.rpcUrl).toBeUndefined();
    // What a payer needs is still there
    expect(res.json().payments.x402.network).toBeDefined();
    expect(res.json().payments.x402.asset).toBeDefined();
    expect(res.json().payments.x402.payTo).toBeDefined();
  });

  it('publishes the quote issuer of the x402 provider, and nothing when it signs no quotes', async () => {
    const quote = {
      issuer: '0x5555555555555555555555555555555555555555',
      requestScheme: 'agent-commerce/request/v1',
      extension: 'erc-8409',
    } as const;
    // The key is in config but never published; the issuer comes from the provider
    const base = makeGatewayConfig();
    const x402 = base.payments.x402 as NonNullable<typeof base.payments.x402>;
    const config = makeGatewayConfig({
      payments: { x402: { ...x402, quote: { signerPrivateKey: '0xQUOTE_SECRET_KEY' } } },
    });
    const wellKnown = async (provider: X402PaymentProvider) => {
      const gateway = await buildGateway({ config, paymentProviders: [provider] });
      return (
        await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' })
      ).json();
    };

    const signing = await wellKnown({ ...createFakePaymentProvider(), quote });
    expect(signing.payments.x402.quote).toEqual({ ...quote, status: 'experimental' });
    // Quote metadata from another rail must not appear under x402
    const other = await wellKnown({ ...createFakePaymentProvider({ name: 'mpp' }), quote });
    expect(other.payments.x402).not.toHaveProperty('quote');
    const plain = await wellKnown(createFakePaymentProvider());
    expect(plain.payments.x402).not.toHaveProperty('quote');
    expect(JSON.stringify([signing, other, plain])).not.toContain('QUOTE_SECRET_KEY');
  });

  it('publishes AP2 receipt metadata only when the issuer and required key fields are strings, and alg and use only as strings', async () => {
    const publicKey = {
      kty: 'EC',
      crv: 'P-256',
      x: 'X-COORDINATE',
      y: 'Y-COORDINATE',
      kid: 'KEY-ID',
      alg: 'ES256',
      use: 'sig',
    } as const;
    const ap2 = (receipts?: object): AuthorizationProvider => {
      const unused = async (): Promise<never> => {
        throw new Error('not called');
      };
      const provider: AuthorizationProvider = {
        name: 'ap2',
        descriptor: {
          name: 'ap2',
          kind: 'authorization',
          implementationVersion: 'test',
          supportedSpec: 'ap2/v0.2.0',
          capabilities: [],
          status: 'experimental',
        },
        requirement: { method: 'ap2', version: '0.2.0' },
        verifyAndReserve: unused,
        consume: unused,
        release: unused,
        markUncertain: unused,
        health: async () => ({ status: 'pass', checkedAt: '2026-01-01T00:00:00.000Z' }),
      };
      return receipts === undefined ? provider : Object.assign(provider, { receipts });
    };
    const wellKnown = async (provider: AuthorizationProvider) => {
      const gateway = await buildGateway({ authorizationProviders: [provider] });
      return (
        await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' })
      ).json();
    };

    // Include a private `d` field in the fixture to verify discovery omits it
    const signing = await wellKnown(
      ap2({ issuer: 'https://merchant.example', publicKey: { ...publicKey, d: 'PRIVATE-D' } }),
    );
    expect(signing.authorization).toEqual({
      ap2: {
        receipts: { issuer: 'https://merchant.example', keys: [publicKey], status: 'experimental' },
      },
    });
    expect(JSON.stringify(signing)).not.toContain('PRIVATE-D');
    expect(await wellKnown(ap2())).not.toHaveProperty('authorization');
    // Discovery still lists authorization providers when receipt metadata is invalid
    for (const partial of [
      { issuer: 'https://merchant.example' },
      { issuer: 7, publicKey },
      { issuer: 'https://merchant.example', publicKey: {} },
      { issuer: 'https://merchant.example', publicKey: { ...publicKey, kid: undefined } },
      ...(['kty', 'crv', 'x', 'y', 'kid'] as const).map((member) => ({
        issuer: 'https://merchant.example',
        publicKey: { ...publicKey, [member]: 7 },
      })),
    ]) {
      const document = await wellKnown(ap2(partial));
      expect(document).toHaveProperty('authorizationProviders');
      expect(document).not.toHaveProperty('authorization');
    }
    // Publish the key even when discovery has to omit malformed `alg` and `use` values
    const { alg: _alg, use: _use, ...required } = publicKey;
    const loose = await wellKnown(
      ap2({
        issuer: 'https://merchant.example',
        publicKey: { ...publicKey, alg: { injected: true }, use: 7 },
      }),
    );
    expect(loose.authorization.ap2.receipts.keys).toEqual([required]);
  });

  it("publishes each option's offer terms on /.well-known, never its RPC URL", async () => {
    const base = makeGatewayConfig();
    const x402 = base.payments.x402 as NonNullable<typeof base.payments.x402>;
    const rpcUrl = 'https://rpc.example/v2/OPTION-RPC-KEY';
    const terms = { network: x402.network, payTo: x402.payTo };
    const eip3009 = {
      ...terms,
      asset: x402.asset,
      assetName: 'MockUSDC',
      assetVersion: '2',
      assetDecimals: 6,
    };
    const permit2 = {
      ...terms,
      asset: '0x2222222222222222222222222222222222222222',
      assetDecimals: 18,
      assetTransferMethod: 'permit2' as const,
    };
    const config = makeGatewayConfig({
      payments: {
        x402: { ...x402, options: [eip3009, permit2].map((option) => ({ ...option, rpcUrl })) },
      },
    });
    const gateway = await buildGateway({ config });
    const res = await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' });
    expect(res.json().payments.x402.options).toEqual([eip3009, permit2]);
    expect(res.payload).not.toContain('OPTION-RPC-KEY');
  });

  it("publishes each resource's own offers, and every offer's health without its detail", async () => {
    const base = makeGatewayConfig();
    const x402 = base.payments.x402 as NonNullable<typeof base.payments.x402>;
    const rpcUrl = 'https://rpc.example/v2/OPTION-RPC-KEY';
    const option = (asset: string) => ({
      network: x402.network,
      payTo: x402.payTo,
      asset,
      assetName: 'MockUSDC',
      assetVersion: '2',
      assetDecimals: 6,
    });
    const first = option(x402.asset);
    const second = option('0x2222222222222222222222222222222222222222');
    const own = option('0x3333333333333333333333333333333333333333');
    const config = makeGatewayConfig({
      payments: {
        x402: {
          ...x402,
          options: [first, second].map((o) => ({ ...o, rpcUrl })),
          resourceOptions: { market_report: [{ ...own, rpcUrl }] },
        },
      },
    });
    // The provider names EVM offers in lowercase; the config spells them mixed
    const name = (o: typeof first) =>
      `${o.network} ${o.asset.toLowerCase()} ${o.payTo.toLowerCase()}`;
    const provider = {
      ...createFakePaymentProvider(),
      health: async () => ({
        status: 'fail' as const,
        detail: 'SECRET-DETAIL',
        checkedAt: 'x',
        components: [
          { name: name(first), status: 'pass' as const },
          { name: name(second), status: 'fail' as const },
          { name: name(own), status: 'pass' as const },
        ],
      }),
    };
    const gateway = await buildGateway({ config, paymentProviders: [provider] });
    const res = await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' });
    expect(res.json().payments.x402).toMatchObject({
      options: [
        { ...first, status: 'pass' },
        { ...second, status: 'fail' },
      ],
      resourceOptions: { market_report: [{ ...own, status: 'pass' }] },
    });
    expect(res.payload).not.toContain('OPTION-RPC-KEY');
    expect(res.payload).not.toContain('SECRET-DETAIL');
  });

  // A single offer's probe appears on the rail block; with `options`, each
  // listed offer carries its own result
  it('publishes the probe result of a single-offer x402 block and the MPP block, with the no-answer mark', async () => {
    const base = makeGatewayConfig();
    const x402 = base.payments.x402 as NonNullable<typeof base.payments.x402>;
    const mpp = {
      enabled: true,
      network: 'eip155:84532' as const,
      rpcUrl: 'https://sepolia.example/v2/RPC-KEY',
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      assetName: 'USDC',
      assetVersion: '2',
      recipient: '0x1111111111111111111111111111111111111111',
      realm: 'api.example.com',
      challengeSecret: 'CHALLENGE-SECRET-'.padEnd(32, 'x'),
      facilitator: {
        mode: 'remote' as const,
        url: 'https://facilitator.example',
        auth: { type: 'none' as const },
      },
    };
    const config = makeGatewayConfig({ payments: { x402, mpp } });
    const offerName = (network: string, asset: string, payTo: string) =>
      `${network} ${asset.toLowerCase()} ${payTo.toLowerCase()}`;
    const withHealth = (name: 'x402' | 'mpp', components: AdapterHealthComponent[]) => ({
      ...createFakePaymentProvider({ name }),
      health: async () => ({ status: 'fail' as const, checkedAt: 'x', components }),
    });
    const gateway = await buildGateway({
      config,
      paymentProviders: [
        withHealth('x402', [
          {
            name: offerName(x402.network, x402.asset, x402.payTo),
            status: 'fail',
            undetermined: 'unreachable',
          },
        ]),
        withHealth('mpp', [
          { name: offerName(mpp.network, mpp.asset, mpp.recipient), status: 'fail' },
        ]),
      ],
    });
    const res = await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' });
    const { payments } = res.json();
    expect(payments.x402).toMatchObject({ status: 'fail', undetermined: 'unreachable' });
    expect(payments.x402).not.toHaveProperty('options');
    // A wrong answer is a verdict, and carries no mark
    expect(payments.mpp.status).toBe('fail');
    expect(payments.mpp).not.toHaveProperty('undetermined');
  });

  it('marks each listed x402 offer, and leaves the multi-offer block and an unprobed offer bare', async () => {
    const base = makeGatewayConfig();
    const x402 = base.payments.x402 as NonNullable<typeof base.payments.x402>;
    const second = { ...x402, asset: '0x2222222222222222222222222222222222222222' };
    const config = makeGatewayConfig({ payments: { x402: { ...x402, options: [x402, second] } } });
    const provider = {
      ...createFakePaymentProvider(),
      health: async () => ({
        status: 'fail' as const,
        checkedAt: 'x',
        // No component for the first offer
        components: [
          {
            name: `${second.network} ${second.asset} ${second.payTo.toLowerCase()}`,
            status: 'fail' as const,
            undetermined: 'unreachable' as const,
          },
        ],
      }),
    };
    const gateway = await buildGateway({ config, paymentProviders: [provider] });
    const res = await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' });
    const block = res.json().payments.x402;
    expect(block).not.toHaveProperty('status');
    expect(block).not.toHaveProperty('undetermined');
    expect(block.options[0]).not.toHaveProperty('status');
    expect(block.options[1]).toMatchObject({ status: 'fail', undetermined: 'unreachable' });
  });

  it('GET /api/resources lists resources without leaking backend header secrets', async () => {
    const config = makeGatewayConfig();
    const withSecretHeader = {
      ...config,
      resources: config.resources.map((r) =>
        r.id === 'market_report'
          ? {
              ...r,
              handler: {
                ...r.handler,
                headers: { authorization: 'Bearer super-secret-backend-key' },
              },
            }
          : r,
      ),
    };
    const gateway = await buildGateway({ config: withSecretHeader });
    const res = await gateway.server.inject({ method: 'GET', url: '/api/resources' });
    expect(res.statusCode).toBe(200);
    expect(res.payload).not.toContain('super-secret-backend-key');
    const body = res.json();
    expect(body.resources.map((r: { id: string }) => r.id).sort()).toEqual([
      'market_report',
      'mcp_only',
      'weather_basic',
    ]);
  });

  it('invokes a free resource and returns the backend body', async () => {
    const backend = createFakeBackend(async () => ({
      status: 200,
      headers: {},
      body: { city: 'Berlin', tempC: 18 },
      durationMs: 3,
    }));
    const gateway = await buildGateway({ backend });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      payload: { city: 'Berlin' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ city: 'Berlin', tempC: 18 });
  });

  it('parses a JSON, plain-text or empty invoke body and refuses any other content type before the pipeline', async () => {
    const gateway = await buildGateway();
    const captured = spyOnPipelineExecute(gateway);
    const invoke = (headers: Record<string, string>, payload?: string) =>
      gateway.server.inject({
        method: 'POST',
        url: '/api/resources/weather_basic/invoke',
        headers,
        ...(payload !== undefined ? { payload } : {}),
      });

    expect(
      (await invoke({ 'content-type': 'application/json' }, '{"city":"Berlin"}')).statusCode,
    ).toBe(200);
    // A string fails the object schema, but only after reaching the pipeline
    expect((await invoke({ 'content-type': 'text/plain' }, 'Berlin')).json().code).toBe(
      'INPUT_INVALID',
    );
    expect((await invoke({})).json().code).toBe('INPUT_INVALID');
    expect(captured.map((request) => request.input)).toEqual([{ city: 'Berlin' }, 'Berlin', {}]);

    for (const contentType of [
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=x',
      'application/octet-stream',
    ]) {
      const res = await invoke({ 'content-type': contentType }, 'city=Berlin');
      expect(res.statusCode, contentType).toBe(415);
    }
    expect(captured).toHaveLength(3);
  });

  it('refuses an invoke body over the 256 KiB limit with 413 before the pipeline', async () => {
    const gateway = await buildGateway();
    const captured = spyOnPipelineExecute(gateway);
    const invoke = (city: string) =>
      gateway.server.inject({
        method: 'POST',
        url: '/api/resources/weather_basic/invoke',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ city }),
      });

    const oversized = await invoke('x'.repeat(MOUNT_BODY_LIMIT_BYTES));
    expect(oversized.statusCode).toBe(413);
    expect(captured).toHaveLength(0);

    // Control: a body just under the limit is parsed and executed
    const underLimit = await invoke('x'.repeat(MOUNT_BODY_LIMIT_BYTES - 64));
    expect(underLimit.statusCode).toBe(200);
    expect(captured).toHaveLength(1);
  });

  it('the invoke route still gets normal JSON body parsing with an HttpProtocolAdapter mounted alongside it (content-type-parser encapsulation regression)', async () => {
    // The adapter mount's no-op content-type parsers live in its encapsulated
    // plugin and must not break the main server's JSON body parsing
    const backend = createFakeBackend(async () => ({
      status: 200,
      headers: {},
      body: { city: 'Paris', tempC: 22 },
      durationMs: 1,
    }));
    const adapter = createFakeHttpAdapter({ mountPath: '/mcp' });
    const gateway = await buildGateway({ backend, protocolAdapters: [adapter] });

    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      headers: { 'content-type': 'application/json' },
      payload: { city: 'Paris' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ city: 'Paris', tempC: 22 });

    const mcpRes = await gateway.server.inject({ method: 'GET', url: '/mcp' });
    expect(mcpRes.statusCode).toBe(200);
  });

  it('invoking a paid resource with no proof returns 402 with the PAYMENT-REQUIRED challenge and delivers nothing', async () => {
    const challengeEnvelope = { x402Version: 2, accepts: [{ scheme: 'exact', amount: '10000' }] };
    const provider = createFakePaymentProvider({
      createRequirement: async (ctx) => ({
        id: 'requirement-1',
        requestId: ctx.requestId,
        resourceId: ctx.resource.id,
        provider: 'x402',
        amount: ctx.amount,
        currency: ctx.currency,
        destination: '0xMERCHANT',
        challenge: { provider: 'x402', version: '2', accepts: [], envelope: challengeEnvelope },
      }),
    });
    let backendCalls = 0;
    const backend = createFakeBackend(async () => {
      backendCalls += 1;
      return { status: 200, headers: {}, body: { report: 'paid content' }, durationMs: 1 };
    });
    const gateway = await buildGateway({ backend, paymentProviders: [provider] });

    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      payload: {},
    });
    expect(res.statusCode).toBe(402);
    const body = res.json();
    expect(body.status).toBe('payment-required');
    expect(body.code).toBe('PAYMENT_REQUIRED');
    expect(body.payment.amount).toBe('0.01');
    expect(res.payload).not.toContain('paid content');
    expect(backendCalls).toBe(0);
    // x402 v2 clients read the challenge from this header, not the body
    const header = res.headers[PAYMENT_REQUIRED_HEADER];
    expect(JSON.parse(Buffer.from(String(header), 'base64').toString('utf8'))).toEqual(
      challengeEnvelope,
    );
    // Each challenge has its own expiry, so none may be served from a cache
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers[PAYMENT_RESPONSE_HEADER]).toBeUndefined();

    // A v1 client's `X-PAYMENT` proof is not read; the challenge names why
    const v1 = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      headers: { 'x-payment': 'v1-proof' },
      payload: {},
    });
    expect(v1.statusCode).toBe(402);
    expect(decodeHeader(v1.headers[PAYMENT_REQUIRED_HEADER])).toEqual({
      ...challengeEnvelope,
      error: 'invalid_x402_version',
    });
    expect(backendCalls).toBe(0);

    // Control: the same backend is reachable once a proof is attached
    const paid = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      headers: { [PAYMENT_HEADER]: 'proof-payload' },
      payload: {},
    });
    expect(paid.statusCode).toBe(200);
    expect(backendCalls).toBe(1);
  });

  it('returns 200 and a base-unit PAYMENT-RESPONSE for a valid proof', async () => {
    const provider = createFakePaymentProvider({
      settle: async () => ({
        status: 'settled',
        provider: 'x402',
        amount: '0.01',
        currency: 'USDC',
        network: 'eip155:31337',
        payer: '0xBUYER',
        externalReference: 'tx-1',
        metadata: { amountBaseUnits: '10000' },
      }),
    });
    const gateway = await buildGateway({ paymentProviders: [provider] });
    const res = await invokePaid(gateway);
    expect(res.statusCode).toBe(200);
    expect(decodeHeader(res.headers[PAYMENT_RESPONSE_HEADER])).toMatchObject({
      success: true,
      transaction: 'tx-1',
      network: 'eip155:31337',
      payer: '0xBUYER',
      // The x402 settlement amount uses base units
      amount: '10000',
      status: 'settled',
    });
    // Paid responses need private cache control
    expect(res.headers['cache-control']).toBe('private');
  });

  it("derives the payment method from the resource's paymentMethods instead of hard-coding x402", async () => {
    const gateway = await buildGateway({ paymentProviders: [createFakePaymentProvider()] });
    const captured = spyOnPipelineExecute(gateway);

    await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke', // paymentMethods: ['x402']
      headers: { [PAYMENT_HEADER]: 'proof-payload' },
      payload: {},
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.payment).toEqual({ method: 'x402', payload: 'proof-payload' });
  });

  it('offers only the listed rails that have a provider, on every surface', async () => {
    // The config lists MPP first, but the gateway has a provider for x402 alone
    const base = makeGatewayConfig();
    const gateway = await buildGateway({
      config: {
        ...base,
        resources: base.resources.map((resource) =>
          resource.id === 'market_report'
            ? { ...resource, paymentMethods: ['mpp', 'x402'] as const }
            : resource,
        ),
      },
      paymentProviders: [createFakePaymentProvider({ name: 'x402' })],
    });
    const captured = spyOnPipelineExecute(gateway);

    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      headers: { [PAYMENT_HEADER]: 'proof-payload' },
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(captured[0]?.payment).toEqual({ method: 'x402', payload: 'proof-payload' });
    // MCP and A2A use this registry for resource payment methods
    expect(gateway.resources.get('market_report')?.paymentMethods).toEqual(['x402']);
    // The public listing names only rails a provider backs
    const listed = (await gateway.server.inject({ method: 'GET', url: '/api/resources' })).json();
    const report = listed.resources.find((r: { id: string }) => r.id === 'market_report');
    expect(report.paymentMethods).toEqual(['x402']);
  });

  it('names the listed rails in the error when none of them has a provider', async () => {
    const gateway = await buildGateway();

    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      payload: {},
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      code: 'PAYMENT_PROVIDER_UNAVAILABLE',
      details: { paymentMethods: ['x402'] },
    });
  });

  it('drops a proof when no payment rail is configured', async () => {
    const gateway = await buildGateway();
    const captured = spyOnPipelineExecute(gateway);

    await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke', // paymentMethods: []
      headers: { [PAYMENT_HEADER]: 'stray-proof' },
      payload: { city: 'Berlin' },
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.payment).toBeUndefined();
  });

  it('returns RESOURCE_NOT_FOUND for an unknown resource id', async () => {
    const gateway = await buildGateway();
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/does-not-exist/invoke',
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('RESOURCE_NOT_FOUND');
  });

  it('returns RESOURCE_NOT_FOUND for a resource not exposed via http', async () => {
    const gateway = await buildGateway();
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/mcp_only/invoke',
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('RESOURCE_NOT_FOUND');
  });

  it('returns INPUT_INVALID (400) for input that fails the resource schema', async () => {
    const gateway = await buildGateway();
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('INPUT_INVALID');
  });

  it('maps a backend error to 502', async () => {
    const backend = createFakeBackend(async () => {
      const { CommerceError } = await import('../../../src/core');
      throw new CommerceError('BACKEND_ERROR', 'upstream exploded');
    });
    const gateway = await buildGateway({ backend });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      payload: { city: 'X' },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe('BACKEND_ERROR');
  });

  it('a backend failure after settlement sets X-PAYMENT-RESPONSE and tells the buyer the payment settled', async () => {
    const backend = createFakeBackend(async () => {
      const { CommerceError } = await import('../../../src/core');
      throw new CommerceError('BACKEND_ERROR', 'upstream exploded after payment', {
        details: { status: 500 },
      });
    });
    const store = createFakeStore();
    const gateway = await buildGateway({
      backend,
      store,
      paymentProviders: [createFakePaymentProvider()],
    });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      headers: { [PAYMENT_HEADER]: 'proof' },
      payload: {},
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe('BACKEND_ERROR');

    const header = res.headers[PAYMENT_RESPONSE_HEADER];
    expect(typeof header).toBe('string');
    const decoded = JSON.parse(Buffer.from(header as string, 'base64').toString('utf8'));
    expect(decoded).toMatchObject({ success: true, status: 'settled', transaction: 'tx-1' });

    // The ledger shows the purchase as paid and undelivered
    expect(store.receipts).toHaveLength(1);
    expect(store.receipts[0]).toMatchObject({
      resourceId: 'market_report',
      backendStatus: 500,
      payment: { status: 'settled', externalReference: 'tx-1' },
      metadata: { delivered: false },
    });
    expect(await store.countUndeliveredReceipts()).toBe(1);
  });

  it('does not set X-PAYMENT-RESPONSE on an ordinary backend error with no settlement in scope (control)', async () => {
    const backend = createFakeBackend(async () => {
      const { CommerceError } = await import('../../../src/core');
      throw new CommerceError('BACKEND_ERROR', 'upstream exploded');
    });
    const gateway = await buildGateway({ backend });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      payload: { city: 'X' },
    });
    expect(res.statusCode).toBe(502);
    expect(res.headers[PAYMENT_RESPONSE_HEADER]).toBeUndefined();
  });

  it('maps a backend timeout to 504', async () => {
    const backend = createFakeBackend(async () => {
      const { CommerceError } = await import('../../../src/core');
      throw new CommerceError('BACKEND_TIMEOUT', 'too slow');
    });
    const gateway = await buildGateway({ backend });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      payload: { city: 'X' },
    });
    expect(res.statusCode).toBe(504);
  });

  it('returns 402 with a new PAYMENT-REQUIRED and refusal reason', async () => {
    const provider = x402Provider({
      verify: async () => ({
        status: 'rejected',
        provider: 'x402',
        amount: '0.01',
        currency: 'USDC',
        rejectionReason: 'invalid_exact_evm_payload_signature',
      }),
    });
    const gateway = await buildGateway({ paymentProviders: [provider] });
    const res = await invokePaid(gateway);
    expect(res.statusCode).toBe(402);
    expect(res.json().code).toBe('PAYMENT_INVALID');
    expect(decodeHeader(res.headers[PAYMENT_REQUIRED_HEADER])).toEqual({
      x402Version: 2,
      accepts: [{ scheme: 'exact' }],
      error: 'invalid_exact_evm_payload_signature',
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('returns 402 and a failed PAYMENT-RESPONSE for refused settlement', async () => {
    const provider = x402Provider({
      settle: async () => ({
        status: 'rejected',
        provider: 'x402',
        amount: '0.01',
        currency: 'USDC',
        network: 'eip155:31337',
        payer: '0xBUYER',
        rejectionReason: 'insufficient_funds',
      }),
    });
    const gateway = await buildGateway({ paymentProviders: [provider] });
    const res = await invokePaid(gateway);
    expect(res.statusCode).toBe(402);
    expect(res.json().code).toBe('PAYMENT_SETTLEMENT_FAILED');
    expect(decodeHeader(res.headers[PAYMENT_RESPONSE_HEADER])).toEqual({
      success: false,
      errorReason: 'insufficient_funds',
      transaction: '',
      network: 'eip155:31337',
      payer: '0xBUYER',
    });
    // x402 answers a refused settlement with PAYMENT-RESPONSE alone
    expect(res.headers[PAYMENT_REQUIRED_HEADER]).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('returns 502 and settlement_pending when settlement is unconfirmed', async () => {
    const { CommerceError } = await import('../../../src/core');
    const provider = x402Provider({
      settle: async () => {
        throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'broadcast, not confirmed', {
          details: { transactionHash: '0xabc' },
        });
      },
    });
    const gateway = await buildGateway({ paymentProviders: [provider] });
    const res = await invokePaid(gateway);
    // A 502 avoids inviting another payment while the first may still land
    expect(res.statusCode).toBe(502);
    expect(decodeHeader(res.headers[PAYMENT_RESPONSE_HEADER])).toEqual({
      success: false,
      errorReason: 'settlement_pending',
      transaction: '0xabc',
      network: 'eip155:31337',
    });
    expect(res.headers[PAYMENT_REQUIRED_HEADER]).toBeUndefined();
  });

  it('maps PAYMENT_PROVIDER_UNAVAILABLE (no matching provider) to 503', async () => {
    const gateway = await buildGateway({ paymentProviders: [] });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      payload: {},
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    // An outage is no verdict, so the client may retry the same payment
    expect(res.headers['retry-after']).toBe('5');
  });

  // Responses omit the cause chain; preserve it in HTTP logs
  it('logs a 5xx invoke error with its cause at warn, and a 4xx at debug', async () => {
    const { CommerceError } = await import('../../../src/core');
    const lines: Array<{ level: string; entry: Record<string, unknown> }> = [];
    const logger: Logger = {
      debug: (entry) => lines.push({ level: 'debug', entry }),
      info: (entry) => lines.push({ level: 'info', entry }),
      warn: (entry) => lines.push({ level: 'warn', entry }),
      error: (entry) => lines.push({ level: 'error', entry }),
      child: () => logger,
    };
    const provider = x402Provider({
      verify: async () => {
        throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'no verdict', {
          cause: new Error('Facilitator verify failed (401)'),
        });
      },
    });
    const gateway = await buildGateway({ paymentProviders: [provider], logger });

    expect((await invokePaid(gateway)).statusCode).toBe(503);
    const failed = lines.filter(({ entry }) => entry['resourceId'] === 'market_report');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.level).toBe('warn');
    expect(failed[0]?.entry['err']).toMatchObject({
      code: 'PAYMENT_PROVIDER_UNAVAILABLE',
      cause: ['Error: Facilitator verify failed (401)'],
    });

    const missing = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/no_such_resource/invoke',
      payload: {},
    });
    expect(missing.statusCode).toBe(404);
    const notFound = lines.filter(({ entry }) => entry['resourceId'] === 'no_such_resource');
    expect(notFound.map(({ level }) => level)).toEqual(['debug']);
  });

  // The client sees only INTERNAL_ERROR; the log must retain the underlying error
  it('logs an unexpected invoke error, a 500, at warn with the original error', async () => {
    const lines: Array<{ level: string; entry: Record<string, unknown> }> = [];
    const logger: Logger = {
      debug: (entry) => lines.push({ level: 'debug', entry }),
      info: (entry) => lines.push({ level: 'info', entry }),
      warn: (entry) => lines.push({ level: 'warn', entry }),
      error: (entry) => lines.push({ level: 'error', entry }),
      child: () => logger,
    };
    const gateway = await buildGateway({ paymentProviders: [x402Provider()], logger });
    (gateway.pipeline as { execute: ExecutionPipeline['execute'] }).execute = async () => {
      throw new TypeError('offer is undefined');
    };

    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      payload: {},
    });

    expect(res.statusCode).toBe(500);
    const failed = lines.filter(({ entry }) => entry['resourceId'] === 'market_report');
    expect(failed.map(({ level }) => level)).toEqual(['warn']);
    expect(failed[0]?.entry['err']).toMatchObject({
      code: 'INTERNAL_ERROR',
      cause: ['TypeError: offer is undefined'],
    });
  });

  it('sends no Retry-After on a refused payment', async () => {
    const gateway = await buildGateway({ paymentProviders: [x402Provider()] });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      payload: {},
    });
    expect(res.statusCode).toBe(402);
    expect(res.headers['retry-after']).toBeUndefined();
  });

  it('returns 402 and a spent-nonce challenge for a settled replay', async () => {
    const gateway = await buildGateway({ paymentProviders: [x402Provider()] });
    expect((await invokePaid(gateway)).statusCode).toBe(200);

    const replay = await invokePaid(gateway);
    expect(replay.statusCode).toBe(402);
    expect(replay.json().code).toBe('PAYMENT_REPLAYED');
    expect(decodeHeader(replay.headers[PAYMENT_REQUIRED_HEADER])).toMatchObject({
      x402Version: 2,
      error: 'invalid_exact_evm_nonce_already_used',
    });
  });

  it.each([
    ['eip155:31337', 'invalid_exact_evm_nonce_already_used'],
    ['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', 'duplicate_settlement'],
    ['near:testnet', 'invalid_exact_near_payload_delegate_action_nonce_already_used'],
  ])('names the replay code of the paid network %s', async (network, code) => {
    const provider = x402Provider({
      createRequirement: async (ctx) => ({
        id: 'requirement-1',
        requestId: ctx.requestId,
        resourceId: ctx.resource.id,
        provider: 'x402',
        amount: ctx.amount,
        currency: ctx.currency,
        network,
        challenge: {
          provider: 'x402',
          version: '2',
          accepts: [{ scheme: 'exact', network }],
          envelope: { x402Version: 2, accepts: [{ scheme: 'exact', network }] },
        },
      }),
    });
    const gateway = await buildGateway({ paymentProviders: [provider] });
    expect((await invokePaid(gateway)).statusCode).toBe(200);

    const replay = await invokePaid(gateway);
    expect(replay.statusCode).toBe(402);
    expect(replay.json().details).toMatchObject({ network });
    expect(decodeHeader(replay.headers[PAYMENT_REQUIRED_HEADER])).toMatchObject({ error: code });
  });

  it('keeps the EVM replay code when the challenge names no network', async () => {
    const provider = x402Provider({
      createRequirement: async (ctx) => ({
        id: 'requirement-1',
        requestId: ctx.requestId,
        resourceId: ctx.resource.id,
        provider: 'x402',
        amount: ctx.amount,
        currency: ctx.currency,
        challenge: {
          provider: 'x402',
          version: '2',
          accepts: [{ scheme: 'exact' }],
          envelope: { x402Version: 2, accepts: [{ scheme: 'exact' }] },
        },
      }),
    });
    const gateway = await buildGateway({ paymentProviders: [provider] });
    expect((await invokePaid(gateway)).statusCode).toBe(200);

    const replay = await invokePaid(gateway);
    expect(replay.json().details).not.toHaveProperty('network');
    expect(decodeHeader(replay.headers[PAYMENT_REQUIRED_HEADER])).toMatchObject({
      error: 'invalid_exact_evm_nonce_already_used',
    });
  });

  it('returns 409 when the first payment attempt is unfinished', async () => {
    const store = createFakeStore();
    store.attempts.set('replay-key-1', {
      id: 'attempt-0',
      requestId: 'req-0',
      resourceId: 'market_report',
      provider: 'x402',
      replayKey: 'replay-key-1',
      status: 'reserved',
      amount: '0.01',
      currency: 'USDC',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const gateway = await buildGateway({ store, paymentProviders: [x402Provider()] });

    const replay = await invokePaid(gateway);
    // No new challenge: the first payment may still settle
    expect(replay.statusCode).toBe(409);
    expect(replay.json().code).toBe('PAYMENT_REPLAYED');
    expect(replay.json().details).toMatchObject({ network: 'eip155:31337' });
    expect(replay.headers[PAYMENT_REQUIRED_HEADER]).toBeUndefined();
  });

  it('GET /api/receipts and /api/events are closed (404) with no adminToken configured', async () => {
    const gateway = await buildGateway();
    const receipts = await gateway.server.inject({ method: 'GET', url: '/api/receipts' });
    expect(receipts.statusCode).toBe(404);
    const events = await gateway.server.inject({ method: 'GET', url: '/api/events' });
    expect(events.statusCode).toBe(404);
  });

  it('GET /api/receipts and /api/events require the admin token once configured, and reject a wrong one', async () => {
    const config = makeGatewayConfig({
      server: { ...makeGatewayConfig().server, adminToken: ADMIN_TOKEN },
    });
    const gateway = await buildGateway({ config });
    await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      payload: { city: 'X' },
    });

    const noAuth = await gateway.server.inject({ method: 'GET', url: '/api/receipts' });
    expect(noAuth.statusCode).toBe(401);

    const wrongToken = await gateway.server.inject({
      method: 'GET',
      url: '/api/receipts',
      headers: adminHeaders('not-the-token'),
    });
    expect(wrongToken.statusCode).toBe(401);

    const receipts = await gateway.server.inject({
      method: 'GET',
      url: '/api/receipts?limit=10',
      headers: adminHeaders(ADMIN_TOKEN),
    });
    expect(receipts.statusCode).toBe(200);
    expect(receipts.json().receipts).toHaveLength(1);

    const events = await gateway.server.inject({
      method: 'GET',
      url: '/api/events?limit=10',
      headers: adminHeaders(ADMIN_TOKEN),
    });
    expect(events.statusCode).toBe(200);
    expect(events.json().events.length).toBeGreaterThan(0);
  });

  it('rejects a foreign Origin with 403 on any route, admin or not', async () => {
    const gateway = await buildGateway();
    const res = await gateway.server.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://evil.example' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sets CORS headers only for an allowlisted Origin, and completes an OPTIONS preflight for it', async () => {
    const config = makeGatewayConfig({
      server: { ...makeGatewayConfig().server, allowedOrigins: ['http://dashboard.local'] },
    });
    const gateway = await buildGateway({ config });

    const res = await gateway.server.inject({
      method: 'GET',
      url: '/api/resources',
      headers: { origin: 'http://dashboard.local' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('http://dashboard.local');

    const preflight = await gateway.server.inject({
      method: 'OPTIONS',
      url: '/api/resources',
      headers: { origin: 'http://dashboard.local' },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('http://dashboard.local');
  });

  it('sends no CORS header at all when the request carries no Origin (agent/MCP traffic)', async () => {
    const gateway = await buildGateway();
    const res = await gateway.server.inject({ method: 'GET', url: '/health' });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.statusCode).toBe(200);
  });

  it('rejects a Host header that does not match publicBaseUrl or a loopback alias', async () => {
    const gateway = await buildGateway();
    const res = await gateway.server.inject({
      method: 'GET',
      url: '/api/resources',
      headers: { host: 'attacker-controlled.example' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('accepts 127.0.0.1 as Host even when publicBaseUrl says localhost (loopback alias)', async () => {
    const gateway = await buildGateway();
    const res = await gateway.server.inject({
      method: 'GET',
      url: '/api/resources',
      headers: { host: '127.0.0.1:8080' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('serves /health to any Host, for platform health checks', async () => {
    const gateway = await buildGateway();
    const get = (url: string, headers: Record<string, string>) =>
      gateway.server.inject({ method: 'GET', url, headers });
    const foreignHost = { host: '10.0.3.7:8080' };

    const health = await get('/health', foreignHost);
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: 'ok' });
    // Encoded paths receive the matched route's exemption
    expect((await get('/%68ealth', foreignHost)).statusCode).toBe(200);
    const head = await gateway.server.inject({
      method: 'HEAD',
      url: '/health',
      headers: foreignHost,
    });
    expect(head.statusCode).toBe(200);

    // Other routes and unmatched paths still require an allowed Host
    expect((await get('/ready', foreignHost)).statusCode).toBe(403);
    expect((await get('/health/x', foreignHost)).statusCode).toBe(403);
    // The Origin allowlist still applies to /health
    const withOrigin = await get('/health', { ...foreignHost, origin: 'https://attacker.example' });
    expect(withOrigin.statusCode).toBe(403);
    expect(withOrigin.json().message).toBe('Origin not allowed');
  });

  it('checks the Host on an adapter route at /health', async () => {
    const adapter = createFakeHttpAdapter({
      mountPath: '/fake',
      additionalHttpRoutes: [
        {
          method: 'POST',
          path: '/health',
          handleHttp: async (_req, res) => {
            res.writeHead(200);
            res.end('adapter');
          },
        },
      ],
    });
    const gateway = await buildGateway({ protocolAdapters: [adapter] });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/health',
      headers: { host: '10.0.3.7:8080' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe('Host not allowed');
  });

  it('checks the Host on a raw dot-segment path under /health', async () => {
    // Use a socket because inject() normalizes '..' before routing
    const gateway = await buildGateway();
    await gateway.server.listen({ host: '127.0.0.1', port: 0 });
    const { port } = gateway.server.server.address() as AddressInfo;
    const statusLine = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.end('GET /health/../api/receipts HTTP/1.1\r\nHost: 10.0.3.7:8080\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString();
      });
      socket.on('end', () => resolve(data.split('\r\n')[0] ?? ''));
      socket.on('error', reject);
    });
    expect(statusLine).toBe('HTTP/1.1 403 Forbidden');
  });

  it('GET /ready is 503 when store.health() itself throws, without leaking the raw error message', async () => {
    const store = createFakeStore();
    store.health = async () => {
      throw new Error("EACCES: permission denied, access '/workspace/data/receipts.sqlite'");
    };
    const gateway = await buildGateway({ store });
    const res = await gateway.server.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().store.status).toBe('fail');
    expect(res.json().store.detail).toBe('store-unreachable');
    expect(res.payload).not.toContain('/workspace/data/receipts.sqlite');
    expect(res.payload).not.toContain('EACCES');
  });

  it('GET /ready reports a fixed vocabulary detail when store.health() returns fail with a raw message', async () => {
    const store = createFakeStore();
    store.health = async () => ({
      status: 'fail',
      detail: 'internal filesystem path /var/secret/db.sqlite is not writable',
      checkedAt: '2026-01-01T00:00:00.000Z',
    });
    const gateway = await buildGateway({ store });
    const res = await gateway.server.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().store.detail).toBe('store-unwritable');
    expect(res.payload).not.toContain('/var/secret/db.sqlite');
  });

  it('accepts a numeric limit and ignores a non-numeric one, leaving the store default', async () => {
    const config = makeGatewayConfig({
      server: { ...makeGatewayConfig().server, adminToken: ADMIN_TOKEN },
    });
    const gateway = await buildGateway({ config });
    await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      payload: { city: 'X' },
    });
    await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      payload: { city: 'Y' },
    });

    const limited = await gateway.server.inject({
      method: 'GET',
      url: '/api/receipts?limit=1',
      headers: adminHeaders(ADMIN_TOKEN),
    });
    expect(limited.json().receipts).toHaveLength(1);

    const garbage = await gateway.server.inject({
      method: 'GET',
      url: '/api/receipts?limit=not-a-number',
      headers: adminHeaders(ADMIN_TOKEN),
    });
    expect(garbage.json().receipts).toHaveLength(2);

    const none = await gateway.server.inject({
      method: 'GET',
      url: '/api/receipts',
      headers: adminHeaders(ADMIN_TOKEN),
    });
    expect(none.json().receipts).toHaveLength(2);
  });

  it('rejects a non-positive limit with INPUT_INVALID rather than returning the entire table', async () => {
    const config = makeGatewayConfig({
      server: { ...makeGatewayConfig().server, adminToken: ADMIN_TOKEN },
    });
    const gateway = await buildGateway({ config });

    for (const bad of ['-1', '0']) {
      const res = await gateway.server.inject({
        method: 'GET',
        url: `/api/receipts?limit=${bad}`,
        headers: adminHeaders(ADMIN_TOKEN),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('INPUT_INVALID');
    }

    const eventsRes = await gateway.server.inject({
      method: 'GET',
      url: '/api/events?limit=-5',
      headers: adminHeaders(ADMIN_TOKEN),
    });
    expect(eventsRes.statusCode).toBe(400);
  });

  it('passes ?undelivered=true to the store and rejects invalid flags', async () => {
    const config = makeGatewayConfig({
      server: { ...makeGatewayConfig().server, adminToken: ADMIN_TOKEN },
    });
    const store = createFakeStore();
    const listReceipts = vi.spyOn(store, 'listReceipts');
    const gateway = await buildGateway({ config, store });
    const get = (url: string) =>
      gateway.server.inject({ method: 'GET', url, headers: adminHeaders(ADMIN_TOKEN) });

    expect((await get('/api/receipts?undelivered=true&limit=5')).statusCode).toBe(200);
    expect(listReceipts).toHaveBeenLastCalledWith({ limit: 5, undelivered: true });
    await get('/api/receipts?undelivered=false');
    expect(listReceipts).toHaveBeenLastCalledWith({});
    await get('/api/receipts?undelivered=true&undelivered=false');
    expect(listReceipts).toHaveBeenLastCalledWith({ undelivered: true });

    listReceipts.mockClear();
    for (const bad of ['yes', '1', '']) {
      const res = await get(`/api/receipts?undelivered=${bad}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('INPUT_INVALID');
    }
    expect(listReceipts).not.toHaveBeenCalled();
  });

  // This route exposes uncertain settlements that receipt queries cannot find
  it('lists an uncertain settlement at /api/payment-attempts?uncertain=true, with its transaction hash', async () => {
    const { CommerceError } = await import('../../../src/core');
    const { createSqliteReceiptStore } = await import('../../../src/storage/receipts');
    const config = makeGatewayConfig({
      server: { ...makeGatewayConfig().server, adminToken: ADMIN_TOKEN },
    });
    const store = createSqliteReceiptStore({
      path: ':memory:',
      clock: createFakeClock(),
      ids: createFakeIdGenerator(),
    });
    await store.init();
    let payments = 0;
    const provider = x402Provider({
      verify: async () => ({
        status: 'verified',
        provider: 'x402',
        amount: '0.01',
        currency: 'USDC',
        replayKey: `replay-${++payments}`,
      }),
      settle: async (ctx) => {
        if (ctx.verification.replayKey === 'replay-1') {
          throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'broadcast, not confirmed', {
            details: { transactionHash: '0xabc' },
          });
        }
        return { status: 'settled', provider: 'x402', amount: '0.01', currency: 'USDC' };
      },
    });
    const gateway = await buildGateway({ config, store, paymentProviders: [provider] });
    expect((await invokePaid(gateway)).statusCode).toBe(502);
    expect((await invokePaid(gateway)).statusCode).toBe(200);
    const get = (url: string) =>
      gateway.server.inject({ method: 'GET', url, headers: adminHeaders(ADMIN_TOKEN) });

    const all = await get('/api/payment-attempts');
    expect(all.statusCode).toBe(200);
    expect(
      all
        .json()
        .paymentAttempts.map((a: { replayKey: string; status: string }) => [a.replayKey, a.status]),
    ).toEqual([
      ['replay-2', 'settled'],
      ['replay-1', 'settlement-uncertain'],
    ]);

    const uncertain = await get('/api/payment-attempts?uncertain=true');
    expect(uncertain.statusCode).toBe(200);
    expect(uncertain.json().paymentAttempts).toEqual([
      expect.objectContaining({
        replayKey: 'replay-1',
        resourceId: 'market_report',
        status: 'settlement-uncertain',
        externalReference: '0xabc',
        amount: '0.01',
        currency: 'USDC',
      }),
    ]);
  });

  it('gates /api/payment-attempts like the other operator routes', async () => {
    const closed = await buildGateway();
    expect(
      (await closed.server.inject({ method: 'GET', url: '/api/payment-attempts' })).statusCode,
    ).toBe(404);

    const config = makeGatewayConfig({
      server: { ...makeGatewayConfig().server, adminToken: ADMIN_TOKEN },
    });
    const store = createFakeStore();
    const listPaymentAttempts = vi.spyOn(store, 'listPaymentAttempts');
    const gateway = await buildGateway({ config, store });
    const get = (url: string, token?: string) =>
      gateway.server.inject({
        method: 'GET',
        url,
        ...(token !== undefined ? { headers: adminHeaders(token) } : {}),
      });

    expect((await get('/api/payment-attempts?uncertain=true')).statusCode).toBe(401);
    expect((await get('/api/payment-attempts?uncertain=true', 'not-the-token')).statusCode).toBe(
      401,
    );
    expect(listPaymentAttempts).not.toHaveBeenCalled();

    for (const bad of ['yes', '1', '']) {
      const res = await get(`/api/payment-attempts?uncertain=${bad}`, ADMIN_TOKEN);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('INPUT_INVALID');
    }
    expect(listPaymentAttempts).not.toHaveBeenCalled();
  });

  it('.well-known shows a remote facilitator URL (never signerPrivateKey) and handles no x402 config', async () => {
    const configWithRemote = makeGatewayConfig({
      payments: {
        x402: {
          enabled: true,
          network: 'eip155:84532',
          rpcUrl: 'http://127.0.0.1:8545',
          asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
          assetName: 'USDC',
          assetVersion: '2',
          assetDecimals: 6,
          payTo: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
          maxTimeoutSeconds: 120,
          facilitator: {
            mode: 'remote',
            url: 'https://facilitator.example.com',
            auth: { type: 'none' },
          },
        },
      },
    });
    const gateway = await buildGateway({ config: configWithRemote });
    const res = await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' });
    // The facilitator URL is never published: like rpcUrl, it can carry a
    // tenant path or an API key
    expect(res.json().payments.x402.facilitator).toEqual({ mode: 'remote' });
    expect(JSON.stringify(res.json())).not.toContain('facilitator.example.com');
    expect(res.json().payments.x402.mode).toBe('testnet');

    const noPaymentsGateway = await buildGateway({ config: makeGatewayConfig({ payments: {} }) });
    const res2 = await noPaymentsGateway.server.inject({
      method: 'GET',
      url: '/.well-known/agent-commerce',
    });
    expect(res2.json().payments.x402).toBeUndefined();
  });

  it('createGateway works end to end with no injected logger/clock/ids/backend (real defaults)', async () => {
    const { createGateway } = await import('../../../src/gateway/server');
    const gateway = await createGateway({
      config: makeGatewayConfig({ resources: [] }),
      store: createFakeStore(),
      paymentProviders: [],
      protocolAdapters: [],
    });
    gateways.push(gateway);
    const res = await gateway.server.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });

  it('one failing adapter does not prevent the server from starting or other routes from working', async () => {
    const badAdapter = createFakeProtocolAdapter({
      name: 'http',
      start: async () => {
        throw new Error('boom: cannot bind');
      },
    });
    const goodAdapter = createFakeHttpAdapter({ mountPath: '/mcp' });
    const gateway = await buildGateway({ protocolAdapters: [badAdapter, goodAdapter] });

    // The server started: health responds
    const health = await gateway.server.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);

    // Readiness reflects the failed adapter
    const ready = await gateway.server.inject({ method: 'GET', url: '/ready' });
    expect(ready.statusCode).toBe(503);
    expect(ready.json().adapters).toContainEqual({
      name: 'http',
      status: 'fail',
      detail: 'adapter-unreachable',
    });
    // The start error can name a port, host or path, so it stays in the log
    expect(ready.payload).not.toContain('cannot bind');

    // The good adapter is still mounted and reachable
    const mounted = await gateway.server.inject({ method: 'GET', url: '/mcp' });
    expect(mounted.statusCode).toBe(200);
    expect(mounted.payload).toBe('fake-adapter-response');
  });

  it('rejects a foreign Origin at /mcp before it reaches the adapter', async () => {
    const adapter = createFakeHttpAdapter({ mountPath: '/mcp' });
    const gateway = await buildGateway({ protocolAdapters: [adapter] });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/mcp',
      headers: { origin: 'https://evil.example' },
      payload: '{"jsonrpc":"2.0"}',
    });
    expect(res.statusCode).toBe(403);
    expect(res.payload).not.toBe('fake-adapter-response');
  });

  it('mounts an HttpProtocolAdapter at its mountPath and passes the raw request through', async () => {
    const adapter = createFakeHttpAdapter({ mountPath: '/mcp' });
    const gateway = await buildGateway({ protocolAdapters: [adapter] });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/mcp',
      payload: '{"jsonrpc":"2.0"}',
    });
    expect(res.statusCode).toBe(200);
    expect(res.payload).toBe('fake-adapter-response');
  });

  it('listen() starts a real server and close() stops adapters and the server', async () => {
    const stopped: string[] = [];
    const adapter = createFakeProtocolAdapter({
      stop: async () => {
        stopped.push('adapter');
      },
    });
    const gateway = await buildGateway({ protocolAdapters: [adapter] });
    const { url } = await gateway.listen();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const res = await fetch(`${url}/health`);
    expect(res.status).toBe(200);

    await gateway.close();
    expect(stopped).toEqual(['adapter']);
    gateways = gateways.filter((g) => g !== gateway);
  });

  it('does not accept the admin token as a query parameter on any operator route', async () => {
    const config = makeGatewayConfig({
      server: { ...makeGatewayConfig().server, adminToken: ADMIN_TOKEN },
    });
    const gateway = await buildGateway({ config });
    const { url } = await gateway.listen();

    // With a token configured, a query token is rejected (401) on every operator
    // route
    for (const path of ['/api/receipts', '/api/events']) {
      const res = await fetch(`${url}${path}?adminToken=${ADMIN_TOKEN}`);
      expect(res.status, `${path}?adminToken=... should 401`).toBe(401);
    }

    // The header still authenticates
    const authed = await fetch(`${url}/api/events`, { headers: adminHeaders(ADMIN_TOKEN) });
    expect(authed.status).toBe(200);

    await gateway.close();
    gateways = gateways.filter((g) => g !== gateway);
  });

  it('no adminToken configured -> a query token still 404s, same as no token at all', async () => {
    const gateway = await buildGateway({ config: makeGatewayConfig() });
    const { url } = await gateway.listen();

    const res = await fetch(`${url}/api/events?adminToken=${ADMIN_TOKEN}`);
    expect(res.status).toBe(404);

    await gateway.close();
    gateways = gateways.filter((g) => g !== gateway);
  });
});

describe('createGateway startup with payment retry keys', () => {
  // Support claims without the optional lookup used for redelivery
  function storeWithoutRedelivery(
    recover: NonNullable<ReceiptStore['recoverIdempotencyKeys']>,
  ): ReceiptStore {
    return {
      ...createFakeStore(),
      claimIdempotencyKey: async () => ({ kind: 'reserved' }),
      updateIdempotencyKey: async () => {},
      recoverIdempotencyKeys: recover,
    };
  }

  function withRedelivery(): ReturnType<typeof makeGatewayConfig> {
    const config = makeGatewayConfig();
    return {
      ...config,
      resources: config.resources.map((resource) =>
        resource.id === 'market_report'
          ? { ...resource, idempotency: { redelivery: { retentionHours: 24, required: false } } }
          : resource,
      ),
    };
  }

  it('starts a 2.6-era store without the opt-in and never asks it to recover', async () => {
    const recover = vi.fn(async () => 0);

    await buildGateway({ store: storeWithoutRedelivery(recover) });

    // Avoid recovery through stores that may ignore the payment prefix
    expect(recover).not.toHaveBeenCalled();
  });

  it('refuses a 2.6-era store for a resource with redelivery, before recovering', async () => {
    const recover = vi.fn(async () => 0);

    await expect(
      buildGateway({ config: withRedelivery(), store: storeWithoutRedelivery(recover) }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message:
        'Resource "market_report" sets idempotency, which requires a store with idempotency claims and getIdempotencyKey',
    });
    expect(recover).not.toHaveBeenCalled();
  });

  it('stops startup when payment key recovery fails', async () => {
    const store: ReceiptStore = {
      ...storeWithoutRedelivery(async () => {
        throw new Error('disk I/O error');
      }),
      getIdempotencyKey: async () => undefined,
    };

    await expect(buildGateway({ store })).rejects.toMatchObject({
      code: 'STORAGE_ERROR',
      message: 'Payment retry keys could not be recovered',
    });
  });
});

describe('createGateway startup with unique purchases', () => {
  it('refuses a store that would ignore them', async () => {
    const config = makeGatewayConfig();
    const resources = config.resources.map((resource) =>
      resource.id === 'market_report'
        ? { ...resource, idempotency: { uniquePurchase: { fields: ['invoiceId'] } } }
        : resource,
    );

    await expect(
      buildGateway({ config: { ...config, resources }, store: createFakeStore() }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message:
        'Resource "market_report" sets idempotency.uniquePurchase on a store without the "unique-purchases" capability',
    });
  });
});

describe('the content type of a delivered HTTP response', () => {
  // The fixture's market_report is paid with x402
  async function paidResponse(backendType: string | undefined, body: unknown, mimeType?: string) {
    const base = makeGatewayConfig();
    const x402 = base.payments.x402;
    if (x402 === undefined) throw new Error('fixture missing');
    const gateway = await buildGateway({
      config: makeGatewayConfig({
        payments: {
          ...base.payments,
          x402: {
            ...x402,
            ...(mimeType !== undefined ? { resourceMimeTypes: { market_report: mimeType } } : {}),
          },
        },
      }),
      paymentProviders: [createFakePaymentProvider()],
      backend: createFakeBackend(async () => ({
        status: 200,
        headers: backendType !== undefined ? { 'content-type': backendType } : {},
        body,
        durationMs: 1,
      })),
    });
    return invokePaid(gateway);
  }

  // Each body is one backend-http can produce: it decodes every body as UTF-8
  // and parses it as JSON only under a type that mentions json
  it.each([
    ["text under the backend's type", 'text/html', '<p>report</p>', 'text/html; charset=utf-8'],
    [
      'text as UTF-8 whatever charset the backend named',
      'text/csv; header=present; charset=latin1',
      'a,b',
      'text/csv; header=present; charset=utf-8',
    ],
    [
      'a quoted parameter unchanged',
      'text/plain; format="a;b"; charset=latin1',
      'x',
      'text/plain; format="a;b"; charset=utf-8',
    ],
    [
      "JSON under the backend's JSON type",
      'application/vnd.api+json',
      { data: [] },
      'application/vnd.api+json; charset=utf-8',
    ],
    [
      'parsed JSON as application/json under a type that only mentions JSON',
      'application/x-ndjson',
      { data: [] },
      'application/json; charset=utf-8',
    ],
    ['unparseable JSON as text/plain', 'application/json', 'not json', 'text/plain; charset=utf-8'],
    [
      'XML under its own type',
      'application/atom+xml',
      '<feed/>',
      'application/atom+xml; charset=utf-8',
    ],
    [
      'JavaScript under its own type',
      'application/javascript',
      'x()',
      'application/javascript; charset=utf-8',
    ],
    ['a malformed type as text/plain', 'text/', 'x', 'text/plain; charset=utf-8'],
    [
      'a binary type, whose body was decoded as text, as text/plain',
      'image/png',
      '\uFFFDPNG',
      'text/plain; charset=utf-8',
    ],
    ['text as text/plain without a backend type', undefined, 'report', 'text/plain; charset=utf-8'],
  ])('sends %s', async (_label, backendType, body, contentType) => {
    const res = await paidResponse(backendType, body);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe(contentType);
    expect(res.body).toBe(typeof body === 'string' ? body : JSON.stringify(body));
    // Every text delivery is sandboxed, so a page cannot act as the gateway origin
    const text = typeof body === 'string';
    expect(res.headers['content-security-policy']).toBe(text ? 'sandbox' : undefined);
    expect(res.headers['x-content-type-options']).toBe(text ? 'nosniff' : undefined);
  });

  it('relays the type for a free resource too', async () => {
    const gateway = await buildGateway({
      backend: createFakeBackend(async () => ({
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<p>weather</p>',
        durationMs: 1,
      })),
    });
    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      payload: { city: 'Berlin' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['content-security-policy']).toBe('sandbox');
  });

  it("follows the backend, not the resource's declared mimeType", async () => {
    const res = await paidResponse('text/csv', 'a,b', 'text/html');

    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
  });
});

describe('a scorer carried by a payment provider', () => {
  function scoringProvider(overrides: Partial<PaymentScorer> = {}) {
    const observed: string[] = [];
    const scorer: PaymentScorer = {
      name: 'test-scorer',
      score: async () => ({ outcome: 'scored', score: 10 }),
      observe: (event) => {
        observed.push(event.type);
      },
      close: async () => {},
      ...overrides,
    };
    return { provider: { ...x402Provider(), scorer }, observed };
  }

  it('scores a paid call and sees every stored event, in order', async () => {
    const store = createFakeStore();
    const { provider, observed } = scoringProvider();
    const gateway = await buildGateway({ store, paymentProviders: [provider] });

    expect((await invokePaid(gateway)).statusCode).toBe(200);

    expect(observed).toEqual(expect.arrayContaining(['payment.verified', 'payment.settled']));
    expect(observed).toEqual(store.events.map((event) => event.type));
    expect(store.events.find((event) => event.type === 'payment.verified')?.data).toEqual({
      score: {
        outcome: 'scored',
        score: 10,
        scorer: 'test-scorer',
        durationMs: expect.any(Number),
      },
    });
  });

  it('delivers and stores every event when observe throws, and logs the failure', async () => {
    const store = createFakeStore();
    const errors: Record<string, unknown>[] = [];
    const logger: Logger = { ...NOOP_LOGGER, error: (entry) => errors.push(entry) };
    const { provider } = scoringProvider({
      observe: () => {
        throw new Error('observer bug');
      },
    });
    const gateway = await buildGateway({ store, paymentProviders: [provider], logger });

    expect((await invokePaid(gateway)).statusCode).toBe(200);

    expect(store.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['payment.verified', 'payment.settled']),
    );
    expect(errors.length).toBe(store.events.length);
    expect(errors[0]).toMatchObject({ scorer: 'test-scorer' });
  });

  it('waits for the scorer to close before close() resolves', async () => {
    let finish = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let closing = false;
    // Reuse the same promise when test cleanup closes the gateway again
    const { provider } = scoringProvider({
      close: () => {
        closing = true;
        return finished;
      },
    });
    const gateway = await buildGateway({ paymentProviders: [provider] });
    let closed = false;

    const done = gateway.close().then(() => {
      closed = true;
    });
    await vi.waitFor(() => expect(closing).toBe(true));
    expect(closed).toBe(false);
    finish();
    await done;

    expect(closed).toBe(true);
  });

  it('closes and logs when the scorer fails to close', async () => {
    const errors: Record<string, unknown>[] = [];
    const logger: Logger = { ...NOOP_LOGGER, error: (entry) => errors.push(entry) };
    const { provider } = scoringProvider({ close: async () => Promise.reject(new Error('stuck')) });
    const gateway = await buildGateway({ paymentProviders: [provider], logger });

    await expect(gateway.close()).resolves.toBeUndefined();

    expect(errors).toEqual([expect.objectContaining({ scorer: 'test-scorer' })]);
  });
});

describe('payment provider lifecycles at startup', () => {
  const LIFECYCLE = {
    verification: 'separate',
    settlement: 'synchronous',
    committed: 'on-charge',
    final: 'on-settled',
    uncertainOutcomes: ['unconfirmed'],
    retryAfterRejection: false,
  } as const;
  const charge = async () => ({ status: 'unconfirmed' }) as const;

  function capturingWarnings() {
    const warnings: { entry: Record<string, unknown>; message: string | undefined }[] = [];
    const logger: Logger = {
      ...NOOP_LOGGER,
      warn: (entry, message) => warnings.push({ entry, message }),
    };
    return { warnings, logger };
  }

  it('warns once for each provider that declares no lifecycle, naming 3.0.0', async () => {
    const { warnings, logger } = capturingWarnings();
    await buildGateway({
      paymentProviders: [
        createFakePaymentProvider({ name: 'x402' }),
        createFakePaymentProvider({ name: 'mpp' }),
      ],
      logger,
    });

    expect(warnings).toEqual([
      { entry: { provider: 'x402' }, message: expect.stringMatching(/3\.0\.0 requires lifecycle/) },
      { entry: { provider: 'mpp' }, message: expect.stringMatching(/3\.0\.0 requires lifecycle/) },
    ]);
  });

  it('does not warn for a provider that declares a lifecycle', async () => {
    const { warnings, logger } = capturingWarnings();
    await buildGateway({
      paymentProviders: [{ ...createFakePaymentProvider(), lifecycle: LIFECYCLE, charge }],
      logger,
    });

    expect(warnings).toEqual([]);
  });

  it('refuses a provider that declares a lifecycle without charge', async () => {
    await expect(
      buildGateway({
        paymentProviders: [{ ...createFakePaymentProvider(), lifecycle: LIFECYCLE }],
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('refuses a scorer carried by a provider that verifies and charges in one step', async () => {
    const scorer: PaymentScorer = {
      name: 'test-scorer',
      score: async () => undefined,
      observe: () => {},
      close: async () => {},
    };
    const atomic = {
      ...createFakePaymentProvider(),
      lifecycle: { ...LIFECYCLE, verification: 'atomic' as const },
      charge,
      scorer,
    };

    await expect(buildGateway({ paymentProviders: [atomic] })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });
});

describe('the authorization receipt on an HTTP response', () => {
  const RECEIPT = 'eyJhbGciOiJFUzI1NiJ9.eyJzdGF0dXMiOiJzdWNjZXNzIn0.c2ln';

  function delivered(redelivered?: true): ExecutionOutcome {
    return {
      kind: 'delivered',
      requestId: 'req-1',
      resourceId: 'market_report',
      backendStatus: 200,
      body: { ok: true },
      durationMs: 1,
      ...(redelivered !== undefined ? { redelivered } : {}),
      receipt: {
        id: 'rcpt-1',
        requestId: 'req-1',
        resourceId: 'market_report',
        deliveredAt: '2026-01-01T00:00:00.000Z',
        backendStatus: 200,
        authorization: {
          method: 'ap2',
          reference: 'sha256:R',
          metadata: { signedReceipt: RECEIPT },
        },
      },
    };
  }

  async function invokeWith(result: ExecutionOutcome | CommerceError) {
    const gateway = await buildGateway({ paymentProviders: [x402Provider()] });
    (gateway.pipeline as { execute: ExecutionPipeline['execute'] }).execute = async () => {
      if (result instanceof CommerceError) throw result;
      return result;
    };
    return gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      payload: {},
    });
  }

  it('sends the receipt in its header on a delivered response', async () => {
    const res = await invokeWith(delivered());

    expect(res.statusCode).toBe(200);
    expect(res.headers[AUTHORIZATION_RECEIPT_HEADER]).toBe(RECEIPT);
  });

  it('sends the stored receipt again on a redelivered response', async () => {
    const res = await invokeWith(delivered(true));

    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(res.headers[AUTHORIZATION_RECEIPT_HEADER]).toBe(RECEIPT);
  });

  it('sends a refusal receipt in the header and keeps it out of the error body', async () => {
    const refusal = new CommerceError('AUTHORIZATION_INVALID', 'Mandate refused', {
      details: { method: 'ap2', reason: 'expired', [AUTHORIZATION_RECEIPT_DETAIL]: RECEIPT },
    });

    const res = await invokeWith(refusal);

    expect(res.statusCode).toBe(403);
    expect(res.headers[AUTHORIZATION_RECEIPT_HEADER]).toBe(RECEIPT);
    expect(res.json().details).toEqual({ method: 'ap2', reason: 'expired' });
    expect(res.body).not.toContain(RECEIPT);
  });

  // Reject a malformed header before the request reaches the pipeline
  it('refuses a malformed authorization header without a receipt or an execution', async () => {
    const gateway = await buildGateway({ paymentProviders: [x402Provider()] });
    const executed = spyOnPipelineExecute(gateway);

    const res = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      headers: { [AUTHORIZATION_HEADER]: 'not-base64url-json' },
      payload: {},
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('AUTHORIZATION_INVALID');
    expect(res.headers[AUTHORIZATION_RECEIPT_HEADER]).toBeUndefined();
    expect(executed).toEqual([]);
  });

  it('sends no receipt header on a 402 error, whatever its details carry', async () => {
    const refused = new CommerceError('PAYMENT_INVALID', 'Payment refused', {
      httpStatus: 402,
      details: { [AUTHORIZATION_RECEIPT_DETAIL]: RECEIPT },
    });

    const res = await invokeWith(refused);

    expect(res.statusCode).toBe(402);
    expect(res.headers[AUTHORIZATION_RECEIPT_HEADER]).toBeUndefined();
    expect(res.body).not.toContain(RECEIPT);
  });

  it('sends no receipt header on a 402 challenge or a delivery without one', async () => {
    const gateway = await buildGateway({ paymentProviders: [x402Provider()] });
    const challenge = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/market_report/invoke',
      payload: {},
    });
    const free = await gateway.server.inject({
      method: 'POST',
      url: '/api/resources/weather_basic/invoke',
      payload: { city: 'Paris' },
    });

    expect(challenge.statusCode).toBe(402);
    expect(challenge.headers[AUTHORIZATION_RECEIPT_HEADER]).toBeUndefined();
    expect(free.statusCode).toBe(200);
    expect(free.headers[AUTHORIZATION_RECEIPT_HEADER]).toBeUndefined();
  });
});
