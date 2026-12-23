/**
 * Exercise AP2 authorization through the gateway on a resource that lists MPP
 * before x402. A missing mandate blocks the MPP purchase. A mandate presented
 * on the wrong rail blocks settlement and stays usable on the approved rail.
 * See `ap2-x402.e2e.test.ts` for the x402-only cases.
 *
 * Use a fresh local Anvil chain and a stub merchant backend. Verify signed
 * Checkout Receipts with the key and issuer from gateway discovery.
 */
import { generateKeyPairSync } from 'node:crypto';
import { createLocalJWKSet, type JWK, jwtVerify } from 'jose';
import { Challenge } from 'mppx';
import { charge as clientCharge } from 'mppx/evm/client';
import { getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Ap2AuthorizationProvider,
  createAp2AuthorizationProvider,
} from '../../../src/authorization/ap2';
import { AP2_CHECKOUT_PROFILE } from '../../../src/authorization/ap2/constants';
import { computeInputHash } from '../../../src/authorization/ap2/profile';
import { parseConfig } from '../../../src/config';
import {
  AUTHORIZATION_HEADER,
  type BackendExecutor,
  CommerceError,
  NOOP_LOGGER,
  PAYMENT_HEADER,
  type ReceiptStore,
} from '../../../src/core';
import { AUTHORIZATION_RECEIPT_HEADER } from '../../../src/core/domain/wire';
import { createGateway, type GatewayInstance } from '../../../src/gateway';
import { createConfiguredPaymentProviders } from '../../../src/gateway/payment-providers';
import { createPaymentProof } from '../../../src/payments/x402';
import { type AnvilHandle, deployLocalChain, startAnvil } from '../../../src/payments/x402/testing';
import { createSqliteReceiptStore } from '../../../src/storage/receipts';
import { expectRealSettlement, readBalances } from '../../fixtures/x402/settlement';
import {
  checkoutPayload,
  createParties,
  fixedClock,
  mintMandate,
  type Party,
  signCheckoutJwt,
} from '../../unit/authorization-ap2/fixtures';

const PORT = 18793;
const RESOURCE_ID = 'market_report';
const INPUT = { city: 'Berlin' };
const AMOUNT = '1.00';
const CURRENCY = 'USDC';
const NETWORK = 'eip155:31337';

type Rail = 'x402' | 'mpp';
type EvmChallenge = Parameters<ReturnType<typeof clientCharge>['createCredential']>[0]['challenge'];

let anvil: AnvilHandle;
let deployment: Awaited<ReturnType<typeof deployLocalChain>>;
let parties: Party;
let gateway: GatewayInstance;
let store: ReceiptStore;
let authorization: Ap2AuthorizationProvider;
let backendCalls = 0;
let backendFails = false;

const backend: BackendExecutor = {
  async call() {
    backendCalls += 1;
    if (backendFails) throw new CommerceError('BACKEND_ERROR', 'merchant backend unavailable');
    return { status: 200, body: { report: 'ok' }, headers: {}, durationMs: 1 };
  },
};

function rawConfig(): Record<string, unknown> {
  const issuers = (entries: Party['mandateIssuers']) =>
    entries.map((entry) => ({
      issuer: entry.issuer,
      audience: entry.audience,
      keys: entry.keys.map((key) => ({ kid: key.kid, jwk: key.jwk })),
    }));
  return {
    version: 1,
    merchant: { id: 'ap2-mpp-e2e', name: 'AP2 MPP E2E', publicBaseUrl: 'http://127.0.0.1:8080' },
    server: { port: 8080, host: '127.0.0.1', allowedOrigins: [] },
    storage: { receipts: { driver: 'sqlite', path: ':memory:' } },
    protocols: { http: { enabled: true }, mcp: { enabled: false, mountPath: '/mcp' } },
    resources: {
      [RESOURCE_ID]: {
        name: 'Market report',
        input: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
          additionalProperties: false,
        },
        backend: { type: 'http', method: 'GET', url: 'http://merchant.invalid/api/report' },
        pricing: { type: 'fixed', amount: AMOUNT, currency: CURRENCY },
        expose: ['http'],
        payments: ['mpp', 'x402'],
        authorization: { required: ['ap2'] },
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
        payTo: deployment.merchant.address,
        maxTimeoutSeconds: 120,
        facilitator: { mode: 'local', signerPrivateKey: deployment.facilitator.privateKey },
      },
      mpp: {
        enabled: true,
        network: NETWORK,
        rpcUrl: anvil.rpcUrl,
        asset: deployment.asset,
        assetName: deployment.assetName,
        assetVersion: deployment.assetVersion,
        recipient: deployment.merchant.address,
        realm: 'gateway.e2e',
        challengeSecret: 'ap2-mpp-e2e-challenge-secret'.padEnd(32, 'x'),
        facilitator: { mode: 'local', signerPrivateKey: deployment.facilitator.privateKey },
      },
    },
    authorization: {
      ap2: {
        enabled: true,
        specVersion: '0.2.0',
        mode: 'direct',
        trust: {
          mandateIssuers: issuers(parties.mandateIssuers),
          checkoutIssuers: issuers(parties.checkoutIssuers),
        },
        clockSkewSeconds: 60,
        // Generate a fresh P-256 key for receipt signing
        receipts: {
          enabled: true,
          signingKey: JSON.stringify(
            generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }),
          ),
        },
      },
    },
  };
}

async function balances() {
  return readBalances({
    rpcUrl: anvil.rpcUrl,
    asset: deployment.asset,
    buyer: deployment.buyer.address,
    merchant: deployment.merchant.address,
  });
}

// Use the terms from the rail's offer. AP2 matches non-address terms exactly
// and compares EVM addresses without regard to case. MPP publishes checksummed
// addresses. Give each checkout a distinct `jti` for its replay state.
async function mandate(rail: Rail = 'mpp'): Promise<string> {
  const payment = await offerOf(rail);
  const jwt = await signCheckoutJwt(
    parties.checkoutSigner,
    checkoutPayload({
      jti: `checkout_${crypto.randomUUID()}`,
      agent_commerce: {
        profile: AP2_CHECKOUT_PROFILE,
        resource_id: RESOURCE_ID,
        input_hash: computeInputHash(INPUT),
        amount: AMOUNT,
        currency: CURRENCY,
        payment_method: rail,
        destination: payment['destination'],
        network: payment['network'],
        asset: payment['asset'],
      },
    }),
  );
  return mintMandate(parties.mandateSigner, jwt);
}

function carrier(presentation: string): string {
  return Buffer.from(JSON.stringify({ method: 'ap2', payload: presentation }), 'utf8').toString(
    'base64url',
  );
}

interface Invocation {
  readonly statusCode: number;
  readonly headers: Record<string, unknown>;
  readonly body: Record<string, unknown>;
}

async function invoke(headers: Record<string, string> = {}): Promise<Invocation> {
  const res = await gateway.server.inject({
    method: 'POST',
    url: `/api/resources/${RESOURCE_ID}/invoke`,
    headers: { 'content-type': 'application/json', ...headers },
    payload: INPUT,
  });
  return { statusCode: res.statusCode, headers: res.headers, body: res.json() };
}

// Check the receipt signature and issuer against the discovery document
async function receiptClaims(answer: Invocation) {
  const receipt = answer.headers[AUTHORIZATION_RECEIPT_HEADER];
  const published = (
    await gateway.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' })
  ).json<{ authorization: { ap2: { receipts: { issuer: string; keys: JWK[] } } } }>().authorization
    .ap2.receipts;
  const { payload } = await jwtVerify(
    typeof receipt === 'string' ? receipt : '',
    createLocalJWKSet({ keys: published.keys }),
    { issuer: published.issuer },
  );
  return payload;
}

// Read the selected rail's terms from the unpaid response
async function offerOf(rail: Rail) {
  const offers = (await invoke()).body['offers'] as {
    provider: string;
    destination: string;
    network: string;
    asset: string;
    accepts: Record<string, unknown>[];
  }[];
  const offer = offers.find(({ provider }) => provider === rail);
  if (offer === undefined) throw new Error(`the 402 has no ${rail} offer`);
  return offer;
}

// Build a fresh proof in the selected rail's request header
async function paymentOver(rail: Rail): Promise<Record<string, string>> {
  if (rail === 'mpp') return { authorization: await freshCredential() };
  const accepts = (await offerOf('x402')).accepts[0] as Record<string, unknown>;
  const proof = await createPaymentProof({
    buyerPrivateKey: deployment.buyer.privateKey,
    accepts,
  });
  return { [PAYMENT_HEADER]: proof };
}

// Request an unpaid challenge and let the mppx client build the MPP credential
async function freshCredential(): Promise<string> {
  const challenged = await invoke();
  expect(challenged.statusCode).toBe(402);
  const challenge = Challenge.deserialize(String(challenged.headers['www-authenticate']));
  const client = clientCharge({
    account: privateKeyToAccount(deployment.buyer.privateKey),
    authorization: { name: deployment.assetName, version: deployment.assetVersion },
  });
  return String(
    await client.createCredential({ challenge: challenge as unknown as EvmChallenge, context: {} }),
  );
}

// Refused before settlement: no delivery and no balance change on chain
async function expectNothingSettled(
  headers: Record<string, string>,
  statusCode: number,
  code: string,
): Promise<void> {
  const before = await balances();
  const callsBefore = backendCalls;

  const refused = await invoke(headers);

  expect(refused.statusCode).toBe(statusCode);
  expect(refused.body['code']).toBe(code);
  expect(backendCalls).toBe(callsBefore);
  expect(await balances()).toEqual(before);
}

beforeAll(async () => {
  anvil = await startAnvil({ port: PORT, silent: true });
  deployment = await deployLocalChain({ rpcUrl: anvil.rpcUrl, buyerInitialBalance: '100.00' });
  parties = await createParties();

  const config = parseConfig(rawConfig(), process.env);
  const ap2 = config.authorization?.ap2;
  if (ap2 === undefined || !ap2.enabled) throw new Error('the fixture config must enable AP2');

  store = createSqliteReceiptStore({ path: ':memory:' });
  await store.init();
  authorization = createAp2AuthorizationProvider({ config: ap2, clock: fixedClock(), store });
  gateway = await createGateway({
    config,
    store,
    paymentProviders: await createConfiguredPaymentProviders(config.payments, NOOP_LOGGER),
    authorizationProviders: [authorization],
    protocolAdapters: [],
    backend,
  });
}, 180_000);

afterAll(async () => {
  await gateway?.close().catch(() => {});
  authorization?.close();
  await store?.close().catch(() => {});
  await anvil?.stop();
});

describe('AP2-gated purchase over MPP - real local chain', () => {
  it('1. the 402 carries both the MPP challenge and the mandate requirement', async () => {
    const challenged = await invoke();

    expect(challenged.statusCode).toBe(402);
    expect(challenged.headers['www-authenticate']).toMatch(/^Payment /);
    expect(challenged.body['authorization']).toEqual({
      required: [{ method: 'ap2', version: '0.2.0', profile: AP2_CHECKOUT_PROFILE }],
    });
    const payment = challenged.body['payment'] as Record<string, unknown>;
    expect(payment).toMatchObject({
      provider: 'mpp',
      destination: getAddress(deployment.merchant.address),
      network: NETWORK,
      asset: getAddress(deployment.asset),
    });
  });

  it('2. a valid MPP credential without a mandate settles nothing', async () => {
    await expectNothingSettled(
      { authorization: await freshCredential() },
      403,
      'AUTHORIZATION_REQUIRED',
    );
  });

  it.each([
    ['x402', 'mpp'],
    ['mpp', 'x402'],
  ] as const)(
    '3. a mandate approved for %s settles nothing over %s, then pays once on its own rail',
    async (approved, other) => {
      const presentation = carrier(await mandate(approved));

      await expectNothingSettled(
        { ...(await paymentOver(other)), [AUTHORIZATION_HEADER]: presentation },
        403,
        'AUTHORIZATION_INVALID',
      );

      const payment = await paymentOver(approved);
      const before = await balances();
      const delivered = await invoke({ ...payment, [AUTHORIZATION_HEADER]: presentation });

      expect(delivered.statusCode).toBe(200);
      const [receipt] = await store.listReceipts({ limit: 1 });
      expect(receipt?.payment?.provider).toBe(approved);
      await expectRealSettlement({
        rpcUrl: anvil.rpcUrl,
        asset: deployment.asset,
        buyer: deployment.buyer.address,
        merchant: deployment.merchant.address,
        before,
        after: await balances(),
        amountBaseUnits: 1_000_000n,
        txHash: receipt?.payment?.externalReference as string,
      });
    },
  );

  it('4. a mandate matching the MPP challenge settles on chain and delivers once', async () => {
    const credential = await freshCredential();
    const before = await balances();
    const callsBefore = backendCalls;

    const delivered = await invoke({
      authorization: credential,
      [AUTHORIZATION_HEADER]: carrier(await mandate()),
    });

    expect(delivered.statusCode).toBe(200);
    expect(backendCalls).toBe(callsBefore + 1);
    const [receipt] = await store.listReceipts({ limit: 1 });
    expect(receipt?.payment?.provider).toBe('mpp');
    expect(receipt?.authorization?.reference).toMatch(/^sha256:[\w-]+$/);
    // Match the signed order ID to the stored commerce receipt's transaction ID
    expect(await receiptClaims(delivered)).toMatchObject({
      status: 'Success',
      order_id: receipt?.transactionId,
    });
    expect(await receiptClaims(delivered)).not.toHaveProperty('agent_commerce');
    await expectRealSettlement({
      rpcUrl: anvil.rpcUrl,
      asset: deployment.asset,
      buyer: deployment.buyer.address,
      merchant: deployment.merchant.address,
      before,
      after: await balances(),
      amountBaseUnits: 1_000_000n, // 1.00 at 6 decimals
      txHash: receipt?.payment?.externalReference as string,
    });
  });

  it('5. the same mandate with a fresh MPP credential moves no second payment', async () => {
    const presentation = await mandate();
    const first = await invoke({
      authorization: await freshCredential(),
      [AUTHORIZATION_HEADER]: carrier(presentation),
    });
    expect(first.statusCode).toBe(200);

    // A new, valid credential: only the mandate is reused
    await expectNothingSettled(
      { authorization: await freshCredential(), [AUTHORIZATION_HEADER]: carrier(presentation) },
      409,
      'AUTHORIZATION_REPLAYED',
    );
  });

  it('6. a settlement whose backend fails gets an undelivered Success', async () => {
    const credential = await freshCredential();
    const presentation = await mandate();
    const before = await balances();
    backendFails = true;

    const failed = await invoke({
      authorization: credential,
      [AUTHORIZATION_HEADER]: carrier(presentation),
    }).finally(() => {
      backendFails = false;
    });

    expect(failed.statusCode).toBe(502);
    expect(failed.body['code']).toBe('BACKEND_ERROR');
    const [receipt] = await store.listReceipts({ limit: 1 });
    await expectRealSettlement({
      rpcUrl: anvil.rpcUrl,
      asset: deployment.asset,
      buyer: deployment.buyer.address,
      merchant: deployment.merchant.address,
      before,
      after: await balances(),
      amountBaseUnits: 1_000_000n,
      txHash: receipt?.payment?.externalReference as string,
    });
    expect(await receiptClaims(failed)).toMatchObject({
      status: 'Success',
      order_id: receipt?.transactionId,
      agent_commerce: { delivered: false },
    });
  });
});
