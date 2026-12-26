/**
 * MPP settling on a real local chain through the whole gateway.
 *
 * The buyer is the mppx client. Gateways are built from parsed config with
 * `createConfiguredPaymentProviders`, the builder `runGateway` uses, so MPP
 * settles through its internal x402 provider and a local facilitator. Outcomes
 * are read back off the chain as balance deltas and transaction receipts.
 *
 * The chain is an ephemeral Anvil this file spawns. The merchant backend is
 * stubbed, because everything in front of it is under test.
 */
import { PERMIT2_ADDRESS } from '@x402/evm';
import { Challenge, Credential, Receipt } from 'mppx';
import { charge as clientCharge } from 'mppx/evm/client';
import { createTestClient, http, type LocalAccount, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../../src/config';
import {
  type BackendExecutor,
  NOOP_LOGGER,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  type ReceiptStore,
} from '../../../src/core';
import { createGateway, type GatewayInstance } from '../../../src/gateway';
import { createConfiguredPaymentProviders } from '../../../src/gateway/payment-providers';
import { createPaymentProof } from '../../../src/payments/x402';
import { createLocalFacilitatorClient } from '../../../src/payments/x402/chain';
import { type AnvilHandle, deployLocalChain, startAnvil } from '../../../src/payments/x402/testing';
import { createSqliteReceiptStore } from '../../../src/storage/receipts';
import { startLossyRpc } from '../../fixtures/x402/lossy-rpc';
import {
  assertBalanceDelta,
  expectRealSettlement,
  readBalances,
  waitForBalances,
} from '../../fixtures/x402/settlement';

const PORT = 18792;
const RESOURCE_ID = 'market_report';
const SECRET = 'mpp-e2e-challenge-secret'.padEnd(32, 'x');
const ONE_USDC = 1_000_000n;

type EvmChallenge = Parameters<ReturnType<typeof clientCharge>['createCredential']>[0]['challenge'];

interface GatewayOptions {
  readonly x402?: boolean;
  readonly mpp?: Record<string, unknown>;
  readonly backend?: BackendExecutor;
}

interface Running {
  readonly gateway: GatewayInstance;
  readonly store: ReceiptStore;
}

let anvil: AnvilHandle;
let deployment: Awaited<ReturnType<typeof deployLocalChain>>;
let buyer: LocalAccount;
let backendCalls = 0;
const running: Running[] = [];

const backend: BackendExecutor = {
  async call() {
    backendCalls += 1;
    return { status: 200, body: { report: 'ok' }, headers: {}, durationMs: 1 };
  },
};

const failingBackend: BackendExecutor = {
  async call() {
    backendCalls += 1;
    throw new Error('backend down');
  },
};

// The resource lists both rails at the same price. MPP is always enabled.
// Enable x402 as well to let the buyer choose a rail.
function rawConfig(options: GatewayOptions): Record<string, unknown> {
  const facilitator = { mode: 'local', signerPrivateKey: deployment.facilitator.privateKey };
  return {
    version: 1,
    merchant: { id: 'mpp-e2e', name: 'MPP E2E', publicBaseUrl: 'http://127.0.0.1:8080' },
    server: { port: 8080, host: '127.0.0.1', allowedOrigins: [] },
    storage: { receipts: { driver: 'sqlite', path: ':memory:' } },
    protocols: { http: { enabled: true }, mcp: { enabled: false, mountPath: '/mcp' } },
    resources: {
      [RESOURCE_ID]: {
        name: 'Market report',
        backend: { type: 'http', method: 'GET', url: 'http://merchant.invalid/api/report' },
        pricing: { type: 'fixed', amount: '1.00', currency: 'USDC' },
        expose: ['http'],
        payments: ['x402', 'mpp'],
      },
    },
    payments: {
      ...(options.x402
        ? {
            x402: {
              enabled: true,
              network: 'eip155:31337',
              rpcUrl: anvil.rpcUrl,
              asset: deployment.asset,
              assetName: deployment.assetName,
              assetVersion: deployment.assetVersion,
              assetDecimals: deployment.assetDecimals,
              payTo: deployment.merchant.address,
              maxTimeoutSeconds: 120,
              facilitator,
            },
          }
        : {}),
      mpp: {
        enabled: true,
        network: 'eip155:31337',
        rpcUrl: anvil.rpcUrl,
        asset: deployment.asset,
        assetName: deployment.assetName,
        assetVersion: deployment.assetVersion,
        recipient: deployment.merchant.address,
        realm: 'gateway.e2e',
        challengeSecret: SECRET,
        facilitator,
        ...options.mpp,
      },
    },
  };
}

async function startGateway(options: GatewayOptions = {}): Promise<Running> {
  const config = parseConfig(rawConfig(options), {});
  const store = createSqliteReceiptStore({ path: ':memory:' });
  await store.init();
  const gateway = await createGateway({
    config,
    store,
    paymentProviders: await createConfiguredPaymentProviders(config.payments, NOOP_LOGGER),
    protocolAdapters: [],
    backend: options.backend ?? backend,
  });
  const started = { gateway, store };
  running.push(started);
  return started;
}

interface Invocation {
  readonly statusCode: number;
  readonly headers: Record<string, unknown>;
  readonly body: Record<string, unknown>;
}

async function invoke(
  gateway: GatewayInstance,
  headers: Record<string, string> = {},
): Promise<Invocation> {
  const res = await gateway.server.inject({
    method: 'POST',
    url: `/api/resources/${RESOURCE_ID}/invoke`,
    headers: { 'content-type': 'application/json', ...headers },
    payload: {},
  });
  return { statusCode: res.statusCode, headers: res.headers, body: res.json() };
}

// Asks for the resource unpaid, then pays the challenge with the mppx client
async function mppCredential(
  gateway: GatewayInstance,
  options: { account?: LocalAccount; assetName?: string } = {},
): Promise<string> {
  const challenged = await invoke(gateway);
  expect(challenged.statusCode).toBe(402);
  const challenge = Challenge.deserialize(String(challenged.headers['www-authenticate']));
  const client = clientCharge({
    account: options.account ?? buyer,
    authorization: {
      name: options.assetName ?? deployment.assetName,
      version: deployment.assetVersion,
    },
  });
  return String(
    await client.createCredential({ challenge: challenge as unknown as EvmChallenge, context: {} }),
  );
}

// Read the first x402 requirement from `PAYMENT-REQUIRED`
function x402Offer(challenged: Invocation): Record<string, unknown> {
  const document = JSON.parse(
    Buffer.from(String(challenged.headers[PAYMENT_REQUIRED_HEADER]), 'base64').toString('utf8'),
  ) as { accepts: Record<string, unknown>[] };
  return document.accepts[0] as Record<string, unknown>;
}

// Build both proof headers for the same EIP-3009 authorization. The x402 proof
// uses the nonce and validity window from the MPP credential.
async function sharedAuthorization(
  gateway: GatewayInstance,
): Promise<Record<'x402' | 'mpp', Record<string, string>>> {
  const credential = await mppCredential(gateway);
  const signed = Credential.deserialize(credential).payload as {
    signature: string;
    nonce: `0x${string}`;
    validAfter: string;
    validBefore: string;
  };
  const proof = await createPaymentProof({
    buyerPrivateKey: deployment.buyer.privateKey,
    accepts: x402Offer(await invoke(gateway)),
    overrides: {
      nonce: signed.nonce,
      validAfter: Number(signed.validAfter),
      validBefore: Number(signed.validBefore),
    },
  });
  const { payload } = JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
  // Check that both proofs carry the same signature
  expect(payload.signature).toBe(signed.signature);
  return { x402: { [PAYMENT_HEADER]: proof }, mpp: { authorization: credential } };
}

interface MutableCredential {
  challenge: { request: Record<string, unknown> & { methodDetails: Record<string, unknown> } };
  payload: Record<string, unknown>;
}

// Re-serializes a genuine credential with one part changed and nothing re-signed
function altered(credential: string, change: (copy: MutableCredential) => void): string {
  const copy = structuredClone(Credential.deserialize(credential)) as unknown as MutableCredential;
  change(copy);
  return Credential.serialize(Credential.from(copy as unknown as Credential.Credential));
}

function balanceQuery() {
  return {
    rpcUrl: anvil.rpcUrl,
    asset: deployment.asset,
    buyer: deployment.buyer.address,
    merchant: deployment.merchant.address,
  };
}

async function balances() {
  return readBalances(balanceQuery());
}

// A refused payment: no delivery and no balance change on chain
async function expectRefused(
  gateway: GatewayInstance,
  credential: string,
  expected: { statusCode: number; code: string; message?: string },
): Promise<Invocation> {
  const before = await balances();
  const callsBefore = backendCalls;

  const refused = await invoke(gateway, { authorization: credential });

  expect(refused.statusCode).toBe(expected.statusCode);
  expect(refused.body['code']).toBe(expected.code);
  if (expected.message !== undefined) expect(refused.body['message']).toBe(expected.message);
  expect(backendCalls).toBe(callsBefore);
  expect(await balances()).toEqual(before);
  return refused;
}

beforeAll(async () => {
  anvil = await startAnvil({ port: PORT, silent: true });
  deployment = await deployLocalChain({ rpcUrl: anvil.rpcUrl, buyerInitialBalance: '100.00' });
  buyer = privateKeyToAccount(deployment.buyer.privateKey);
}, 180_000);

afterAll(async () => {
  for (const { gateway, store } of running) {
    await gateway.close().catch(() => {});
    await store.close().catch(() => {});
  }
  await anvil?.stop();
});

describe('MPP settlement - real local chain', () => {
  it('1. a credential from the mppx client settles on chain, delivers once and returns a Payment-Receipt', async () => {
    const { gateway, store } = await startGateway();
    const credential = await mppCredential(gateway);
    const { request } = Credential.deserialize(credential).challenge;
    expect((request as MutableCredential['challenge']['request']).methodDetails).toMatchObject({
      permit2Address: PERMIT2_ADDRESS,
    });
    const before = await balances();
    const callsBefore = backendCalls;

    const paid = await invoke(gateway, { authorization: credential });

    expect(paid.statusCode).toBe(200);
    expect(backendCalls).toBe(callsBefore + 1);
    const [receipt] = await store.listReceipts({ limit: 1 });
    expect(receipt?.payment).toMatchObject({ provider: 'mpp', status: 'settled' });
    const txHash = receipt?.payment?.externalReference as string;
    expect(Receipt.deserialize(String(paid.headers['payment-receipt']))).toMatchObject({
      method: 'evm',
      reference: txHash,
      status: 'success',
    });
    await expectRealSettlement({
      rpcUrl: anvil.rpcUrl,
      asset: deployment.asset,
      buyer: deployment.buyer.address,
      merchant: deployment.merchant.address,
      before,
      after: await balances(),
      amountBaseUnits: ONE_USDC,
      txHash,
    });
  });

  it('2. one resource sells over x402 and over MPP, with one settlement and one backend call each', async () => {
    const { gateway, store } = await startGateway({ x402: true });
    const challenged = await invoke(gateway);
    const offer = x402Offer(challenged);
    const mppRequest = Challenge.deserialize(String(challenged.headers['www-authenticate']))
      .request as { amount: string };
    // Both challenges quote the configured price in base units
    expect(offer['amount']).toBe(ONE_USDC.toString());
    expect(mppRequest.amount).toBe(ONE_USDC.toString());
    const proof = await createPaymentProof({
      buyerPrivateKey: deployment.buyer.privateKey,
      accepts: offer,
    });
    const purchases = [
      { rail: 'x402', headers: { [PAYMENT_HEADER]: proof } },
      { rail: 'mpp', headers: { authorization: await mppCredential(gateway) } },
    ] as const;

    for (const { rail, headers } of purchases) {
      const before = await balances();
      const callsBefore = backendCalls;

      const paid = await invoke(gateway, headers);

      expect(paid.statusCode).toBe(200);
      expect(paid.body).toEqual({ report: 'ok' });
      expect(backendCalls).toBe(callsBefore + 1);
      const receipt = (await store.listReceipts()).find((r) => r.payment?.provider === rail);
      await expectRealSettlement({
        rpcUrl: anvil.rpcUrl,
        asset: deployment.asset,
        buyer: deployment.buyer.address,
        merchant: deployment.merchant.address,
        before,
        after: await balances(),
        amountBaseUnits: ONE_USDC,
        txHash: receipt?.payment?.externalReference as string,
      });
    }

    const attempts = await store.listPaymentAttempts();
    expect(attempts.map(({ provider, status }) => `${provider} ${status}`).sort()).toEqual([
      'mpp settled',
      'x402 settled',
    ]);
    expect(new Set(attempts.map(({ externalReference }) => externalReference)).size).toBe(2);
  });

  describe('3. refused before settlement, with nothing moved', () => {
    const invalid = (message: string) => ({ statusCode: 402, code: 'PAYMENT_INVALID', message });

    it.each([
      [
        'a challenge whose price was edited after issue',
        (c: MutableCredential) => {
          c.challenge.request['amount'] = '1';
        },
        'challenge_not_issued',
      ],
      [
        'a challenge edited to another chain',
        (c: MutableCredential) => {
          c.challenge.request.methodDetails['chainId'] = 8453;
        },
        'challenge_not_issued',
      ],
      [
        'an authorization for another amount',
        (c: MutableCredential) => {
          c.payload['value'] = '1';
        },
        'wrong_amount',
      ],
      [
        'an authorization paying another recipient',
        (c: MutableCredential) => {
          c.payload['to'] = deployment.buyer.address;
        },
        'wrong_recipient',
      ],
      [
        'an authorization whose nonce is not the challenge hash',
        (c: MutableCredential) => {
          c.payload['nonce'] = `0x${'0'.repeat(64)}`;
        },
        'wrong_nonce',
      ],
    ])('%s', async (_label, change, reason) => {
      const { gateway } = await startGateway();
      const credential = altered(await mppCredential(gateway), change);
      await expectRefused(gateway, credential, invalid(reason));
    });

    it('an authorization signed by someone other than the payer it names', async () => {
      const { gateway } = await startGateway();
      const stranger = privateKeyToAccount(generatePrivateKey());
      const credential = altered(await mppCredential(gateway, { account: stranger }), (c) => {
        c.payload['from'] = deployment.buyer.address;
      });
      await expectRefused(gateway, credential, invalid('invalid_signature'));
    });

    it('an authorization signed for another token domain', async () => {
      const { gateway } = await startGateway();
      const credential = await mppCredential(gateway, { assetName: 'Other Token' });
      await expectRefused(gateway, credential, invalid('invalid_signature'));
    });

    it('a challenge for another deployed asset from a gateway sharing this secret', async () => {
      const otherToken = await deployLocalChain({
        rpcUrl: anvil.rpcUrl,
        buyerInitialBalance: '10.00',
      });
      expect(otherToken.asset).not.toBe(deployment.asset);
      const other = await startGateway({ mpp: { asset: otherToken.asset } });
      const { gateway } = await startGateway();
      await expectRefused(gateway, await mppCredential(other.gateway), invalid('wrong_asset'));
    });

    it('a challenge presented after it expired', async () => {
      const { gateway } = await startGateway({ mpp: { challengeTtlSeconds: 1 } });
      const credential = await mppCredential(gateway);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await expectRefused(gateway, credential, invalid('challenge_expired'));
    });
  });

  it('4. a credential presented twice settles once', async () => {
    const { gateway } = await startGateway();
    const credential = await mppCredential(gateway);
    const before = await balances();

    expect((await invoke(gateway, { authorization: credential })).statusCode).toBe(200);
    const replayed = await invoke(gateway, { authorization: credential });

    // The facilitator check in verify sees the authorization already used on
    // chain; the gateway's replay reservation covers a concurrent second copy
    expect(replayed.statusCode).toBe(402);
    expect(replayed.body['code']).toBe('PAYMENT_INVALID');
    expect(replayed.body['message']).toBe('challenge_already_used');
    expect(replayed.body['type']).toBe('https://paymentauth.org/problems/invalid-challenge');
    expect(replayed.headers['www-authenticate']).toMatch(/^Payment /);
    const after = await balances();
    expect(before.buyer - after.buyer).toBe(ONE_USDC);
    expect(after.merchant - before.merchant).toBe(ONE_USDC);
  });

  it('5. an unreachable settlement RPC is a retryable outage that uses up nothing', async () => {
    const { gateway } = await startGateway({ mpp: { rpcUrl: 'http://127.0.0.1:1' } });
    const credential = await mppCredential(gateway);
    const unavailable = { statusCode: 503, code: 'PAYMENT_PROVIDER_UNAVAILABLE' };

    await expectRefused(gateway, credential, unavailable);
    // Nothing was reserved, so the same credential is not a replay
    await expectRefused(gateway, credential, unavailable);
  });

  it('6. a buyer with no funds is refused by the facilitator check in verify', async () => {
    const { gateway } = await startGateway();
    const unfunded = privateKeyToAccount(generatePrivateKey());
    const refused = await expectRefused(
      gateway,
      await mppCredential(gateway, { account: unfunded }),
      {
        statusCode: 402,
        code: 'PAYMENT_INVALID',
        message: 'invalid_exact_evm_transaction_simulation_failed',
      },
    );
    // Nothing settled, so no payment is reported, but a fresh challenge is
    expect(refused.body['details']).not.toHaveProperty('payment');
    expect(refused.headers['www-authenticate']).toMatch(/^Payment /);
  });

  it('7. withholds delivery after an unconfirmed broadcast that later lands', async () => {
    const { gateway } = await startGateway();
    const credential = await mppCredential(gateway);
    const chain = createTestClient({ mode: 'anvil', transport: http(anvil.rpcUrl) });
    const before = await balances();
    const callsBefore = backendCalls;

    await chain.setAutomine(false);
    let uncertain: Invocation;
    let pending: Awaited<ReturnType<typeof balances>>;
    try {
      uncertain = await invoke(gateway, { authorization: credential });
      pending = await balances();
    } finally {
      await chain.setAutomine(true);
      // Mine the pending broadcast now rather than rely on the automine switch
      await chain.mine({ blocks: 1 });
    }

    expect(uncertain.statusCode).toBe(502);
    expect(uncertain.body['code']).toBe('PAYMENT_SETTLEMENT_FAILED');
    const details = uncertain.body['details'] as Record<string, unknown>;
    expect(details['settlementUncertain']).toBe(true);
    // A throw before anything was sent is also uncertain; this case needs the broadcast
    const txHash = details['transactionHash'];
    expect(txHash).toMatch(/^0x[0-9a-f]{64}$/);
    // The default upfront flow settles first, so the backend never ran
    expect(backendCalls).toBe(callsBefore);
    expect(uncertain.body).not.toHaveProperty('report');
    expect(uncertain.headers['payment-receipt']).toBeUndefined();
    // Not "failed": the broadcast was pending, with nothing moved yet
    expect(pending).toEqual(before);

    await expectRealSettlement({
      rpcUrl: anvil.rpcUrl,
      asset: deployment.asset,
      buyer: deployment.buyer.address,
      merchant: deployment.merchant.address,
      before,
      after: await balances(),
      amountBaseUnits: ONE_USDC,
      txHash: txHash as string,
    });
  }, 150_000);

  it('8. a broadcast whose RPC response is lost is recorded uncertain, and the transfer landed', async () => {
    const rpc = await startLossyRpc(anvil.rpcUrl);
    try {
      const { gateway, store } = await startGateway({ mpp: { rpcUrl: rpc.url } });
      const credential = await mppCredential(gateway);
      const before = await balances();
      const callsBefore = backendCalls;

      const uncertain = await invoke(gateway, { authorization: credential });

      expect(uncertain.statusCode).toBe(502);
      expect(uncertain.body['code']).toBe('PAYMENT_SETTLEMENT_FAILED');
      const details = uncertain.body['details'] as Record<string, unknown>;
      expect(details['settlementUncertain']).toBe(true);
      expect(backendCalls).toBe(callsBefore);
      expect(uncertain.body).not.toHaveProperty('report');
      const [attempt] = await store.listPaymentAttempts();
      expect(attempt?.status).toBe('settlement-uncertain');
      // The transfer may land after the 502 because the response was lost.
      // Poll balances to confirm the payment despite the uncertain attempt.
      const after = await waitForBalances(balanceQuery(), (s) => s.buyer < before.buyer, 30_000);
      assertBalanceDelta(before, after, ONE_USDC);
    } finally {
      await rpc.close();
    }
  });

  it('9. backend failure under authorization leaves funds untouched and bars replay', async () => {
    const { gateway, store } = await startGateway({
      mpp: { paymentFlow: 'authorization' },
      backend: failingBackend,
    });
    const credential = await mppCredential(gateway);
    const before = await balances();
    const callsBefore = backendCalls;

    const failed = await invoke(gateway, { authorization: credential });

    expect(failed.statusCode).toBe(502);
    expect(failed.body['code']).toBe('BACKEND_ERROR');
    expect(backendCalls).toBe(callsBefore + 1);
    expect(failed.headers['payment-receipt']).toBeUndefined();
    expect(failed.headers['payment-response']).toBeUndefined();
    const [attempt] = await store.listPaymentAttempts();
    expect(attempt).toMatchObject({ status: 'rejected', rejectionReason: 'backend_failed' });
    expect(await balances()).toEqual(before);

    // The nonce is unspent on chain, so only the gateway's reservation refuses it
    const again = await invoke(gateway, { authorization: credential });

    expect(again.statusCode).toBe(402);
    expect(again.body['code']).toBe('PAYMENT_REPLAYED');
    expect(again.body['type']).toBe('https://paymentauth.org/problems/invalid-challenge');
    expect(again.headers['www-authenticate']).toMatch(/^Payment /);
    expect(backendCalls).toBe(callsBefore + 1);
    expect(await balances()).toEqual(before);
  });

  it('10. a backend failure under upfront leaves the payment settled on chain', async () => {
    const { gateway, store } = await startGateway({
      mpp: { paymentFlow: 'upfront' },
      backend: failingBackend,
    });
    const credential = await mppCredential(gateway);
    const before = await balances();
    const callsBefore = backendCalls;

    const failed = await invoke(gateway, { authorization: credential });

    expect(failed.statusCode).toBe(502);
    expect(failed.body['code']).toBe('BACKEND_ERROR');
    expect(backendCalls).toBe(callsBefore + 1);
    // MPP forbids the receipt header on an error response
    expect(failed.headers['payment-receipt']).toBeUndefined();
    expect(failed.headers['payment-response']).toBeDefined();
    const [attempt] = await store.listPaymentAttempts();
    expect(attempt?.status).toBe('settled');
    await expectRealSettlement({
      rpcUrl: anvil.rpcUrl,
      asset: deployment.asset,
      buyer: deployment.buyer.address,
      merchant: deployment.merchant.address,
      before,
      after: await balances(),
      amountBaseUnits: ONE_USDC,
      txHash: attempt?.externalReference as string,
    });
  });

  it.each([
    ['x402', 'mpp'],
    ['mpp', 'x402'],
  ] as const)(
    '11. one authorization paying over %s cannot pay again over %s, while it settles or after',
    async (first, second) => {
      const { gateway, store } = await startGateway({ x402: true });
      const headers = await sharedAuthorization(gateway);
      const chain = createTestClient({ mode: 'anvil', transport: http(anvil.rpcUrl) });
      const before = await balances();
      const callsBefore = backendCalls;

      await chain.setAutomine(false);
      let paying: Promise<Invocation>;
      let concurrent: Invocation;
      try {
        paying = invoke(gateway, headers[first]);
        await vi.waitFor(async () => expect(await store.listPaymentAttempts()).toHaveLength(1), {
          timeout: 10_000,
        });
        concurrent = await invoke(gateway, headers[second]);
        // Check balances before mining, while the replay reservation protects
        // the pending payment
        expect(await balances()).toEqual(before);
      } finally {
        await chain.setAutomine(true);
        await chain.mine({ blocks: 1 });
      }

      expect(concurrent.statusCode).toBe(409);
      expect(concurrent.body['code']).toBe('PAYMENT_REPLAYED');
      expect(concurrent.headers[PAYMENT_REQUIRED_HEADER]).toBeUndefined();
      expect(concurrent.headers['www-authenticate']).toBeUndefined();
      expect((await paying).statusCode).toBe(200);

      const later = await invoke(gateway, headers[second]);

      expect(later.statusCode).toBe(402);
      expect(later.body['code']).toBe('PAYMENT_INVALID');
      assertBalanceDelta(before, await balances(), ONE_USDC);
      expect(backendCalls).toBe(callsBefore + 1);
      expect(await store.listPaymentAttempts()).toMatchObject([
        { provider: first, status: 'settled' },
      ]);
    },
  );

  it('12. one MPP challenge settles for at most one payer on chain', async () => {
    const { gateway, store } = await startGateway();
    const secondBuyer = privateKeyToAccount(generatePrivateKey());
    const chainClient = createLocalFacilitatorClient(
      anvil.rpcUrl,
      deployment.facilitator.privateKey,
    );
    const tokenAbi = parseAbi([
      'function mint(address to, uint256 amount) external',
      'function balanceOf(address owner) view returns (uint256)',
    ]);
    const mintTx = await chainClient.writeContract({
      address: deployment.asset,
      abi: tokenAbi,
      functionName: 'mint',
      args: [secondBuyer.address, 5n * ONE_USDC],
    });
    await chainClient.waitForTransactionReceipt({ hash: mintTx });

    const sign = async (wwwAuthenticate: string, account: LocalAccount) => {
      const challenge = Challenge.deserialize(wwwAuthenticate);
      const client = clientCharge({
        account,
        authorization: { name: deployment.assetName, version: deployment.assetVersion },
      });
      return String(
        await client.createCredential({
          challenge: challenge as unknown as EvmChallenge,
          context: {},
        }),
      );
    };

    const challenged = await invoke(gateway);
    expect(challenged.statusCode).toBe(402);
    const challengeHeader = String(challenged.headers['www-authenticate']);
    const firstCred = await sign(challengeHeader, buyer);
    const secondCred = await sign(challengeHeader, secondBuyer);

    const before = await balances();
    const secondBefore = await chainClient.readContract({
      address: deployment.asset,
      abi: tokenAbi,
      functionName: 'balanceOf',
      args: [secondBuyer.address],
    });
    const callsBefore = backendCalls;

    const first = await invoke(gateway, { authorization: firstCred });
    expect(first.statusCode).toBe(200);
    expect(first.headers['payment-receipt']).toBeDefined();

    // A second funded payer signing the exact same challenge is refused without being charged
    const second = await invoke(gateway, { authorization: secondCred });
    expect(second.statusCode).toBe(402);
    expect(second.body['code']).toBe('PAYMENT_INVALID');
    expect(second.body['type']).toBe('https://paymentauth.org/problems/invalid-challenge');
    expect(second.body['details']).toMatchObject({ reason: 'challenge_already_used' });
    expect(second.headers['www-authenticate']).toMatch(/^Payment /);
    expect(second.headers['payment-receipt']).toBeUndefined();

    assertBalanceDelta(before, await balances(), ONE_USDC);
    const secondAfterRefusal = await chainClient.readContract({
      address: deployment.asset,
      abi: tokenAbi,
      functionName: 'balanceOf',
      args: [secondBuyer.address],
    });
    expect(secondAfterRefusal).toBe(secondBefore);
    expect(backendCalls).toBe(callsBefore + 1);
    expect(await store.listPaymentAttempts()).toMatchObject([
      { provider: 'mpp', payer: buyer.address, status: 'settled' },
    ]);

    // Paying the fresh replacement challenge succeeds for the second payer
    const freshCred = await sign(String(second.headers['www-authenticate']), secondBuyer);
    const retried = await invoke(gateway, { authorization: freshCred });
    expect(retried.statusCode).toBe(200);
    const secondAfterRetry = await chainClient.readContract({
      address: deployment.asset,
      abi: tokenAbi,
      functionName: 'balanceOf',
      args: [secondBuyer.address],
    });
    expect(secondBefore - secondAfterRetry).toBe(ONE_USDC);
  });
});
