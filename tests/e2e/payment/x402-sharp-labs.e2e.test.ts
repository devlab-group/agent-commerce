/**
 * Settle EIP-3009 payments in MockUSDC on Anvil using Base Sepolia's chain ID
 * (84532). The gateway uses a loopback facilitator and a stub Sharp Labs
 * API. Check that settlement proceeds after an advisory decline or after
 * the score request reaches its configured timeout.
 */
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config';
import {
  type BackendExecutor,
  NOOP_LOGGER,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
} from '../../../src/core';
import { createGateway, type GatewayInstance } from '../../../src/gateway';
import { createConfiguredPaymentProviders } from '../../../src/gateway/payment-providers';
import { createPaymentProof } from '../../../src/payments/x402/client';
import { type AnvilHandle, deployLocalChain, startAnvil } from '../../../src/payments/x402/testing';
import { createSqliteReceiptStore, type SqliteReceiptStore } from '../../../src/storage/receipts';
import {
  type LoopbackFacilitator,
  startLoopbackFacilitator,
} from '../../fixtures/x402/loopback-facilitator';
import { expectRealSettlement, readBalances } from '../../fixtures/x402/settlement';
import {
  json,
  type LoopbackSharp,
  SCORE_ANSWER,
  startLoopbackSharp,
} from '../../fixtures/x402/sharp-labs/loopback';

const NETWORK = 'eip155:84532';
const RESOURCE_ID = 'market_report';
const AMOUNT = 1_000_000n;
const TIMEOUT_MS = 1_000;
// Generate a fresh recipient because testnet guardrails reject known Anvil addresses
const MERCHANT = privateKeyToAccount(generatePrivateKey()).address;

let anvil: AnvilHandle;
let deployment: Awaited<ReturnType<typeof deployLocalChain>>;
let facilitator: LoopbackFacilitator;
let sharp: LoopbackSharp;
let gateway: GatewayInstance;
let store: SqliteReceiptStore;

const backend: BackendExecutor = {
  async call() {
    return { status: 200, body: { report: 'ok' }, headers: {}, durationMs: 1 };
  },
};

beforeAll(async () => {
  anvil = await startAnvil({ chainId: 84532, port: 18802, silent: true });
  deployment = await deployLocalChain({
    rpcUrl: anvil.rpcUrl,
    buyerInitialBalance: '10.00',
    chainId: 84532,
  });
  facilitator = await startLoopbackFacilitator({
    evm: {
      chains: [{ network: NETWORK, rpcUrl: anvil.rpcUrl }],
      signerPrivateKey: deployment.facilitator.privateKey,
    },
  });
}, 120_000);

afterEach(async () => {
  await gateway?.close().catch(() => {});
  await store?.close();
  await sharp?.close();
});

afterAll(async () => {
  await facilitator?.close();
  await anvil?.stop();
});

async function start(): Promise<void> {
  sharp = await startLoopbackSharp();
  const config = parseConfig(
    {
      version: 1,
      merchant: { id: 'sharp', name: 'Sharp', publicBaseUrl: 'http://127.0.0.1:8080' },
      server: { port: 8080, host: '127.0.0.1', allowedOrigins: [] },
      storage: { receipts: { driver: 'sqlite', path: ':memory:' } },
      protocols: { http: { enabled: true }, mcp: { enabled: false, mountPath: '/mcp' } },
      resources: {
        [RESOURCE_ID]: {
          name: 'Market report',
          backend: { type: 'http', method: 'GET', url: 'http://merchant.invalid/api/report' },
          pricing: { type: 'fixed', amount: '1.00', currency: 'USDC' },
          expose: ['http'],
          payments: ['x402'],
        },
      },
      payments: {
        x402: {
          enabled: true,
          network: NETWORK,
          rpcUrl: anvil.rpcUrl,
          asset: deployment.asset,
          assetName: deployment.assetName,
          assetVersion: deployment.assetVersion,
          assetDecimals: deployment.assetDecimals,
          payTo: MERCHANT,
          maxTimeoutSeconds: 120,
          facilitator: { mode: 'remote', url: facilitator.url, auth: { type: 'none' } },
        },
      },
      integrations: {
        sharpLabs: {
          enabled: true,
          apiKey: 'sk_test_e2e_fixture_not_a_real_key',
          url: sharp.url,
          timeoutMs: TIMEOUT_MS,
        },
      },
    },
    {},
  );
  store = createSqliteReceiptStore({ path: ':memory:' });
  await store.init();
  gateway = await createGateway({
    config,
    store,
    paymentProviders: await createConfiguredPaymentProviders(
      config.payments,
      NOOP_LOGGER,
      config.integrations,
    ),
    protocolAdapters: [],
    backend,
  });
}

function invoke(headers: Record<string, string> = {}) {
  return gateway.server.inject({
    method: 'POST',
    url: `/api/resources/${RESOURCE_ID}/invoke`,
    headers: { 'content-type': 'application/json', ...headers },
    payload: {},
  });
}

function decode(value: unknown): Record<string, unknown> {
  return JSON.parse(Buffer.from(String(value), 'base64').toString('utf8'));
}

function balances() {
  return readBalances({
    rpcUrl: anvil.rpcUrl,
    asset: deployment.asset,
    buyer: deployment.buyer.address,
    merchant: MERCHANT,
  });
}

// Pay the HTTP challenge and verify the on-chain transfer and stored receipt
async function payAndSettle(): Promise<void> {
  const required = decode((await invoke()).headers[PAYMENT_REQUIRED_HEADER]);
  const proof = await createPaymentProof({
    buyerPrivateKey: deployment.buyer.privateKey,
    accepts: (required['accepts'] as Record<string, unknown>[])[0] as Record<string, unknown>,
  });
  const before = await balances();

  const paid = await invoke({ [PAYMENT_HEADER]: proof });

  expect(paid.statusCode).toBe(200);
  const { transaction } = decode(paid.headers[PAYMENT_RESPONSE_HEADER]) as { transaction: string };
  await expectRealSettlement({
    rpcUrl: anvil.rpcUrl,
    asset: deployment.asset,
    buyer: deployment.buyer.address,
    merchant: MERCHANT,
    before,
    after: await balances(),
    amountBaseUnits: AMOUNT,
    txHash: transaction,
  });
  const [receipt] = await store.listReceipts({ limit: 1 });
  expect(receipt?.payment?.externalReference).toBe(transaction);
}

async function recordedScore(): Promise<unknown> {
  const events = await store.listEvents();
  return events.find((event) => event.type === 'payment.verified')?.data?.['score'];
}

describe('Sharp Labs scoring on a settled payment', () => {
  it('settles despite a decline, after scoring the signed authorization, and reports both stages', async () => {
    await start();
    sharp.respond('/v2/score', json(200, { ...SCORE_ANSWER, score: 95, decision: 'decline' }));

    await payAndSettle();
    // Wait for pending outcome reports before checking what was sent
    await gateway.close();

    const scored = sharp.received('/v2/score');
    expect(scored).toHaveLength(1);
    expect(scored[0]?.body['payment_authorization']).toMatchObject({
      authorization: { from: deployment.buyer.address, value: AMOUNT.toString() },
    });
    expect(await recordedScore()).toMatchObject({
      outcome: 'scored',
      score: 95,
      decision: 'decline',
      scorer: 'sharp-labs',
    });
    expect(
      sharp.received('/v1/outcomes').map(({ body }) => [body['kind'], body['amount_minor']]),
    ).toEqual([
      ['authorization', Number(AMOUNT)],
      ['settlement', Number(AMOUNT)],
    ]);
  });

  it('settles after the timeout when Sharp never answers, recording it and reporting nothing', async () => {
    await start();
    sharp.respond('/v2/score', () => {});

    await payAndSettle();
    await gateway.close();

    const score = (await recordedScore()) as { durationMs: number };
    expect(score).toEqual({
      outcome: 'failed',
      reason: 'timeout',
      scorer: 'sharp-labs',
      durationMs: expect.any(Number),
    });
    // Check the configured deadline with some slack for a slow runner
    expect(score.durationMs).toBeGreaterThanOrEqual(TIMEOUT_MS - 10);
    expect(score.durationMs).toBeLessThan(TIMEOUT_MS + 1_000);
    expect(sharp.requests.map(({ path }) => path)).toEqual(['/v2/score']);
  });
});
