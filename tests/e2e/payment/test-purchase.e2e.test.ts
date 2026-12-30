/**
 * Run `agent-commerce test-purchase` against a local gateway and merchant
 * server with MockUSDC on Anvil. Check the CLI report against both balances.
 * A purchase must transfer the price once, and "Nothing was charged" must
 * mean neither balance changed.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUYER_KEY_VARIABLE } from '../../../src/cli/commands/test-purchase';
import { buildProgram } from '../../../src/cli/program';
import { loadConfig } from '../../../src/config';
import { NOOP_LOGGER } from '../../../src/core';
import { createGateway, type GatewayInstance } from '../../../src/gateway';
import { createConfiguredPaymentProviders } from '../../../src/gateway/payment-providers';
import { type AnvilHandle, deployLocalChain, startAnvil } from '../../../src/payments/x402/testing';
import { createSqliteReceiptStore, type SqliteReceiptStore } from '../../../src/storage/receipts';
import { type HoldingProxy, startHoldingProxy } from '../../fixtures/x402/holding-proxy';
import {
  type LoopbackFacilitator,
  startLoopbackFacilitator,
} from '../../fixtures/x402/loopback-facilitator';
import {
  assertTransactionSucceeded,
  type BalanceSnapshot,
  readBalances,
} from '../../fixtures/x402/settlement';
import { createCapturingIo } from '../../unit/cli/fixtures';

const PORT = 18803;
const NETWORK = 'eip155:31337';
const PRICE = 1_000_000n;

let dir: string;
let anvil: AnvilHandle;
let deployment: Awaited<ReturnType<typeof deployLocalChain>>;
let facilitator: LoopbackFacilitator;
// This proxy can drop the facilitator's reply after settlement
let front: HoldingProxy;
let merchantServer: Server;
let store: SqliteReceiptStore;
let gateway: GatewayInstance;
let gatewayUrl: string;
// Forward each signed request twice and show the CLI only the second response
let resender: Server;
let resenderUrl: string;
const merchant = { status: 200, calls: 0 };

const configPath = () => join(dir, 'config.yaml');

function rawConfig(merchantUrl: string): Record<string, unknown> {
  const resource = (paymentFlow: string, idempotency?: Record<string, unknown>) => ({
    name: `Report, ${paymentFlow}`,
    input: {
      type: 'object',
      properties: { invoiceId: { type: 'string' } },
      required: ['invoiceId'],
      additionalProperties: false,
    },
    backend: { type: 'http', method: 'POST', url: `${merchantUrl}/report` },
    pricing: { type: 'fixed', amount: '1.00', currency: 'USDC' },
    expose: ['http'],
    payments: ['x402'],
    paymentFlow,
    ...(idempotency !== undefined ? { idempotency } : {}),
  });
  return {
    version: 1,
    merchant: { id: 'cli-e2e', name: 'CLI E2E', publicBaseUrl: 'http://127.0.0.1:8080' },
    server: { port: 0, host: '127.0.0.1', allowedOrigins: [], adminToken: 'e2e-admin-token' },
    storage: { receipts: { driver: 'sqlite', path: join(dir, 'receipts.sqlite') } },
    protocols: { http: { enabled: true }, mcp: { enabled: false, mountPath: '/mcp' } },
    resources: {
      report: resource('authorization'),
      report_upfront: resource('upfront'),
      report_unique: resource('authorization', {
        redelivery: { retentionHours: 1, required: true },
        uniquePurchase: { fields: ['invoiceId'] },
      }),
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
        payTo: deployment.merchant.address,
        maxTimeoutSeconds: 60,
        facilitator: { mode: 'remote', url: front.url, auth: { type: 'none' } },
      },
    },
  };
}

const balances = (): Promise<BalanceSnapshot> =>
  readBalances({
    rpcUrl: anvil.rpcUrl,
    asset: deployment.asset,
    buyer: deployment.buyer.address,
    merchant: deployment.merchant.address,
  });

// Run the CLI and capture its report alongside the buyer's change in balance
async function testPurchase(
  resourceId: string,
  invoiceId: string,
  { maxAmount = '1', url = gatewayUrl } = {},
) {
  const before = await balances();
  const io = createCapturingIo();
  const args = ['test-purchase', resourceId, '--max-amount', maxAmount, '--json'];
  args.push('--input', JSON.stringify({ invoiceId }));
  args.push('--config', configPath(), '--gateway', url);
  await buildProgram(io).parseAsync(args, { from: 'user' });
  const code = process.exitCode;
  process.exitCode = undefined;
  const after = await balances();
  // The merchant must receive exactly what the buyer spent
  expect(after.merchant - before.merchant).toBe(before.buyer - after.buyer);
  const report = io.out.length > 0 ? JSON.parse(io.out.join('\n')) : undefined;
  const checks: { name: string; status: string; detail: string }[] = report?.checks ?? [];
  return {
    code,
    err: io.err.join('\n'),
    spent: before.buyer - after.buyer,
    transaction: report?.purchase.transaction as string | undefined,
    statuses: Object.fromEntries(checks.map((check) => [check.name, check.status])),
    payment: checks.find((check) => check.name === 'Payment')?.detail,
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oac-test-purchase-'));
  anvil = await startAnvil({ port: PORT, silent: true });
  deployment = await deployLocalChain({ rpcUrl: anvil.rpcUrl, buyerInitialBalance: '100.00' });
  facilitator = await startLoopbackFacilitator({
    evm: {
      chains: [{ network: NETWORK, rpcUrl: anvil.rpcUrl }],
      signerPrivateKey: deployment.facilitator.privateKey,
    },
  });
  front = await startHoldingProxy(facilitator.url);
  merchantServer = createServer((request, response) => {
    request.resume();
    merchant.calls += 1;
    response.writeHead(merchant.status, { 'content-type': 'application/json' });
    response.end('{"report":"ok"}');
  });
  await new Promise<void>((resolve) => merchantServer.listen(0, '127.0.0.1', resolve));
  const { port } = merchantServer.address() as AddressInfo;
  // Both the CLI and gateway read this JSON file through the YAML loader
  writeFileSync(configPath(), JSON.stringify(rawConfig(`http://127.0.0.1:${port}`)));

  const config = await loadConfig({ path: configPath(), env: {} });
  store = createSqliteReceiptStore({ path: config.storage.receipts.path });
  await store.init();
  gateway = await createGateway({
    config,
    store,
    paymentProviders: await createConfiguredPaymentProviders(config.payments, NOOP_LOGGER),
    protocolAdapters: [],
    logger: NOOP_LOGGER,
  });
  gatewayUrl = (await gateway.listen()).url;
  resender = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const proof = request.headers['payment-signature'];
    const send = () =>
      fetch(new URL(request.url ?? '/', gatewayUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(typeof proof === 'string' ? { 'payment-signature': proof } : {}),
        },
        body: Buffer.concat(chunks).toString('utf8'),
      });
    if (proof !== undefined) await (await send()).text();
    const answer = await send();
    const challenge = answer.headers.get('payment-required');
    response.writeHead(answer.status, {
      'content-type': 'application/json',
      ...(challenge !== null ? { 'payment-required': challenge } : {}),
    });
    response.end(await answer.text());
  });
  await new Promise<void>((resolve) => resender.listen(0, '127.0.0.1', resolve));
  resenderUrl = `http://127.0.0.1:${(resender.address() as AddressInfo).port}`;
  vi.stubEnv(BUYER_KEY_VARIABLE, deployment.buyer.privateKey);
}, 180_000);

beforeEach(() => {
  merchant.status = 200;
  merchant.calls = 0;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  resender?.closeAllConnections();
  await new Promise((resolve) => resender?.close(resolve));
  await gateway?.close();
  await store?.close();
  await front?.close();
  await facilitator?.close();
  merchantServer?.closeAllConnections();
  await new Promise((resolve) => merchantServer?.close(resolve));
  await anvil?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const ALL_PASS = { Challenge: 'PASS', Payment: 'PASS', Response: 'PASS', Receipt: 'PASS' };

describe('agent-commerce test-purchase', () => {
  it.each(['report', 'report_upfront'])('buys %s once, and the chain agrees', async (id) => {
    const result = await testPurchase(id, 'INV-1');

    expect(result.statuses).toEqual(ALL_PASS);
    expect(result.code).toBe(0);
    expect(result.spent).toBe(PRICE);
    expect(merchant.calls).toBe(1);
    await assertTransactionSucceeded(anvil.rpcUrl, result.transaction ?? '');
    const recorded = (await store.listReceipts()).filter(
      (receipt) => receipt.payment?.externalReference === result.transaction,
    );
    expect(recorded).toMatchObject([{ resourceId: id, backendStatus: 200 }]);
  });

  it('spends nothing over the cap', async () => {
    const result = await testPurchase('report', 'INV-2', { maxAmount: '0.999999' });

    expect(result.code).toBe(1);
    expect(result.err).toContain('more than --max-amount 0.999999');
    expect(result.spent).toBe(0n);
    expect(merchant.calls).toBe(0);
  });

  it('pays a unique purchase that requires a retry id only once', async () => {
    const first = await testPurchase('report_unique', 'INV-3');
    expect(first.statuses).toEqual(ALL_PASS);
    expect(first.spent).toBe(PRICE);

    const second = await testPurchase('report_unique', 'INV-3');

    expect(second.code).toBe(1);
    expect(second.payment).toContain('HTTP 409, PAYMENT_REPLAYED');
    expect(second.payment).toContain('may have been charged');
    expect(second.spent).toBe(0n);
    expect(merchant.calls).toBe(1);
  });

  it('reports a failed backend as uncharged when the payment waits for it', async () => {
    merchant.status = 500;

    const result = await testPurchase('report', 'INV-4');

    expect(result.code).toBe(1);
    expect(result.statuses).toEqual({ Challenge: 'PASS', Payment: 'FAIL' });
    expect(result.payment).toContain('BACKEND_ERROR');
    expect(result.payment).toContain('Nothing was charged');
    expect(result.spent).toBe(0n);
  });

  it('reports a failed backend as paid when the payment came first', async () => {
    merchant.status = 500;

    const result = await testPurchase('report_upfront', 'INV-5');

    expect(result.code).toBe(1);
    expect(result.statuses).toMatchObject({ Payment: 'PASS', Response: 'FAIL' });
    expect(result.spent).toBe(PRICE);
    await assertTransactionSucceeded(anvil.rpcUrl, result.transaction ?? '');
  });

  it('warns that a payment may have been charged when the settlement answer is lost', async () => {
    // Let the facilitator settle on chain, then drop its reply to the gateway
    const held = front.hold((path) => path === '/settle', { forward: true });
    const running = testPurchase('report', 'INV-6');
    await held;
    front.drop();

    const result = await running;

    expect(result.code).toBe(1);
    expect(result.statuses).toEqual({ Challenge: 'PASS', Payment: 'FAIL' });
    expect(result.payment).toContain('may have been charged');
    expect(result.payment).not.toContain('Nothing was charged');
    expect(result.spent).toBe(PRICE);
  });

  it('warns that a payment may have been charged when a proxy sends it twice', async () => {
    const result = await testPurchase('report', 'INV-7', { url: resenderUrl });

    expect(result.code).toBe(1);
    expect(result.payment).toContain('HTTP 402, PAYMENT_INVALID');
    expect(result.payment).toContain('may have been charged');
    expect(result.payment).not.toContain('Nothing was charged');
    expect(result.spent).toBe(PRICE);
    expect(merchant.calls).toBe(1);
    // The CLI points buyers to the attempt list to confirm whether they paid
    expect(await store.listPaymentAttempts({ limit: 1 })).toMatchObject([{ status: 'settled' }]);
  });
});
