/**
 * Exercise AP2 mandate checks and payment outcomes through the gateway.
 *
 * The tests use the gateway's config loader and AP2 provider with a stub
 * backend and a payment provider that counts calls. Refused mandates must
 * stop before settlement. See `tests/e2e/authorization` for on-chain tests.
 *
 * These tests mint AP2 v0.2.0 Trusted Agent Provider mandates with local
 * fixtures.ts helpers. sdk-vectors.test.ts also checks mandates minted with
 * the reference SDK.
 *
 * The 2.10.0 snapshots capture the client responses for the same scenarios
 * over HTTP, MCP and A2A. Keep these responses stable with new options such
 * as Checkout Receipts disabled. If a response changes intentionally, update
 * the snapshot in the same commit and explain why.
 *
 * With Checkout Receipts enabled, check which outcomes carry a signed
 * receipt over HTTP, MCP and A2A and which receipts SQLite keeps.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalJWKSet, type JWK, jwtVerify } from 'jose';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAp2AuthorizationProvider } from '../../src/authorization/ap2';
import { AP2_CHECKOUT_PROFILE } from '../../src/authorization/ap2/constants';
import { computeInputHash } from '../../src/authorization/ap2/profile';
import { receiptReference } from '../../src/authorization/ap2/receipt-key';
import { type GatewayConfig, parseConfig } from '../../src/config';
import type {
  AdapterDescriptor,
  AuthorizationProvider,
  BackendExecutor,
  PaymentProvider,
  PaymentRequirement,
  PaymentResult,
  ReceiptStore,
} from '../../src/core';
import {
  AUTHORIZATION_HEADER,
  AUTHORIZATION_INPUT_FIELD,
  CommerceError,
  type Logger,
  PAYMENT_HEADER,
  PAYMENT_INPUT_FIELD,
} from '../../src/core';
import {
  AUTHORIZATION_RECEIPT_HEADER,
  AUTHORIZATION_RECEIPT_META_KEY,
} from '../../src/core/domain/wire';
import { createGateway, type GatewayInstance } from '../../src/gateway';
import { createA2aAdapter } from '../../src/protocols/a2a';
import { createMcpAdapter } from '../../src/protocols/mcp';
import { createSqliteReceiptStore } from '../../src/storage/receipts';
import { dumpTables } from '../fixtures/sqlite-dump';
import {
  checkoutPayload,
  createParties,
  fixedClock,
  type MandateOptions,
  mintMandate,
  NOW_SECONDS,
  type Party,
  sha256Base64url,
  signCheckoutJwt,
} from '../unit/authorization-ap2/fixtures';

process.env['NODE_ENV'] = 'test';

const RESOURCE_ID = 'market_report';
const INPUT = { city: 'Berlin' };
const MERCHANT = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const ASSET = '0x1111111111111111111111111111111111111111';
const NETWORK = 'eip155:31337';
const PROOF = 'x402-proof-1';
// A second offer in the same challenge, which this proof pays
const SECOND_PROOF = 'x402-proof-second-offer';
const SECOND_NETWORK = 'eip155:8453';
const SECOND_ASSET = '0x2222222222222222222222222222222222222222';

let parties: Party;
let config: GatewayConfig;
let inputHash: string;

let gateway: GatewayInstance | undefined;
let store: ReceiptStore | undefined;
let authorization: (AuthorizationProvider & { close(): void }) | undefined;

interface Counters {
  verify: number;
  settle: number;
  backend: number;
}
let counts: Counters;
// Simulate a merchant backend failure in the post-settlement cases
let backendFails = false;

// --- the rail ---------------------------------------------------------------

const descriptor: AdapterDescriptor = {
  name: 'x402',
  kind: 'payment',
  implementationVersion: '0.0.0-test',
  supportedSpec: 'x402/v2 scheme=exact family=eip155',
  capabilities: [],
  status: 'stable',
};

interface RailOptions {
  readonly verify?: () => Promise<PaymentResult>;
  readonly settle?: () => Promise<PaymentResult>;
}

// Counts calls and selects the proof's offer from two networks, as x402 does.
// The mandate must match the selected requirement's settlement coordinates.
function countingRail(options: RailOptions = {}): PaymentProvider {
  const settled: PaymentResult = {
    status: 'settled',
    provider: 'x402',
    amount: '0.01',
    currency: 'USDC',
    payer: '0xBUYER',
    payee: MERCHANT,
    network: NETWORK,
    externalReference: '0xtx',
  };
  return {
    name: 'x402',
    descriptor,
    async createRequirement(ctx): Promise<PaymentRequirement> {
      return {
        id: 'requirement-1',
        requestId: ctx.requestId,
        resourceId: ctx.resource.id,
        provider: 'x402',
        amount: ctx.amount,
        currency: ctx.currency,
        destination: MERCHANT,
        network: NETWORK,
        asset: ASSET,
        challenge: {
          provider: 'x402',
          version: '2',
          accepts: [
            { scheme: 'exact', network: NETWORK },
            { scheme: 'exact', network: SECOND_NETWORK },
          ],
        },
      };
    },
    async selectRequirement(ctx): Promise<PaymentRequirement> {
      return ctx.submission.payload === SECOND_PROOF
        ? { ...ctx.requirement, network: SECOND_NETWORK, asset: SECOND_ASSET }
        : ctx.requirement;
    },
    async verify() {
      counts.verify += 1;
      if (options.verify) return options.verify();
      return {
        status: 'verified',
        provider: 'x402',
        amount: '0.01',
        currency: 'USDC',
        payer: '0xBUYER',
        payee: MERCHANT,
        replayKey: `replay-${counts.verify}`,
      };
    },
    async settle() {
      counts.settle += 1;
      if (options.settle) return options.settle();
      return settled;
    },
    async health() {
      return { status: 'pass', checkedAt: '2026-01-01T00:00:00.000Z' };
    },
  };
}

const backend: BackendExecutor = {
  async call() {
    counts.backend += 1;
    if (backendFails) throw new CommerceError('BACKEND_ERROR', 'merchant backend unavailable');
    return { status: 200, body: { report: 'ok' }, headers: {}, durationMs: 1 };
  },
};

// --- config -----------------------------------------------------------------

function rawConfig(): Record<string, unknown> {
  const issuer = (entry: { issuer: string; audience: string; kid: string; jwk: unknown }) => ({
    issuer: entry.issuer,
    audience: entry.audience,
    keys: [{ kid: entry.kid, jwk: entry.jwk }],
  });
  return {
    version: 1,
    merchant: { id: 'conformance', name: 'Conformance', publicBaseUrl: 'http://127.0.0.1:8080' },
    server: { port: 8080, host: '127.0.0.1', allowedOrigins: [] },
    storage: { receipts: { driver: 'sqlite', path: ':memory:' } },
    protocols: {
      http: { enabled: true },
      mcp: { enabled: false, mountPath: '/mcp' },
    },
    resources: {
      [RESOURCE_ID]: {
        name: 'Market report',
        input: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
          // Closed: a reserved field that survived extraction would fail here
          additionalProperties: false,
        },
        backend: { type: 'http', method: 'GET', url: 'http://merchant.invalid/api/report' },
        pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
        expose: ['http'],
        payments: ['x402'],
        authorization: { required: ['ap2'] },
      },
    },
    payments: {
      x402: {
        enabled: true,
        network: NETWORK,
        rpcUrl: 'http://127.0.0.1:8545',
        asset: ASSET,
        assetName: 'MockUSDC',
        assetVersion: '2',
        assetDecimals: 6,
        payTo: MERCHANT,
        maxTimeoutSeconds: 120,
        // Never used: the rail below is a counting double, and no chain is
        // reached. It is here so the config is the one a real deployment writes.
        facilitator: { mode: 'local', signerPrivateKey: '0xKEY' },
      },
    },
    authorization: {
      ap2: {
        enabled: true,
        specVersion: '0.2.0',
        mode: 'direct',
        trust: {
          mandateIssuers: parties.mandateIssuers.map((entry) =>
            issuer({
              issuer: entry.issuer,
              audience: entry.audience,
              kid: entry.keys[0]?.kid ?? '',
              jwk: entry.keys[0]?.jwk,
            }),
          ),
          checkoutIssuers: parties.checkoutIssuers.map((entry) =>
            issuer({
              issuer: entry.issuer,
              audience: entry.audience,
              kid: entry.keys[0]?.kid ?? '',
              jwk: entry.keys[0]?.jwk,
            }),
          ),
        },
        clockSkewSeconds: 60,
        replay: { path: ':memory:' },
      },
    },
  };
}

// --- mandates ---------------------------------------------------------------

// The profile a correctly minted mandate carries for this exact purchase
function profile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    profile: AP2_CHECKOUT_PROFILE,
    resource_id: RESOURCE_ID,
    input_hash: inputHash,
    amount: '0.01',
    currency: 'USDC',
    payment_method: 'x402',
    destination: MERCHANT,
    network: NETWORK,
    asset: ASSET,
    ...overrides,
  };
}

interface MandateSpec {
  readonly profile?: Record<string, unknown>;
  readonly checkout?: Record<string, unknown>;
  readonly mandate?: MandateOptions;
  // Signs the mandate with a key nobody trusts
  readonly stranger?: boolean;
}

async function mandate(spec: MandateSpec = {}): Promise<string> {
  const jwt = await signCheckoutJwt(
    parties.checkoutSigner,
    checkoutPayload({ agent_commerce: profile(spec.profile), ...spec.checkout }),
  );
  return mintMandate(
    spec.stranger === true ? parties.stranger : parties.mandateSigner,
    jwt,
    spec.mandate ?? {},
  );
}

// Flip a decoded signature bit. Changing only unused base64url bits can
// leave the decoded signature unchanged.
function alterSignature(presentation: string): string {
  const [token, ...rest] = presentation.split('~');
  const [header, payload, signature] = (token as string).split('.');
  const bytes = Buffer.from(signature as string, 'base64url');
  bytes[0] = (bytes[0] as number) ^ 0x01;
  return [`${header}.${payload}.${bytes.toString('base64url')}`, ...rest].join('~');
}

function carrier(presentation: string): string {
  return Buffer.from(JSON.stringify({ method: 'ap2', payload: presentation }), 'utf8').toString(
    'base64url',
  );
}

// --- harness ----------------------------------------------------------------

type Ap2Provider = AuthorizationProvider & { close(): void };

async function startGateway(
  rail: PaymentProvider = countingRail(),
  // Wraps the real provider, for the cases that need one of its calls to fail
  wrap: (real: Ap2Provider) => AuthorizationProvider = (real) => real,
  // Pass a config that exposes the resource on MCP and A2A to mount both adapters
  surfaces?: GatewayConfig,
): Promise<GatewayInstance> {
  counts = { verify: 0, settle: 0, backend: 0 };
  store = createSqliteReceiptStore({ path: ':memory:' });
  await store.init();
  const active = surfaces ?? config;
  const ap2Config = active.authorization?.ap2;
  if (ap2Config === undefined || !ap2Config.enabled) {
    throw new Error('the fixture config must enable AP2');
  }
  authorization = createAp2AuthorizationProvider({ config: ap2Config, clock: fixedClock() });
  gateway = await createGateway({
    config: active,
    store,
    paymentProviders: [rail],
    authorizationProviders: [wrap(authorization)],
    protocolAdapters: surfaces !== undefined ? [createMcpAdapter(), createA2aAdapter()] : [],
    backend,
  });
  return gateway;
}

async function stopGateway(): Promise<void> {
  backendFails = false;
  await gateway?.close().catch(() => {});
  authorization?.close();
  await store?.close().catch(() => {});
  gateway = undefined;
  authorization = undefined;
  store = undefined;
}

interface Invocation {
  readonly statusCode: number;
  readonly body: Record<string, unknown>;
}

async function invoke(
  gw: GatewayInstance,
  options: { proof?: string; presentation?: string; input?: Record<string, unknown> } = {},
): Promise<Invocation> {
  const res = await gw.server.inject({
    method: 'POST',
    url: `/api/resources/${RESOURCE_ID}/invoke`,
    headers: {
      'content-type': 'application/json',
      ...(options.proof !== undefined ? { [PAYMENT_HEADER]: options.proof } : {}),
      ...(options.presentation !== undefined
        ? { [AUTHORIZATION_HEADER]: carrier(options.presentation) }
        : {}),
    },
    payload: options.input ?? INPUT,
  });
  return { statusCode: res.statusCode, body: res.json<Record<string, unknown>>() };
}

// A purchase with a real payment proof and whatever mandate the case supplies
async function purchase(presentation: string, gw = gateway): Promise<Invocation> {
  return invoke(gw as GatewayInstance, { proof: PROOF, presentation });
}

beforeAll(async () => {
  parties = await createParties();
  config = parseConfig(rawConfig(), process.env);
  inputHash = computeInputHash(INPUT);
});

afterEach(stopGateway);

describe('AP2 over x402: the purchase that works', () => {
  it('challenges, verifies, settles once, consumes, delivers once', async () => {
    const gw = await startGateway();

    const challenge = await invoke(gw);
    expect(challenge.statusCode).toBe(402);
    expect(challenge.body['authorization']).toEqual({
      required: [{ method: 'ap2', version: '0.2.0', profile: AP2_CHECKOUT_PROFILE }],
    });
    expect(counts.settle).toBe(0);

    const delivered = await purchase(await mandate());

    expect(delivered.statusCode).toBe(200);
    expect(counts).toEqual({ verify: 1, settle: 1, backend: 1 });
  });

  it('records the mandate as a digest and stores no part of the presentation', async () => {
    await startGateway();
    const presentation = await mandate();

    await purchase(presentation);

    const receipts = await (store as ReceiptStore).listReceipts({ limit: 10 });
    const receipt = receipts[0];
    expect(receipt?.authorization?.method).toBe('ap2');
    expect(receipt?.authorization?.reference).toMatch(/^sha256:[\w-]+$/);

    // Every segment of the presentation, not just the whole string: a stored
    // disclosure alone would still leak the buyer's purchase
    const persisted = JSON.stringify(receipts);
    for (const segment of presentation.split('~').filter((part) => part.length > 0)) {
      expect(persisted).not.toContain(segment);
    }
  });

  it('emits the authorization in the audit trail alongside the payment', async () => {
    await startGateway();

    await purchase(await mandate());

    const events = await (store as ReceiptStore).listEvents({ limit: 20 });
    const types = events.map((event) => event.type);
    expect(types).toContain('authorization.verified');
    expect(types).toContain('payment.settled');
    expect(types).toContain('resource.delivered');
  });
});

describe('AP2 over x402: mandates that must not settle', () => {
  // Every case here asserts the same thing: no money moved, nothing delivered.
  // The reason pins which check refused it, so a case cannot pass on an
  // earlier, unrelated failure.
  async function refuse(presentation: string, reason: string): Promise<void> {
    const gw = await startGateway();

    const result = await purchase(presentation, gw);

    expect(result.statusCode).toBe(403);
    expect(result.body['code']).toBe('AUTHORIZATION_INVALID');
    expect(result.body['details']).toEqual({ method: 'ap2', reason });
    expect(counts.settle).toBe(0);
    expect(counts.backend).toBe(0);
  }

  it('never lets a valid mandate stand in for a payment proof', async () => {
    // AP2 gates settlement and is not a rail: with no payment proof the
    // mandate is never checked, so it stays spendable
    const gw = await startGateway();
    const presentation = await mandate();

    const unpaid = await invoke(gw, { presentation });

    expect(unpaid.statusCode).toBe(402);
    expect(unpaid.body['code']).toBe('PAYMENT_REQUIRED');
    expect(counts).toEqual({ verify: 0, settle: 0, backend: 0 });
    expect((await purchase(presentation, gw)).statusCode).toBe(200);
  });

  it('refuses an altered mandate', async () => {
    await refuse(alterSignature(await mandate()), 'invalid_signature');
  });

  it('refuses an expired mandate', async () => {
    await refuse(
      await mandate({
        mandate: { payloadOverrides: { iat: NOW_SECONDS - 7200, exp: NOW_SECONDS - 3600 } },
      }),
      'expired',
    );
  });

  it('refuses a mandate from an untrusted issuer', async () => {
    await refuse(
      await mandate({ mandate: { payloadOverrides: { iss: 'https://evil.example' } } }),
      'untrusted_issuer',
    );
  });

  it('refuses a mandate that claims a trusted kid but was signed with another key', async () => {
    // The attack `kid` exists to stop: a trusted issuer, a trusted key id, and
    // a real signature from a key nobody trusts. Refused at the signature, so
    // `kid` selects the verifying key rather than labeling it.
    await refuse(
      await mandate({ stranger: true, mandate: { header: { kid: parties.mandateSigner.kid } } }),
      'invalid_signature',
    );
  });

  it('refuses a mandate naming a kid the issuer does not have', async () => {
    // Signed by the trusted key, so a "try every key" fallback would accept it
    await refuse(
      await mandate({ mandate: { header: { kid: 'rotated-out-2025' } } }),
      'unknown_key',
    );
  });

  it('refuses a mandate whose checkout_hash does not match the disclosed checkout', async () => {
    await refuse(
      await mandate({
        mandate: { mandateOverrides: { checkout_hash: await sha256Base64url('another-document') } },
      }),
      'checkout_binding_failed',
    );
  });

  it('refuses a mandate approved for a different resource', async () => {
    await refuse(await mandate({ profile: { resource_id: 'other_report' } }), 'purchase_mismatch');
  });

  it('refuses a mandate approved for different input', async () => {
    await refuse(
      await mandate({ profile: { input_hash: computeInputHash({ city: 'Paris' }) } }),
      'purchase_mismatch',
    );
  });

  it('refuses a mandate approved for a different amount', async () => {
    await refuse(await mandate({ profile: { amount: '500.00' } }), 'purchase_mismatch');
  });

  it('refuses a mandate approved in a different currency', async () => {
    await refuse(await mandate({ profile: { currency: 'EURC' } }), 'purchase_mismatch');
  });

  it('refuses a mandate approved for a different payment method', async () => {
    await refuse(await mandate({ profile: { payment_method: 'acp' } }), 'purchase_mismatch');
  });

  it('refuses a mandate approved for a different network', async () => {
    await refuse(await mandate({ profile: { network: 'eip155:8453' } }), 'purchase_mismatch');
  });

  it('refuses a mandate approved for a different asset', async () => {
    await refuse(
      await mandate({ profile: { asset: '0x2222222222222222222222222222222222222222' } }),
      'purchase_mismatch',
    );
  });

  it('binds a mandate to the offer it approved, not to every offer in the challenge', async () => {
    const gw = await startGateway();
    const second = await mandate({ profile: { network: SECOND_NETWORK, asset: SECOND_ASSET } });

    const otherOffer = await purchase(second, gw);

    expect(otherOffer.statusCode).toBe(403);
    expect(otherOffer.body['details']).toEqual({ method: 'ap2', reason: 'purchase_mismatch' });
    expect(counts.settle).toBe(0);

    const approvedOffer = await invoke(gw, { proof: SECOND_PROOF, presentation: second });

    expect(approvedOffer.statusCode).toBe(200);
    expect(counts.settle).toBe(1);
  });

  it('refuses a mandate silent about the chain the requirement names', async () => {
    // Fail closed both ways: a mandate that never mentioned a chain must not
    // unlock a settlement on one. `undefined` is dropped when the JWT is
    // serialized, so the mandate carries neither claim.
    await refuse(
      await mandate({ profile: { network: undefined, asset: undefined } }),
      'purchase_mismatch',
    );
  });

  it('refuses a replayed mandate as replayed, not as invalid', async () => {
    const gw = await startGateway();
    const presentation = await mandate();

    const first = await purchase(presentation, gw);
    const second = await purchase(presentation, gw);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(409);
    expect(second.body['code']).toBe('AUTHORIZATION_REPLAYED');
    // The first purchase settled; the replay did not
    expect(counts.settle).toBe(1);
    expect(counts.backend).toBe(1);
  });
});

describe('AP2 over x402: when settlement goes wrong', () => {
  it('reports a verifier outage as unavailable and retryable, never as a payment failure', async () => {
    const gw = await startGateway(countingRail(), (real) => ({
      ...real,
      // Our store is what broke, not the buyer's mandate
      async verifyAndReserve() {
        throw new CommerceError('AUTHORIZATION_PROVIDER_UNAVAILABLE', 'store down');
      },
    }));

    const result = await purchase(await mandate(), gw);

    expect(result.statusCode).toBe(503);
    expect(result.body['code']).toBe('AUTHORIZATION_PROVIDER_UNAVAILABLE');
    expect(result.body['retryable']).toBe(true);
    expect(counts.settle).toBe(0);
  });

  it('lets a corrected payment proof retry with the same still-valid mandate', async () => {
    let attempt = 0;
    const gw = await startGateway(
      countingRail({
        // First proof is rejected, the second verifies
        verify: async () => {
          attempt += 1;
          return attempt === 1
            ? {
                status: 'rejected',
                provider: 'x402',
                amount: '0.01',
                currency: 'USDC',
                rejectionReason: 'signature does not match payer',
              }
            : {
                status: 'verified',
                provider: 'x402',
                amount: '0.01',
                currency: 'USDC',
                replayKey: 'replay-2',
              };
        },
      }),
    );
    const presentation = await mandate();

    const rejected = await purchase(presentation, gw);
    expect(rejected.statusCode).toBe(402);
    expect(rejected.body['code']).toBe('PAYMENT_INVALID');

    const delivered = await purchase(presentation, gw);
    expect(delivered.statusCode).toBe(200);
    expect(counts.settle).toBe(1);
  });

  it('hands the mandate back when settlement is definitively refused', async () => {
    let attempt = 0;
    const gw = await startGateway(
      countingRail({
        settle: async () => {
          attempt += 1;
          return attempt === 1
            ? {
                status: 'rejected',
                provider: 'x402',
                amount: '0.01',
                currency: 'USDC',
                rejectionReason: 'insufficient balance',
              }
            : {
                status: 'settled',
                provider: 'x402',
                amount: '0.01',
                currency: 'USDC',
                externalReference: '0xtx',
              };
        },
      }),
    );
    const presentation = await mandate();

    const failed = await purchase(presentation, gw);
    expect(failed.statusCode).toBe(402);
    expect(failed.body['code']).toBe('PAYMENT_SETTLEMENT_FAILED');

    // The reservation was released, so the buyer's own mandate is still theirs
    const delivered = await purchase(presentation, gw);
    expect(delivered.statusCode).toBe(200);
    expect(counts.backend).toBe(1);
  });

  it('does not hand the mandate back when the facilitator drops the response', async () => {
    // The facilitator took the settlement and then lost the reply, so there is
    // no transaction hash. A missing hash must not read as a clean failure
    // that hands the mandate back.
    const gw = await startGateway(
      countingRail({
        settle: async () => {
          throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'socket hang up');
        },
      }),
    );
    const presentation = await mandate();

    const uncertain = await purchase(presentation, gw);
    expect(uncertain.statusCode).toBe(502);
    expect(uncertain.body['code']).toBe('PAYMENT_SETTLEMENT_FAILED');
    // No hash to hand over, but the buyer is still told not to pay again
    expect(uncertain.body['details']).toMatchObject({ settlementUncertain: true });
    expect(uncertain.body['details']).not.toHaveProperty('transactionHash');

    // A *different* payment authorization, so nothing here can be refused as
    // a payment replay: the rail issues a fresh replayKey per verify, and the
    // refusal is still the authorization one. The mandate is what is no
    // longer spendable.
    const retry = await invoke(gw, { proof: 'x402-proof-2', presentation });
    expect(retry.statusCode).toBe(409);
    expect(retry.body['code']).toBe('AUTHORIZATION_REPLAYED');
    expect(counts.backend).toBe(0);
  });

  it('does not hand the mandate back when a broadcast settlement was never confirmed', async () => {
    const gw = await startGateway(
      countingRail({
        settle: async () => {
          throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'confirmation timed out', {
            details: { transactionHash: '0xabc' },
          });
        },
      }),
    );
    const presentation = await mandate();

    const uncertain = await purchase(presentation, gw);
    expect(uncertain.statusCode).toBe(502);
    expect(uncertain.body['code']).toBe('PAYMENT_SETTLEMENT_FAILED');

    // The buyer's funds may already have moved, so the mandate is not reusable
    const retry = await purchase(presentation, gw);
    expect(retry.statusCode).toBe(409);
    expect(retry.body['code']).toBe('AUTHORIZATION_REPLAYED');
    expect(counts.backend).toBe(0);
  });
});

// --- 2.10.0 goldens -----------------------------------------------------------

const GOLDEN = './goldens/2.10.0';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const TIMESTAMP = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;

type Surface = 'http' | 'mcp' | 'a2a';

function surfacesConfig(): GatewayConfig {
  const raw = rawConfig();
  const resources = raw['resources'] as Record<string, Record<string, unknown>>;
  return parseConfig(
    {
      ...raw,
      protocols: {
        http: { enabled: true },
        mcp: { enabled: true, mountPath: '/mcp' },
        a2a: { enabled: true, mountPath: '/a2a' },
      },
      resources: { [RESOURCE_ID]: { ...resources[RESOURCE_ID], expose: ['http', 'mcp', 'a2a'] } },
    },
    process.env,
  );
}

// Check compact JSON before comparing parsed values, which discard formatting.
function compact(raw: string): unknown {
  const parsed: unknown = JSON.parse(raw);
  expect(JSON.stringify(parsed)).toBe(raw);
  return parsed;
}

// Capture one response. Keep HTTP headers except `date`, and send the proof
// and mandate in reserved input fields for MCP and A2A.
async function answer(
  gw: GatewayInstance,
  surface: Surface,
  options: { proof?: string; presentation?: string } = {},
): Promise<unknown> {
  if (surface === 'http') {
    const res = await gw.server.inject({
      method: 'POST',
      url: `/api/resources/${RESOURCE_ID}/invoke`,
      headers: {
        'content-type': 'application/json',
        ...(options.proof !== undefined ? { [PAYMENT_HEADER]: options.proof } : {}),
        ...(options.presentation !== undefined
          ? { [AUTHORIZATION_HEADER]: carrier(options.presentation) }
          : {}),
      },
      payload: INPUT,
    });
    const { date: _date, ...headers } = res.headers;
    return { status: res.statusCode, headers, body: compact(res.body) };
  }
  const input = {
    ...INPUT,
    ...(options.proof !== undefined ? { [PAYMENT_INPUT_FIELD]: options.proof } : {}),
    ...(options.presentation !== undefined
      ? { [AUTHORIZATION_INPUT_FIELD]: { method: 'ap2', payload: options.presentation } }
      : {}),
  };
  if (surface === 'mcp') {
    const res = await gw.server.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: RESOURCE_ID, arguments: input },
      },
    });
    // Extract the JSON from an SSE reply, skipping the optional space after `data:`
    const raw = res.body.startsWith('event:')
      ? (res.body.split('\n').find((line) => line.startsWith('data:')) ?? '').replace(
          /^data: ?/,
          '',
        )
      : res.body;
    return { status: res.statusCode, body: compact(raw) };
  }
  const res = await gw.server.inject({
    method: 'POST',
    url: '/a2a',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
    payload: JSON.stringify({
      jsonrpc: '2.0',
      id: 'golden',
      method: 'SendMessage',
      params: {
        message: {
          role: 'ROLE_USER',
          messageId: 'msg-golden',
          parts: [{ data: { resource: RESOURCE_ID, input }, mediaType: 'application/json' }],
        },
      },
    }),
  });
  return { status: res.statusCode, body: compact(res.body) };
}

const REJECTED: PaymentResult = {
  status: 'rejected',
  provider: 'x402',
  amount: '0.01',
  currency: 'USDC',
  rejectionReason: 'insufficient balance',
};

// Return `first` once, then return `then` on subsequent calls
function once(first: PaymentResult, then: PaymentResult): () => Promise<PaymentResult> {
  let used = false;
  return async () => {
    const result = used ? then : first;
    used = true;
    return result;
  };
}

interface GoldenCase {
  readonly rail?: () => PaymentProvider;
  readonly wrap?: (real: Ap2Provider) => AuthorizationProvider;
  readonly steps: (
    call: (options?: { proof?: string; presentation?: string }) => Promise<unknown>,
  ) => Promise<unknown[]>;
}

function refusal(presentation: () => Promise<string>): GoldenCase {
  return {
    steps: async (call) => [await call({ proof: PROOF, presentation: await presentation() })],
  };
}

function goldenCases(): Record<string, GoldenCase> {
  return {
    delivered: {
      steps: async (call) => [
        await call(),
        await call({ proof: PROOF, presentation: await mandate() }),
      ],
    },
    'mandate without a payment proof': {
      steps: async (call) => [await call({ presentation: await mandate() })],
    },
    'altered signature': refusal(async () => alterSignature(await mandate())),
    expired: refusal(() =>
      mandate({
        mandate: { payloadOverrides: { iat: NOW_SECONDS - 7200, exp: NOW_SECONDS - 3600 } },
      }),
    ),
    'untrusted issuer': refusal(() =>
      mandate({ mandate: { payloadOverrides: { iss: 'https://evil.example' } } }),
    ),
    'trusted kid, untrusted key': refusal(() =>
      mandate({ stranger: true, mandate: { header: { kid: parties.mandateSigner.kid } } }),
    ),
    'unknown kid': refusal(() => mandate({ mandate: { header: { kid: 'rotated-out-2025' } } })),
    'checkout_hash mismatch': refusal(async () =>
      mandate({
        mandate: { mandateOverrides: { checkout_hash: await sha256Base64url('another-document') } },
      }),
    ),
    'other resource': refusal(() => mandate({ profile: { resource_id: 'other_report' } })),
    'other input': refusal(() =>
      mandate({ profile: { input_hash: computeInputHash({ city: 'Paris' }) } }),
    ),
    'other amount': refusal(() => mandate({ profile: { amount: '500.00' } })),
    'other currency': refusal(() => mandate({ profile: { currency: 'EURC' } })),
    'other payment method': refusal(() => mandate({ profile: { payment_method: 'acp' } })),
    'other network': refusal(() => mandate({ profile: { network: 'eip155:8453' } })),
    'other asset': refusal(() => mandate({ profile: { asset: SECOND_ASSET } })),
    'silent about the chain': refusal(() =>
      mandate({ profile: { network: undefined, asset: undefined } }),
    ),
    'other offer, then its own offer': {
      steps: async (call) => {
        const second = await mandate({ profile: { network: SECOND_NETWORK, asset: SECOND_ASSET } });
        return [
          await call({ proof: PROOF, presentation: second }),
          await call({ proof: SECOND_PROOF, presentation: second }),
        ];
      },
    },
    replay: {
      steps: async (call) => {
        const presentation = await mandate();
        return [
          await call({ proof: PROOF, presentation }),
          await call({ proof: PROOF, presentation }),
        ];
      },
    },
    'verifier outage': {
      wrap: (real) => ({
        ...real,
        async verifyAndReserve() {
          throw new CommerceError('AUTHORIZATION_PROVIDER_UNAVAILABLE', 'store down');
        },
      }),
      steps: async (call) => [await call({ proof: PROOF, presentation: await mandate() })],
    },
    'rejected proof, then a valid one': {
      rail: () =>
        countingRail({
          verify: once(
            { ...REJECTED, rejectionReason: 'signature does not match payer' },
            {
              status: 'verified',
              provider: 'x402',
              amount: '0.01',
              currency: 'USDC',
              replayKey: 'replay-2',
            },
          ),
        }),
      steps: async (call) => {
        const presentation = await mandate();
        return [
          await call({ proof: PROOF, presentation }),
          await call({ proof: PROOF, presentation }),
        ];
      },
    },
    'settlement refused, then settled': {
      rail: () =>
        countingRail({
          settle: once(REJECTED, {
            status: 'settled',
            provider: 'x402',
            amount: '0.01',
            currency: 'USDC',
            externalReference: '0xtx',
          }),
        }),
      steps: async (call) => {
        const presentation = await mandate();
        return [
          await call({ proof: PROOF, presentation }),
          await call({ proof: PROOF, presentation }),
        ];
      },
    },
    'settlement response lost, then a new proof': {
      rail: () =>
        countingRail({
          settle: async () => {
            throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'socket hang up');
          },
        }),
      steps: async (call) => {
        const presentation = await mandate();
        return [
          await call({ proof: PROOF, presentation }),
          await call({ proof: 'x402-proof-2', presentation }),
        ];
      },
    },
    'settlement broadcast, never confirmed': {
      rail: () =>
        countingRail({
          settle: async () => {
            throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'confirmation timed out', {
              details: { transactionHash: '0xabc' },
            });
          },
        }),
      steps: async (call) => {
        const presentation = await mandate();
        return [
          await call({ proof: PROOF, presentation }),
          await call({ proof: PROOF, presentation }),
        ];
      },
    },
  };
}

describe('2.10.0 goldens: AP2 answers on HTTP, MCP and A2A', () => {
  it.each(['http', 'mcp', 'a2a'] as const)('%s', async (surface) => {
    const surfaces = surfacesConfig();
    const answers: Record<string, unknown[]> = {};
    for (const [name, golden] of Object.entries(goldenCases())) {
      // Start each case with an empty replay store
      const gw = await startGateway(golden.rail?.(), golden.wrap, surfaces);
      answers[name] = await golden.steps((options) => answer(gw, surface, options));
      await stopGateway();
    }
    const text = `${JSON.stringify(answers, null, 2)}\n`
      .replaceAll(UUID, '<uuid>')
      .replaceAll(TIMESTAMP, '<timestamp>');
    await expect(text).toMatchFileSnapshot(`${GOLDEN}/ap2-${surface}.json`);
  });
});

// --- Checkout Receipts ----------------------------------------------------------

const ADMIN_TOKEN = 'receipts-admin-token-0123456789abcdef';
const ISSUER = 'http://127.0.0.1:8080';
// The test rail returns a client retry key for this proof to allow redelivery
const RETRY_PROOF = 'x402-proof-with-retry-key';
const OPEN_RESOURCE = 'open_report';
// Generate the P-256 signing key when the suite loads
const RECEIPT_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
  format: 'jwk',
}) as { d: string };
const SIGNING_KEY = JSON.stringify(RECEIPT_KEY);

// Enable all three protocols and allow redelivery on the gated resource.
// Add an ungated resource and drop the legacy replay file so holds and
// receipts use the shared store.
function receiptsConfig(): GatewayConfig {
  const raw = rawConfig();
  const resources = raw['resources'] as Record<string, Record<string, unknown>>;
  const { authorization: _required, ...open } = resources[RESOURCE_ID] as Record<string, unknown>;
  const { replay: _replay, ...ap2 } = (raw['authorization'] as { ap2: Record<string, unknown> })
    .ap2;
  return parseConfig(
    {
      ...raw,
      server: { ...(raw['server'] as Record<string, unknown>), adminToken: ADMIN_TOKEN },
      protocols: {
        http: { enabled: true },
        mcp: { enabled: true, mountPath: '/mcp' },
        a2a: { enabled: true, mountPath: '/a2a' },
      },
      resources: {
        [RESOURCE_ID]: {
          ...resources[RESOURCE_ID],
          expose: ['http', 'mcp', 'a2a'],
          idempotency: { redelivery: { retentionHours: 24, required: false } },
        },
        [OPEN_RESOURCE]: open,
      },
      authorization: { ap2: { ...ap2, receipts: { enabled: true, signingKey: SIGNING_KEY } } },
    },
    process.env,
  );
}

async function startReceiptsGateway(
  options: {
    rail?: RailOptions;
    wrap?: (real: Ap2Provider) => AuthorizationProvider;
    path?: string;
  } = {},
): Promise<{ gw: GatewayInstance; logs: string[] }> {
  counts = { verify: 0, settle: 0, backend: 0 };
  const logs: string[] = [];
  const at = (obj: Record<string, unknown>, msg?: string): void => {
    logs.push(JSON.stringify({ obj, msg }));
  };
  const logger: Logger = { debug: at, info: at, warn: at, error: at, child: () => logger };
  const active = receiptsConfig();
  const ap2Config = active.authorization?.ap2;
  if (ap2Config === undefined || !ap2Config.enabled) throw new Error('AP2 must be enabled');
  store = createSqliteReceiptStore({ path: options.path ?? ':memory:' });
  await store.init();
  authorization = createAp2AuthorizationProvider({
    config: ap2Config,
    clock: fixedClock(),
    store,
    logger,
  });
  const rail: PaymentProvider = {
    ...countingRail(options.rail),
    retryKey: ({ submission }) => (submission.payload === RETRY_PROOF ? 'buyer-1' : undefined),
  };
  gateway = await createGateway({
    config: active,
    store,
    paymentProviders: [rail],
    authorizationProviders: [options.wrap?.(authorization) ?? authorization],
    protocolAdapters: [createMcpAdapter(), createA2aAdapter()],
    backend,
    logger,
  });
  return { gw: gateway, logs };
}

interface HttpAnswer {
  readonly status: number;
  readonly receipt: string | undefined;
  readonly body: Record<string, unknown>;
}

async function call(
  gw: GatewayInstance,
  options: { proof?: string; presentation?: string; carrier?: string; resource?: string } = {},
): Promise<HttpAnswer> {
  const authorizationCarrier =
    options.carrier ??
    (options.presentation !== undefined ? carrier(options.presentation) : undefined);
  const res = await gw.server.inject({
    method: 'POST',
    url: `/api/resources/${options.resource ?? RESOURCE_ID}/invoke`,
    headers: {
      'content-type': 'application/json',
      ...(options.proof !== undefined ? { [PAYMENT_HEADER]: options.proof } : {}),
      ...(authorizationCarrier !== undefined
        ? { [AUTHORIZATION_HEADER]: authorizationCarrier }
        : {}),
    },
    payload: INPUT,
  });
  const receipt = res.headers[AUTHORIZATION_RECEIPT_HEADER];
  return {
    status: res.statusCode,
    receipt: typeof receipt === 'string' ? receipt : undefined,
    body: res.json<Record<string, unknown>>(),
  };
}

// Verify the receipt with the key and issuer from this gateway's discovery document
async function claimsOf(gw: GatewayInstance, receipt: string | undefined) {
  const document = (
    await gw.server.inject({ method: 'GET', url: '/.well-known/agent-commerce' })
  ).json<{ authorization: { ap2: { receipts: { issuer: string; keys: JWK[] } } } }>().authorization
    .ap2.receipts;
  const { payload } = await jwtVerify(receipt ?? '', createLocalJWKSet({ keys: document.keys }), {
    issuer: document.issuer,
  });
  return payload;
}

const reference = (presentation: string) => receiptReference(presentation);
const storedReceipt = (presentation: string) =>
  (store as ReceiptStore).getAuthorizationReceipt?.(reference(presentation));
const holdOf = (presentation: string) =>
  (store as ReceiptStore).getAuthorizationHoldState?.(`sha256:${reference(presentation)}`);

async function transactionId(): Promise<string | undefined> {
  const [receipt] = await (store as ReceiptStore).listReceipts({ limit: 1 });
  return receipt?.transactionId;
}

async function resolveAttempt(
  gw: GatewayInstance,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const [attempt] = await (store as ReceiptStore).listPaymentAttempts();
  const res = await gw.server.inject({
    method: 'POST',
    url: `/api/payment-attempts/${attempt?.id}/resolve`,
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
    payload: JSON.stringify({ actor: 'ops@merchant', reason: 'checked the chain', ...body }),
  });
  expect(res.statusCode).toBe(200);
  return res.json<Record<string, unknown>>();
}

const expired = () =>
  mandate({ mandate: { payloadOverrides: { iat: NOW_SECONDS - 7200, exp: NOW_SECONDS - 3600 } } });

describe('Checkout Receipts through the gateway', () => {
  const outage = (real: Ap2Provider): AuthorizationProvider => ({
    ...real,
    async verifyAndReserve() {
      throw new CommerceError('AUTHORIZATION_PROVIDER_UNAVAILABLE', 'store down');
    },
  });

  // Send a fresh mandate in rows marked `mandated`. Only the ungated
  // resource settles in this matrix because it skips AP2 verification.
  it.each([
    ['a mandate without a payment proof', {}, {}, true, 402, 'PAYMENT_REQUIRED', 0],
    [
      'a refused payment proof',
      { rail: { verify: async () => REJECTED } },
      { proof: PROOF },
      true,
      402,
      'PAYMENT_INVALID',
      0,
    ],
    [
      'a malformed carrier',
      {},
      { proof: PROOF, carrier: 'not-a-carrier' },
      false,
      403,
      'AUTHORIZATION_INVALID',
      0,
    ],
    [
      'a mandate on a resource that requires none',
      {},
      { proof: PROOF, resource: OPEN_RESOURCE },
      true,
      200,
      undefined,
      1,
    ],
    ['a payment without a mandate', {}, { proof: PROOF }, false, 403, 'AUTHORIZATION_REQUIRED', 0],
    [
      'a verifier outage',
      { wrap: outage },
      { proof: PROOF },
      true,
      503,
      'AUTHORIZATION_PROVIDER_UNAVAILABLE',
      0,
    ],
  ] as const)(
    'carries no receipt for %s',
    async (_label, setup, request, mandated, status, code, settled) => {
      const { gw } = await startReceiptsGateway(setup);
      const presentation = await mandate();

      const answer = await call(gw, { ...request, ...(mandated ? { presentation } : {}) });

      expect(answer.status).toBe(status);
      expect(answer.body['code']).toBe(code);
      expect(answer.receipt).toBeUndefined();
      expect(await storedReceipt(presentation)).toBeUndefined();
      expect(await holdOf(presentation)).toBeUndefined();
      expect(counts.settle).toBe(settled);
    },
  );

  it('signs an Error receipt for an untrusted issuer and stores none', async () => {
    const { gw } = await startReceiptsGateway();
    const presentation = await mandate({
      mandate: { payloadOverrides: { iss: 'https://evil.example' } },
    });

    const refused = await call(gw, { proof: PROOF, presentation });

    expect(refused.status).toBe(403);
    expect(refused.body['details']).toMatchObject({ ap2Error: 'invalid_credential' });
    expect(await claimsOf(gw, refused.receipt)).toEqual({
      status: 'Error',
      iss: ISSUER,
      iat: NOW_SECONDS,
      reference: reference(presentation),
      error: 'invalid_credential',
      error_description: refused.body['message'],
    });
    expect(await storedReceipt(presentation)).toBeUndefined();
    expect(counts.settle).toBe(0);
  });

  it('stores an Error receipt once the signature verified, and repeats it for that mandate', async () => {
    const { gw } = await startReceiptsGateway();
    const presentation = await expired();

    const refused = await call(gw, { proof: PROOF, presentation });
    const again = await call(gw, { proof: 'x402-proof-2', presentation });

    expect(refused.status).toBe(403);
    expect(await claimsOf(gw, refused.receipt)).toMatchObject({
      status: 'Error',
      error: 'invalid_credential',
    });
    expect(await storedReceipt(presentation)).toMatchObject({
      status: 'error',
      error: 'invalid_credential',
      receipt: refused.receipt,
    });
    // Replaying the mandate returns the stored receipt and the same error details
    expect(again.receipt).toBe(refused.receipt);
    expect({ ...again.body, requestId: undefined }).toEqual({
      ...refused.body,
      requestId: undefined,
    });
    expect(await holdOf(presentation)).toBeUndefined();
    expect(counts.settle).toBe(0);
  });

  it('keeps no receipt for a refusal another request could pass', async () => {
    const { gw } = await startReceiptsGateway();
    const presentation = await mandate({ profile: { amount: '500.00' } });

    const refused = await call(gw, { proof: PROOF, presentation });

    expect(refused.status).toBe(403);
    expect(refused.body['details']).toMatchObject({ reason: 'purchase_mismatch' });
    expect(refused.body['details']).not.toHaveProperty('ap2Error');
    expect(refused.receipt).toBeUndefined();
    expect(await storedReceipt(presentation)).toBeUndefined();
    expect(await holdOf(presentation)).toBeUndefined();
  });

  it('signs Success on delivery and answers a second purchase with it', async () => {
    const { gw } = await startReceiptsGateway();
    const presentation = await mandate();

    const delivered = await call(gw, { proof: PROOF, presentation });
    const replayed = await call(gw, { proof: 'x402-proof-2', presentation });

    expect(delivered.status).toBe(200);
    const orderId = await transactionId();
    expect(await claimsOf(gw, delivered.receipt)).toEqual({
      status: 'Success',
      iss: ISSUER,
      iat: NOW_SECONDS,
      reference: reference(presentation),
      order_id: orderId,
    });
    expect(await storedReceipt(presentation)).toMatchObject({
      status: 'success',
      transactionId: orderId,
      receipt: delivered.receipt,
    });
    const [stored] = await (store as ReceiptStore).listReceipts({ limit: 1 });
    expect(stored?.authorization?.metadata).toMatchObject({ signedReceipt: delivered.receipt });
    expect(await holdOf(presentation)).toBe('consumed');

    expect(replayed.status).toBe(409);
    expect(replayed.body['code']).toBe('AUTHORIZATION_REPLAYED');
    expect(replayed.receipt).toBe(delivered.receipt);
    expect(counts).toMatchObject({ settle: 1, backend: 1 });
  });

  it('redelivers the original Success with the stored response', async () => {
    const { gw } = await startReceiptsGateway();
    const presentation = await mandate();

    const first = await call(gw, { proof: RETRY_PROOF, presentation });
    const again = await call(gw, { proof: RETRY_PROOF, presentation });

    expect(first.status).toBe(200);
    expect(await claimsOf(gw, first.receipt)).toMatchObject({ status: 'Success' });
    expect(again).toEqual(first);
    expect(counts).toMatchObject({ settle: 1, backend: 1 });
  });

  it('signs an undelivered Success when the backend fails after settlement', async () => {
    const { gw } = await startReceiptsGateway();
    const presentation = await mandate();
    backendFails = true;

    const failed = await call(gw, { proof: PROOF, presentation });

    expect(failed.status).toBe(502);
    expect(failed.body['code']).toBe('BACKEND_ERROR');
    const orderId = await transactionId();
    expect(await claimsOf(gw, failed.receipt)).toEqual({
      status: 'Success',
      iss: ISSUER,
      iat: NOW_SECONDS,
      reference: reference(presentation),
      order_id: orderId,
      agent_commerce: { delivered: false },
    });
    expect(await storedReceipt(presentation)).toMatchObject({
      status: 'success',
      receipt: failed.receipt,
    });
    const [stored] = await (store as ReceiptStore).listReceipts({ limit: 1 });
    expect(stored?.authorization?.metadata).toMatchObject({ signedReceipt: failed.receipt });
    expect(await holdOf(presentation)).toBe('consumed');
  });

  it('releases the mandate with no receipt when settlement is refused', async () => {
    const { gw } = await startReceiptsGateway({
      rail: {
        settle: once(REJECTED, { ...REJECTED, status: 'settled', externalReference: '0xtx' }),
      },
    });
    const presentation = await mandate();

    const refused = await call(gw, { proof: PROOF, presentation });

    expect(refused.status).toBe(402);
    expect(refused.receipt).toBeUndefined();
    expect(await storedReceipt(presentation)).toBeUndefined();
    expect(await holdOf(presentation)).toBe('released');

    const delivered = await call(gw, { proof: PROOF, presentation });
    expect(delivered.status).toBe(200);
    expect(await claimsOf(gw, delivered.receipt)).toMatchObject({ status: 'Success' });
  });

  describe('when settlement is uncertain', () => {
    const lostResponse: RailOptions = {
      settle: async () => {
        throw new CommerceError('PAYMENT_PROVIDER_UNAVAILABLE', 'socket hang up');
      },
    };

    it('signs nothing until resolve settles it, then answers with the undelivered Success', async () => {
      const { gw } = await startReceiptsGateway({ rail: lostResponse });
      const presentation = await mandate();

      const uncertain = await call(gw, { proof: PROOF, presentation });
      const held = await call(gw, { proof: 'x402-proof-2', presentation });

      expect(uncertain.status).toBe(502);
      expect(uncertain.receipt).toBeUndefined();
      expect(held.status).toBe(409);
      expect(held.body['code']).toBe('AUTHORIZATION_REPLAYED');
      expect(held.receipt).toBeUndefined();
      expect(await holdOf(presentation)).toBe('uncertain');
      expect(await storedReceipt(presentation)).toBeUndefined();

      const resolved = await resolveAttempt(gw, { status: 'settled', externalReference: '0xtx' });
      expect(resolved['hold']).toMatchObject({ hold: 'consumed', written: true });
      const record = await storedReceipt(presentation);
      expect(record?.status).toBe('success');
      expect(await claimsOf(gw, record?.receipt)).toMatchObject({
        status: 'Success',
        order_id: record?.transactionId,
        agent_commerce: { delivered: false },
      });

      const settleCalls = counts.settle;
      const answered = await call(gw, { proof: 'x402-proof-3', presentation });
      expect(answered.status).toBe(409);
      expect(answered.body['code']).toBe('AUTHORIZATION_REPLAYED');
      expect(answered.receipt).toBe(record?.receipt);
      expect(counts.settle).toBe(settleCalls);
      expect(counts.backend).toBe(0);
    });

    it('signs nothing when resolve rejects it, and frees the mandate', async () => {
      const { gw } = await startReceiptsGateway({ rail: lostResponse });
      const presentation = await mandate();
      await call(gw, { proof: PROOF, presentation });

      const resolved = await resolveAttempt(gw, { status: 'rejected', confirmExpired: true });

      expect(resolved['hold']).toMatchObject({ hold: 'released', written: true });
      expect(await holdOf(presentation)).toBe('released');
      expect(await storedReceipt(presentation)).toBeUndefined();
    });
  });

  it.each(['mcp', 'a2a'] as const)(
    'carries the delivered, refused and undelivered receipts on %s',
    async (surface) => {
      const { gw } = await startReceiptsGateway();
      const receiptOn = (raw: unknown): string | undefined => {
        const result = (raw as { body: { result?: Record<string, unknown> } }).body.result;
        const meta =
          surface === 'mcp'
            ? (result?.['_meta'] as Record<string, unknown> | undefined)
            : (result?.['task'] as { artifacts?: { metadata?: Record<string, unknown> }[] })
                ?.artifacts?.[0]?.metadata;
        return meta?.[AUTHORIZATION_RECEIPT_META_KEY] as string | undefined;
      };
      // Give each purchase a distinct checkout `jti` to avoid a replay refusal
      const delivered = await mandate({ checkout: { jti: 'checkout_delivered' } });
      const refused = await expired();
      const undelivered = await mandate({ checkout: { jti: 'checkout_undelivered' } });

      const onDelivery = receiptOn(
        await answer(gw, surface, { proof: PROOF, presentation: delivered }),
      );
      const onRefusal = receiptOn(
        await answer(gw, surface, { proof: PROOF, presentation: refused }),
      );
      backendFails = true;
      const onFailure = receiptOn(
        await answer(gw, surface, { proof: 'x402-proof-2', presentation: undelivered }),
      );

      expect(await claimsOf(gw, onDelivery)).toMatchObject({
        status: 'Success',
        reference: reference(delivered),
      });
      expect(await claimsOf(gw, onDelivery)).not.toHaveProperty('agent_commerce');
      expect(await claimsOf(gw, onRefusal)).toMatchObject({
        status: 'Error',
        error: 'invalid_credential',
        reference: reference(refused),
      });
      expect(await claimsOf(gw, onFailure)).toMatchObject({
        status: 'Success',
        reference: reference(undelivered),
        agent_commerce: { delivered: false },
      });
      for (const [presentation, receipt] of [
        [delivered, onDelivery],
        [refused, onRefusal],
        [undelivered, onFailure],
      ] as const) {
        expect((await storedReceipt(presentation))?.receipt).toBe(receipt);
      }
    },
  );

  it('keeps the signing key out of logs and every SQLite row', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ap2-receipts-'));
    try {
      const path = join(dir, 'receipts.db');
      const { gw, logs } = await startReceiptsGateway({ path });
      await call(gw, { proof: PROOF, presentation: await mandate() });
      await call(gw, { proof: 'x402-proof-2', presentation: await expired() });
      backendFails = true;
      await call(gw, {
        proof: 'x402-proof-3',
        presentation: await mandate({ checkout: { jti: 'checkout_undelivered' } }),
      });
      await stopGateway();

      const tables = dumpTables(path);
      // Confirm receipt storage ran before checking the rows and logs for the key
      expect(tables['authorization_receipts']).toHaveLength(3);
      for (const text of [JSON.stringify(tables), ...logs]) {
        expect(text).not.toContain(RECEIPT_KEY.d);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
