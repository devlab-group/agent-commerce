/**
 * Real HTTP gateway stack for MPP conformance tests.
 *
 * Uses the real MPP provider, real SQLite receipt store and a real loopback
 * HTTP socket. Only the x402 HTTP facilitator client is mocked, so tests run
 * without a chain while keeping every HTTP header, Problem Details body,
 * challenge HMAC, EIP-712 verification and replay check real.
 */
import { Challenge } from 'mppx';
import { Mppx } from 'mppx/client';
import { charge as clientCharge } from 'mppx/evm/client';
import type { LocalAccount } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { vi } from 'vitest';
import type { GatewayConfig } from '../../../../src/config';
import type {
  AuthorizationProvider,
  BackendExecutor,
  Clock,
  PaymentProvider,
  ReceiptStore,
} from '../../../../src/core';
import { createGateway, type GatewayInstance } from '../../../../src/gateway';
import {
  createMppPaymentProvider,
  type MppProviderOptions,
} from '../../../../src/payments/mpp/provider';
import { createX402PaymentProvider } from '../../../../src/payments/x402/provider';
import { createSqliteReceiptStore } from '../../../../src/storage/receipts';

process.env['NODE_ENV'] = 'test';

export const SETTLED_TX = `0x${'ab'.repeat(32)}` as const;
export const BASE_SEPOLIA_NETWORK = 'eip155:84532' as const;
export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
export const CHALLENGE_SECRET = 'mpp-conformance-secret-0123456789abcdef';
export const DEFAULT_REPORT = { report: 'paid' };

const mockedFacilitator = vi.hoisted(() => ({
  verify: vi.fn(),
  settle: vi.fn(),
}));

export const facilitator = mockedFacilitator;

vi.mock('@x402/core/http', () => ({
  FacilitatorResponseError: class extends Error {},
  HTTPFacilitatorClient: class {
    verify(...args: unknown[]) {
      return mockedFacilitator.verify(...args);
    }
    settle(...args: unknown[]) {
      return mockedFacilitator.settle(...args);
    }
  },
}));

export function resetFacilitator(): void {
  facilitator.verify.mockReset().mockResolvedValue({ isValid: true });
  facilitator.settle.mockReset().mockResolvedValue({
    success: true,
    transaction: SETTLED_TX,
    network: BASE_SEPOLIA_NETWORK,
  });
}

export interface MutableClock extends Clock {
  advance(ms: number): void;
  set(ms: number): void;
}

export function createClock(startMs = Date.now()): MutableClock {
  let current = startMs;
  return {
    now: () => new Date(current),
    nowIso: () => new Date(current).toISOString(),
    monotonicMs: () => current,
    advance(ms: number) {
      current += ms;
    },
    set(ms: number) {
      current = ms;
    },
  };
}

export interface MppStackOptions {
  readonly realm?: string;
  readonly challengeTtlSeconds?: number;
  readonly paymentFlow?: 'upfront' | 'authorization';
  readonly includeX402?: boolean;
  readonly railOrder?: readonly ('x402' | 'mpp')[];
  readonly authorizationProviders?: readonly AuthorizationProvider[];
  readonly requireAp2?: boolean;
  readonly backend?: BackendExecutor;
  readonly clock?: MutableClock;
  readonly store?: ReceiptStore;
}

export interface MppStack {
  readonly url: string;
  readonly gateway: GatewayInstance;
  readonly store: ReceiptStore;
  readonly clock: MutableClock;
  readonly recipient: `0x${string}`;
  readonly buyer: LocalAccount;
  readonly secondBuyer: LocalAccount;
  readonly backendCalls: unknown[];
  readonly close: () => Promise<void>;
}

export async function mintCredential(
  wwwAuthenticate: string,
  account: LocalAccount,
): Promise<string> {
  const challenge = Challenge.deserialize(wwwAuthenticate);
  const method = clientCharge({ account });
  const mppx = Mppx.create({ methods: [method], polyfill: false });
  return mppx.createCredential(
    new Response(null, {
      status: 402,
      headers: { 'www-authenticate': Challenge.serialize(challenge) },
    }),
  );
}

export function alterCredential(
  serialized: string,
  mutate: (decoded: {
    challenge: Record<string, unknown>;
    payload: Record<string, unknown>;
    source?: unknown;
    [key: string]: unknown;
  }) => void,
): string {
  const [, encoded = ''] = serialized.split(/\s+/, 2);
  const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
    challenge: Record<string, unknown>;
    payload: Record<string, unknown>;
    source?: unknown;
    [key: string]: unknown;
  };
  mutate(parsed);
  return `Payment ${Buffer.from(JSON.stringify(parsed), 'utf8').toString('base64url')}`;
}

export function decodeBase64UrlJson(value: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
}

export function requireHeader(response: Response, name: string): string {
  const value = response.headers.get(name);
  if (value === null) throw new Error(`Expected response header "${name}"`);
  return value;
}

export async function startMppStack(options: MppStackOptions = {}): Promise<MppStack> {
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  const buyer = privateKeyToAccount(generatePrivateKey());
  const secondBuyer = privateKeyToAccount(generatePrivateKey());
  const clock = options.clock ?? createClock();
  const store = options.store ?? createSqliteReceiptStore({ path: ':memory:', clock });
  if (options.store === undefined) await store.init();
  const backendCalls: unknown[] = [];
  const backend: BackendExecutor = options.backend ?? {
    async call(_resource, input) {
      backendCalls.push(input);
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: DEFAULT_REPORT,
        durationMs: 1,
      };
    },
  };

  const railOrder = options.railOrder ?? (options.includeX402 ? ['x402', 'mpp'] : ['mpp']);
  const realm = options.realm ?? '127.0.0.1';

  const mppOptions: MppProviderOptions = {
    network: BASE_SEPOLIA_NETWORK,
    rpcUrl: 'http://127.0.0.1:8545',
    asset: BASE_SEPOLIA_USDC,
    assetName: 'USDC',
    assetVersion: '2',
    recipient,
    realm,
    challengeSecret: CHALLENGE_SECRET,
    facilitator: { mode: 'remote', url: 'https://facilitator.invalid', auth: { type: 'none' } },
    clock,
    ...(options.challengeTtlSeconds !== undefined
      ? { challengeTtlSeconds: options.challengeTtlSeconds }
      : {}),
    ...(options.paymentFlow !== undefined ? { paymentFlow: options.paymentFlow } : {}),
  };

  const paymentProviders: PaymentProvider[] = [];
  if (options.includeX402 || railOrder.includes('x402')) {
    paymentProviders.push(
      createX402PaymentProvider({
        network: BASE_SEPOLIA_NETWORK,
        rpcUrl: 'http://127.0.0.1:8545',
        asset: BASE_SEPOLIA_USDC,
        assetName: 'USDC',
        assetVersion: '2',
        assetDecimals: 6,
        payTo: recipient,
        facilitator: { mode: 'remote', url: 'https://facilitator.invalid', auth: { type: 'none' } },
        clock,
      }),
    );
  }
  paymentProviders.push(createMppPaymentProvider(mppOptions));

  const config: GatewayConfig = {
    version: 1,
    merchant: { id: 'mpp-conformance', name: 'MPP Conformance', publicBaseUrl: `http://${realm}` },
    server: { port: 0, host: '127.0.0.1', allowedOrigins: [] },
    storage: { receipts: { driver: 'sqlite', path: ':memory:' } },
    protocols: {
      http: { enabled: true },
      mcp: { enabled: false, mountPath: '/mcp' },
      a2a: { enabled: false, mountPath: '/a2a' },
      acp: { enabled: false, mountPath: '/acp' },
    },
    payments: {},
    resources: [
      {
        id: 'market_report',
        name: 'Market Report',
        description: 'Paid MPP report',
        inputSchema: { type: 'object', additionalProperties: true },
        handler: { type: 'http', method: 'POST', url: 'http://127.0.0.1:1/report' },
        pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
        exposedVia: ['http'],
        paymentMethods: [...railOrder],
        ...(options.requireAp2 ? { authorization: { required: ['ap2'] } } : {}),
      },
    ],
  };

  const gateway = await createGateway({
    config,
    store,
    backend,
    protocolAdapters: [],
    paymentProviders,
    ...(options.authorizationProviders !== undefined
      ? { authorizationProviders: options.authorizationProviders }
      : {}),
    clock,
  });
  const { url } = await gateway.listen();

  return {
    url,
    gateway,
    store,
    clock,
    recipient,
    buyer,
    secondBuyer,
    backendCalls,
    async close() {
      await gateway.close();
      if (options.store === undefined) await store.close();
    },
  };
}
