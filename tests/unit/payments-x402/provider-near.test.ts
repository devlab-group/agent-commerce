/**
 * Tests NEAR offers, delegate validation, settlement classification and RPC
 * readiness, with the remote facilitator mocked at the SDK HTTP client.
 */
import { KeyPair } from '@near-js/crypto';
import { x402Client } from '@x402/core/client';
import type { PaymentRequired, SupportedResponse } from '@x402/core/types';
import { ExactNearScheme } from '@x402/near/exact/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CommerceError,
  CommerceResource,
  PaymentContext,
  PaymentRequirement,
  PaymentSubmission,
} from '../../../src/core';
import { isCommerceError, NOOP_LOGGER } from '../../../src/core';
import {
  createX402PaymentProvider,
  type X402MultiOfferProviderOptions,
} from '../../../src/payments/x402/provider';
import { computeNearReplayKey } from '../../../src/payments/x402/replay-key';
import { expectStoredLocator, locatorOf } from '../../fixtures/x402/locator';
import { buildSignedDelegate } from '../../fixtures/x402/near-delegate';

const verifyMock = vi.fn();
const settleMock = vi.fn();
const getSupportedMock = vi.fn();

vi.mock('@x402/core/http', () => ({
  FacilitatorResponseError: class extends Error {},
  HTTPFacilitatorClient: class {
    verify(...args: unknown[]) {
      return verifyMock(...args);
    }
    settle(...args: unknown[]) {
      return settleMock(...args);
    }
    getSupported() {
      return getSupportedMock();
    }
  },
}));

const NETWORK = 'near:testnet';
const USDC = '3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af';
const PAY_TO = 'merchant.testnet';
const BUYER = 'buyer.testnet';
const RPC_URL = 'https://near-testnet.example';
const TX_HASH = 'FGgDFXFA3UCj533aWRMtV6iL3kVzLmgJKNt22HK9A7Z5';

const RESOURCE: CommerceResource = {
  id: 'demo.report',
  name: 'Demo report',
  handler: { type: 'http', method: 'GET', url: 'http://merchant.invalid/api/report' },
  pricing: { type: 'fixed', amount: '0.01', currency: 'USD' },
  exposedVia: ['http'],
  paymentMethods: ['x402'],
};

const paymentContext = (currency = 'USD'): PaymentContext => ({
  requestId: 'req-1',
  resource: RESOURCE,
  amount: '0.01',
  currency,
  requestedAt: new Date().toISOString(),
});

const supported = (network: `${string}:${string}` = NETWORK): SupportedResponse => ({
  kinds: [{ x402Version: 2, scheme: 'exact', network }],
  extensions: [],
  signers: { 'near:*': ['relayer.testnet'] },
});

function makeProvider(overrides: Partial<X402MultiOfferProviderOptions> = {}) {
  return createX402PaymentProvider({
    offers: [{ network: NETWORK, rpcUrl: RPC_URL, asset: USDC, assetDecimals: 6, payTo: PAY_TO }],
    facilitator: { mode: 'remote', url: 'https://facilitator.example', auth: { type: 'none' } },
    ...overrides,
  });
}

async function paidRequest(
  provider: ReturnType<typeof makeProvider>,
  delegate: Parameters<typeof buildSignedDelegate>[0] = {},
  currency?: string,
) {
  const requirement = await provider.createRequirement(paymentContext(currency));
  const accepted = requirement.challenge.accepts[0] as Record<string, unknown>;
  const keyPair = delegate.keyPair ?? KeyPair.fromRandom('ed25519');
  const { signedDelegateAction } = await buildSignedDelegate({
    senderId: BUYER,
    ftReceiver: PAY_TO,
    ...delegate,
    keyPair,
  });
  const submission = {
    method: 'x402' as const,
    payload: Buffer.from(
      JSON.stringify({ x402Version: 2, accepted, payload: { signedDelegateAction } }),
    ).toString('base64'),
  };
  return {
    keyPair,
    context: { requestId: 'req-1', resource: RESOURCE, requirement, submission },
  };
}

const unavailable = (err: unknown): err is CommerceError =>
  isCommerceError(err) && err.code === 'PAYMENT_PROVIDER_UNAVAILABLE';

beforeEach(() => {
  vi.resetAllMocks();
  getSupportedMock.mockResolvedValue(supported());
});

describe('a NEAR offer', () => {
  it('carries no scheme-specific extra and names the family', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    expect(requirement.challenge.accepts[0]).toMatchObject({
      scheme: 'exact',
      network: NETWORK,
      asset: USDC,
      payTo: PAY_TO,
      amount: '10000',
      extra: {},
    });
    expect(provider.descriptor.supportedSpec).toContain('family=near');
    expect(provider.descriptor.capabilities).toContain('exact-near');
  });

  it.each<[string, Partial<X402MultiOfferProviderOptions['offers'][number]>, RegExp]>([
    ['a payee that is not an account ID', { payTo: 'Merchant.testnet' }, /payTo.*NEAR account ID/],
    ['an EVM transfer method', { assetTransferMethod: 'permit2' }, /EVM networks only/],
  ])('refuses %s at construction', (_label, change, message) => {
    expect(() =>
      makeProvider({
        offers: [
          {
            network: NETWORK,
            rpcUrl: RPC_URL,
            asset: USDC,
            assetDecimals: 6,
            payTo: PAY_TO,
            ...change,
          },
        ],
      }),
    ).toThrow(message);
  });

  // The NEAR facilitator refuses every payment under any other timeout
  it.each([0, -1, 1.5])('refuses maxTimeoutSeconds %s', (maxTimeoutSeconds) => {
    expect(() => makeProvider({ maxTimeoutSeconds })).toThrow(/maxTimeoutSeconds/);
  });

  it('refuses the in-process facilitator', () => {
    expect(() =>
      makeProvider({ facilitator: { mode: 'local', signerPrivateKey: `0x${'11'.repeat(32)}` } }),
    ).toThrow(/serves the local Anvil chain/);
  });
});

describe('verify()', () => {
  it('passes a delegate for the offered transfer on, keyed by sender, key and nonce', async () => {
    const provider = makeProvider();
    const { context, keyPair } = await paidRequest(provider);
    verifyMock.mockResolvedValueOnce({ isValid: true, payer: BUYER });

    expect(await provider.verify(context)).toMatchObject({
      status: 'verified',
      payer: BUYER,
      payee: PAY_TO,
      amount: '0.01',
      network: NETWORK,
      asset: USDC,
      replayKey: computeNearReplayKey({
        network: NETWORK,
        senderId: BUYER,
        publicKey: keyPair.getPublicKey().toString(),
        nonce: 5n,
      }),
    });
  });

  it.each<[string, Parameters<typeof buildSignedDelegate>[0], string]>([
    [
      'another recipient',
      { ftReceiver: 'attacker.testnet' },
      'invalid_exact_near_payload_recipient_mismatch',
    ],
    [
      'another token',
      { receiverId: 'usdt.testnet' },
      'invalid_exact_near_payload_token_contract_mismatch',
    ],
    ['another amount', { amount: '9999' }, 'invalid_exact_near_payload_amount_mismatch'],
    ['no deposit', { deposit: 0n }, 'invalid_exact_near_payload_attached_deposit'],
  ])(
    'refuses a delegate for %s before the facilitator sees it',
    async (_label, delegate, reason) => {
      const provider = makeProvider();
      const { context } = await paidRequest(provider, delegate);
      expect((await provider.verify(context)).rejectionReason).toBe(reason);
      expect(verifyMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    'invalid_exact_near_access_key_lookup_failed',
    'invalid_exact_near_current_block_height_unavailable',
    'unexpected_verify_error',
  ])('treats %s, the facilitator failing to read the chain, as no verdict', async (reason) => {
    const provider = makeProvider();
    const { context } = await paidRequest(provider);
    verifyMock.mockResolvedValueOnce({ isValid: false, invalidReason: reason });
    await expect(provider.verify(context)).rejects.toSatisfy(unavailable);
  });

  it('records a refusal the facilitator found in the payment', async () => {
    const provider = makeProvider();
    const { context } = await paidRequest(provider);
    verifyMock.mockResolvedValueOnce({
      isValid: false,
      invalidReason: 'invalid_exact_near_payload_delegate_action_nonce_already_used',
    });
    expect((await provider.verify(context)).rejectionReason).toBe(
      'invalid_exact_near_payload_delegate_action_nonce_already_used',
    );
  });
});

describe('the NEAR locator', () => {
  it('locates the delegate and names each relayer /supported lists, once', async () => {
    getSupportedMock.mockResolvedValue({
      ...supported(),
      signers: {
        [NETWORK]: ['relayer.testnet', 'relayer2.testnet'],
        'near:*': ['relayer.testnet'],
      },
    });
    const provider = makeProvider();
    const { context, keyPair } = await paidRequest(provider);
    verifyMock.mockResolvedValueOnce({ isValid: true, payer: BUYER });

    const locator = locatorOf(await provider.verify(context));

    expect(locator).toStrictEqual({
      v: 1,
      network: NETWORK,
      senderId: BUYER,
      publicKey: keyPair.getPublicKey().toString(),
      nonce: '5',
      maxBlockHeight: '1060',
      asset: USDC,
      receiver: PAY_TO,
      amount: '10000',
      relayers: ['relayer.testnet', 'relayer2.testnet'],
    });
    await expectStoredLocator(locator, 'near');
  });

  it('reads /supported once per snapshot, and again after a failed read', async () => {
    getSupportedMock.mockRejectedValueOnce(new Error('facilitator down'));
    verifyMock.mockResolvedValue({ isValid: true, payer: BUYER });
    const provider = makeProvider();
    const relayersOf = async () =>
      locatorOf(await provider.verify((await paidRequest(provider)).context))['relayers'];

    expect(await relayersOf()).toBeUndefined();
    expect(await relayersOf()).toEqual(['relayer.testnet']);
    expect(await relayersOf()).toEqual(['relayer.testnet']);
    expect(getSupportedMock).toHaveBeenCalledTimes(2);
  });

  it('still verifies when /supported fails, recording no relayer and warning', async () => {
    getSupportedMock.mockRejectedValue(new Error('facilitator down'));
    const warn = vi.fn();
    const provider = makeProvider({ logger: { ...NOOP_LOGGER, warn } });
    const { context } = await paidRequest(provider);
    verifyMock.mockResolvedValueOnce({ isValid: true, payer: BUYER });

    const verification = await provider.verify(context);

    expect(verification.status).toBe('verified');
    expect(locatorOf(verification)).not.toHaveProperty('relayers');
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/did not answer \/supported; the NEAR locator names no relayer/),
    );
  });

  it('returns the verdict within the grace period when /supported hangs, naming no relayer', async () => {
    getSupportedMock.mockReturnValue(new Promise(() => {}));
    const warn = vi.fn();
    const provider = makeProvider({ logger: { ...NOOP_LOGGER, warn } });
    const { context } = await paidRequest(provider);
    verifyMock.mockResolvedValueOnce({ isValid: true, payer: BUYER });
    // verify() imports the NEAR module on first use, and that load would wait on a faked timer
    await import('../../../src/payments/x402/near');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = provider.verify(context);
      await vi.advanceTimersByTimeAsync(1_000);
      const verification = await pending;

      expect(verification.status).toBe('verified');
      expect(locatorOf(verification)).not.toHaveProperty('relayers');
      expect(warn).toHaveBeenCalledWith(
        { graceMs: 1_000 },
        expect.stringMatching(/\/supported is slow; the NEAR locator names no relayer/),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('settle()', () => {
  async function settleWith(response: Record<string, unknown>, currency?: string) {
    const provider = makeProvider();
    const { context } = await paidRequest(provider, {}, currency);
    verifyMock.mockResolvedValueOnce({ isValid: true, payer: BUYER });
    const verification = await provider.verify(context);
    settleMock.mockResolvedValueOnce({ network: NETWORK, ...response });
    return provider.settle({ ...context, verification });
  }

  it('settles with the outer transaction hash once the inner transfer succeeded', async () => {
    await expect(
      settleWith({ success: true, transaction: TX_HASH, payer: BUYER }),
    ).resolves.toMatchObject({
      status: 'settled',
      externalReference: TX_HASH,
      payer: BUYER,
      metadata: { amountBaseUnits: '10000' },
    });
  });

  // A USD price settles in the network's USDC; the receipt names the token
  it('records the token it settles, and the price in another currency as the quote', async () => {
    const settled = await settleWith({ success: true, transaction: TX_HASH, payer: BUYER });
    expect(settled).toMatchObject({
      currency: 'USDC',
      metadata: { quote: { amount: '0.01', currency: 'USD' } },
    });

    const inToken = await settleWith({ success: true, transaction: TX_HASH, payer: BUYER }, 'USDC');
    expect(inToken.currency).toBe('USDC');
    expect(inToken.metadata).not.toHaveProperty('quote');
  });

  it.each<[string, Record<string, unknown>]>([
    [
      'a throw after the delegate may have been submitted',
      { success: false, transaction: '', errorReason: 'settlement_failed' },
    ],
    [
      'a settlement already in flight',
      { success: false, transaction: '', errorReason: 'duplicate_settlement' },
    ],
    [
      'a failure naming a transaction with a reason other than a failed transfer',
      {
        success: false,
        transaction: TX_HASH,
        errorReason: 'invalid_exact_near_balance_check_failed',
      },
    ],
    // The spec leaves a failure's reason to the facilitator, with an empty
    // transaction even after a submission
    [
      "a reason outside the SDK's pre-submission vocabulary",
      { success: false, transaction: '', errorReason: 'relayer_rpc_timeout' },
    ],
    ['a failure without a reason', { success: false, transaction: '' }],
    ['a success without a NEAR hash', { success: true, transaction: `0x${'ab'.repeat(32)}` }],
    [
      'a success on another network',
      { success: true, transaction: TX_HASH, network: 'near:mainnet' },
    ],
  ])('leaves the outcome unknown for %s', async (_label, response) => {
    await expect(settleWith(response)).rejects.toSatisfy(
      (err: unknown) => unavailable(err) && err.details?.['settlementNotSubmitted'] === undefined,
    );
  });

  // The SDK reports these reasons before submitting, so the buyer can retry
  // with the same access-key nonce
  it.each([
    'invalid_exact_near_balance_check_failed',
    'invalid_exact_near_access_key_lookup_failed',
    'invalid_exact_near_no_relayer_configured',
  ])('reports %s from charge() as not submitted', async (errorReason) => {
    const provider = makeProvider();
    const { context } = await paidRequest(provider, {});
    verifyMock.mockResolvedValueOnce({ isValid: true, payer: BUYER });
    const verification = await provider.verify(context);
    settleMock.mockResolvedValueOnce({
      network: NETWORK,
      success: false,
      transaction: '',
      errorReason,
    });

    const charged = await provider.charge?.({ ...context, verification });

    expect(charged).toEqual({
      status: 'not-submitted',
      reason: errorReason,
      cause: expect.any(Error),
    });
    // Check that the cause carries the same code and details as the legacy `settle` error
    expect((charged as { cause: unknown }).cause).toMatchObject({
      code: 'PAYMENT_PROVIDER_UNAVAILABLE',
      details: { settlementNotSubmitted: true, reason: errorReason },
    });
  });

  it.each([
    'invalid_exact_near_balance_check_failed',
    'invalid_exact_near_access_key_lookup_failed',
    'invalid_exact_near_no_relayer_configured',
  ])('reports %s at settle as no verdict with nothing submitted', async (errorReason) => {
    await expect(settleWith({ success: false, transaction: '', errorReason })).rejects.toSatisfy(
      (err: unknown) =>
        unavailable(err) &&
        err.details?.['settlementNotSubmitted'] === true &&
        err.details['reason'] === errorReason,
    );
  });

  it.each<[string, Record<string, unknown>]>([
    [
      'an inner transfer that failed on chain',
      { success: false, transaction: TX_HASH, errorReason: 'settlement_failed' },
    ],
    [
      'a refusal before submission',
      { success: false, transaction: '', errorReason: 'insufficient_funds' },
    ],
    [
      'a delegate whose window passed before submission',
      {
        success: false,
        transaction: '',
        errorReason: 'invalid_exact_near_payload_delegate_action_expired',
      },
    ],
    [
      "the SDK's fallback for a failed check at settle",
      { success: false, transaction: '', errorReason: 'verification_failed' },
    ],
  ])('records a rejection for %s', async (_label, response) => {
    const rejected = await settleWith(response);
    expect(rejected).toMatchObject({
      status: 'rejected',
      rejectionReason: response['errorReason'],
    });
    // The failed outer transaction, which the relayer paid for
    expect(rejected.externalReference).toBe(response['transaction'] || undefined);
  });
});

describe('health()', () => {
  const rpc = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      const { method, params } = JSON.parse(init.body) as {
        method: string;
        params: Record<string, unknown>;
      };
      const answer = rpc(method, params) as { result?: unknown; error?: unknown };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...answer }));
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const view = (value: unknown) => ({
    result: { result: [...Buffer.from(JSON.stringify(value))], logs: [], block_height: 1 },
  });

  // A healthy testnet RPC; `change` overrides single answers
  function chain(change: Record<string, unknown> = {}) {
    rpc.mockImplementation((method: string, params: Record<string, unknown>) => {
      const answers: Record<string, unknown> = {
        status: { result: { chain_id: 'testnet' } },
        view_account: { result: { code_hash: '5tvUMpoLY7fpqRUMBDtEvDWrPmWRHsCV8kcvb5nx8Byp' } },
        ft_metadata: view({ spec: 'ft-1.0.0', decimals: 6 }),
        storage_balance_of: view({ total: '1250000000000000000000', available: '0' }),
        ...change,
      };
      if (method === 'status') return answers['status'];
      const key = (params['method_name'] ?? params['request_type']) as string;
      return answers[key];
    });
  }

  it('passes for the named chain, a token with the configured decimals and a registered payee', async () => {
    chain();
    const health = await makeProvider().health();
    expect(health.status).toBe('pass');
    expect(health.detail).toContain(`storage for ${PAY_TO}`);
  });

  it('passes for a token without NEP-145 storage management', async () => {
    chain({
      storage_balance_of: {
        error: { cause: { info: { vm_error: '{"MethodResolveError":"MethodNotFound"}' } } },
      },
    });
    expect((await makeProvider().health()).status).toBe('pass');
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    [
      'an RPC serving another chain',
      { status: { result: { chain_id: 'mainnet' } } },
      /serves chain mainnet, expected testnet/,
    ],
    [
      'a token account without code',
      { view_account: { result: { code_hash: '11111111111111111111111111111111' } } },
      /No contract code/,
    ],
    [
      'a token with other decimals',
      { ft_metadata: view({ decimals: 24 }) },
      /has 24 decimals, configured 6/,
    ],
    ['an unregistered payee', { storage_balance_of: view(null) }, /no storage registered/],
  ])('fails for %s', async (_label, change, detail) => {
    chain(change);
    const health = await makeProvider().health();
    expect(health.status).toBe('fail');
    expect(health.detail).toMatch(detail);
  });

  it('fails for a facilitator that does not list the network', async () => {
    chain();
    getSupportedMock.mockResolvedValue(supported('near:mainnet'));
    const health = await makeProvider().health();
    expect(health.status).toBe('fail');
    expect(health.detail).toMatch(/does not advertise/);
  });
});

describe('payment-identifier on a NEAR offer', () => {
  const ID = 'purchase-0123456789abcdef';
  const KEY = 'payment-identifier';
  const STORING: CommerceResource = {
    ...RESOURCE,
    idempotency: { redelivery: { retentionHours: 24, required: false } },
  };
  const challenge = (provider: ReturnType<typeof makeProvider>) =>
    provider.createRequirement({ ...paymentContext(), resource: STORING });
  const verifyAs = (
    provider: ReturnType<typeof makeProvider>,
    requirement: PaymentRequirement,
    submission: PaymentSubmission,
  ) => provider.verify({ requestId: 'req-1', resource: STORING, requirement, submission });

  // Add info to the extension echoed by the SDK's NEAR client. Sign the fixture delegate
  // offline; the default signer would fetch the access-key nonce and block height from RPC.
  async function sdkProof(
    requirement: PaymentRequirement,
    info: Record<string, unknown>,
  ): Promise<PaymentSubmission> {
    const { signedDelegateAction } = await buildSignedDelegate({
      senderId: BUYER,
      ftReceiver: PAY_TO,
    });
    const client = new x402Client();
    client.register(
      NETWORK,
      new ExactNearScheme({ createSignedDelegateAction: async () => signedDelegateAction }),
    );
    client.setSpendControls(false);
    client.onBeforePaymentCreation(async ({ paymentRequired }) => {
      const extensions = paymentRequired.extensions as Record<string, { info: object }>;
      Object.assign((extensions[KEY] as { info: object }).info, info);
    });
    const envelope = structuredClone(requirement.challenge.envelope) as unknown as PaymentRequired;
    const signed = await client.createPaymentPayload(envelope);
    return { method: 'x402', payload: Buffer.from(JSON.stringify(signed)).toString('base64') };
  }

  it('declares the extension on a resource that stores responses', async () => {
    const requirement = await challenge(makeProvider());

    expect(requirement.challenge.envelope).toMatchObject({
      extensions: { [KEY]: { info: { required: false } } },
    });
  });

  it('extracts the SDK proof ID and verifies with the delegate sender as payer, excluding the extension from the facilitator call', async () => {
    const provider = makeProvider();
    const requirement = await challenge(provider);
    const submission = await sdkProof(requirement, { id: ID });
    // Derive the payer from the signed delegate when the facilitator omits it
    verifyMock.mockResolvedValueOnce({ isValid: true });

    const key = provider.retryKey?.({ resource: STORING, submission });
    const result = await verifyAs(provider, requirement, submission);

    expect(key).toBe(ID);
    expect(result).toMatchObject({ status: 'verified', payer: BUYER });
    expect(verifyMock).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(verifyMock.mock.calls[0]);
    expect(sent).not.toContain(ID);
    expect(sent).not.toContain(KEY);
  });

  it('rejects a changed required flag before calling the facilitator', async () => {
    const provider = makeProvider();
    const requirement = await challenge(provider);
    const submission = await sdkProof(requirement, { required: true, id: ID });

    const result = await verifyAs(provider, requirement, submission);

    expect(result).toMatchObject({
      status: 'rejected',
      rejectionReason: 'extension_echo_mismatch',
      replayKey: expect.any(String),
    });
    expect(verifyMock).not.toHaveBeenCalled();
  });
});

describe('Bazaar metadata on an HTTP challenge with a NEAR offer', () => {
  // Subtract the 1280-byte NEAR proof reserve from 8192, then undo base64 sizing
  const LIMIT = 6912;
  const LIMIT_JSON_BYTES = (LIMIT / 4) * 3;

  async function challenge(pad: string): Promise<{ extensions?: unknown }> {
    const requirement = await makeProvider({
      resourceBazaar: { [RESOURCE.id]: { http: { info: { pad }, schema: {} } } },
    }).createRequirement({ ...paymentContext(), protocol: 'http' });
    return requirement.challenge.envelope as { extensions?: unknown };
  }

  it('keeps it only while 1280 bytes of an 8192-byte header stay free', async () => {
    const unpadded = Buffer.byteLength(JSON.stringify(await challenge('')));
    const pad = 'p'.repeat(LIMIT_JSON_BYTES - unpadded);

    const atLimit = await challenge(pad);
    const over = await challenge(`${pad}p`);

    expect(Buffer.from(JSON.stringify(atLimit)).toString('base64')).toHaveLength(LIMIT);
    expect(atLimit.extensions).toEqual({ bazaar: { info: { pad }, schema: {} } });
    expect(over).not.toHaveProperty('extensions');
  });
});
