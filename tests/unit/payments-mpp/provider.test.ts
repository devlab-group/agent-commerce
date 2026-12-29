import { PERMIT2_ADDRESS } from '@x402/evm';
import { Challenge, Credential, Method } from 'mppx';
import { Methods, Types } from 'mppx/evm';
import { charge as clientCharge } from 'mppx/evm/client';
import { keccak256, type LocalAccount, stringToBytes } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Clock,
  type CommerceResource,
  isCommerceError,
  type PaymentProvider,
  type PaymentRequirement,
  type PaymentResult,
} from '../../../src/core';
import { createExecutionPipeline } from '../../../src/core/execution/pipeline';
import { CHALLENGE_CLAIM_METADATA_KEY } from '../../../src/core/execution/pipeline/challenge-claim';
import { createResourceRegistry } from '../../../src/core/execution/registry';
import {
  createMppPaymentProvider,
  createMppProviderWithSettlement,
  type MppProviderOptions,
} from '../../../src/payments/mpp/provider';
import { createX402PaymentProvider } from '../../../src/payments/x402/provider';
import { computeReplayKey } from '../../../src/payments/x402/replay-key';
import { expectStoredLocator, locatorOf } from '../../fixtures/x402/locator';
import {
  createCapturingLogger,
  createFakeBackendExecutor,
  createFakeClock,
  createFakeIdGenerator,
  createFakeStore,
  makeResource,
} from '../core/execution/helpers';

// Keep the x402 provider real and replace only its HTTP facilitator client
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

// Keep mppx validation real while exposing whether local verification tries to broadcast
vi.mock('mppx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('mppx')>();
  return {
    ...actual,
    Method: { ...actual.Method, broadcastCredential: vi.fn(actual.Method.broadcastCredential) },
  };
});

const ASSET = '0x1111111111111111111111111111111111111111' as const;
const OTHER_ASSET = '0x2222222222222222222222222222222222222222' as const;
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
const AUTHORIZATION = { name: 'MockUSDC', version: '2' };
const SECRET = 's'.repeat(32);
const recipient = privateKeyToAccount(generatePrivateKey()).address;
const buyer = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());

// The provider returns the generic challenge type; the client wants the EVM one
type EvmChallenge = Parameters<ReturnType<typeof clientCharge>['createCredential']>[0]['challenge'];

interface ChargeRequest {
  readonly amount: string;
  readonly currency: `0x${string}`;
  readonly recipient: `0x${string}`;
  readonly methodDetails: { readonly chainId: number; readonly permit2Address?: string };
}

function movableClock(start = Date.now()): Clock & { advance(ms: number): void } {
  let now = start;
  return {
    now: () => new Date(now),
    nowIso: () => new Date(now).toISOString(),
    monotonicMs: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

function x402Settlement(payTo = recipient, asset: `0x${string}` = ASSET): PaymentProvider {
  return createX402PaymentProvider({
    network: 'eip155:31337',
    rpcUrl: 'http://127.0.0.1:19321', // not contacted because the HTTP client is mocked
    asset,
    assetName: AUTHORIZATION.name,
    assetVersion: AUTHORIZATION.version,
    assetDecimals: 6,
    payTo,
    facilitator: { mode: 'remote', url: 'https://facilitator.example.com', auth: { type: 'none' } },
  });
}

const BASE_OPTIONS = {
  network: 'eip155:31337',
  recipient,
  asset: ASSET,
  assetName: AUTHORIZATION.name,
  assetVersion: AUTHORIZATION.version,
  realm: 'gateway.test',
  challengeSecret: SECRET,
} as const;

function makeProvider(overrides: Partial<MppProviderOptions> = {}): PaymentProvider {
  return createMppPaymentProvider({
    ...BASE_OPTIONS,
    rpcUrl: 'http://127.0.0.1:19321', // not contacted because the HTTP client is mocked
    facilitator: { mode: 'remote', url: 'https://facilitator.example.com', auth: { type: 'none' } },
    ...overrides,
  });
}

function withSettlement(settlement: PaymentProvider): PaymentProvider {
  return createMppProviderWithSettlement(BASE_OPTIONS, settlement);
}

function paidResource(id = 'market_report', amount = '0.01'): CommerceResource {
  return makeResource({
    id,
    pricing: { type: 'fixed', amount, currency: 'USDC' },
    paymentMethods: ['mpp'],
  });
}

function requirementFor(
  provider: PaymentProvider,
  resource = paidResource(),
  amount = '0.01',
  currency = 'USDC',
  contentDigest?: string,
): Promise<PaymentRequirement> {
  return provider.createRequirement({
    requestId: 'req-1',
    resource,
    amount,
    currency,
    requestedAt: new Date().toISOString(),
    ...(contentDigest !== undefined ? { metadata: { contentDigest } } : {}),
  });
}

function issuedChallenge(requirement: PaymentRequirement): Challenge.Challenge {
  return requirement.challenge.accepts[0] as Challenge.Challenge;
}

// The external happy path: a credential exactly as the mppx buyer client makes it
async function clientCredential(
  requirement: PaymentRequirement,
  account: LocalAccount = buyer,
): Promise<string> {
  const client = clientCharge({ account, authorization: AUTHORIZATION });
  return String(
    await client.createCredential({
      challenge: issuedChallenge(requirement) as EvmChallenge,
      context: {},
    }),
  );
}

// A correctly signed credential whose terms can be altered, for cases the mppx
// client never produces
async function signedCredential(
  challenge: Challenge.Challenge,
  patch: Partial<Record<'to' | 'value' | 'validAfter' | 'validBefore' | 'nonce', string>> = {},
  options: { readonly signer?: LocalAccount; readonly source?: string } = {},
): Promise<string> {
  const request = challenge.request as unknown as ChargeRequest;
  const message = {
    from: buyer.address,
    to: request.recipient as string,
    value: request.amount,
    validAfter: '0',
    validBefore: String(Math.floor(new Date(challenge.expires ?? 0).getTime() / 1000)),
    nonce: Types.challengeHash(challenge),
    ...patch,
  };
  const signature = await (options.signer ?? buyer).signTypedData({
    domain: Types.authorizationDomain({
      authorization: AUTHORIZATION,
      chainId: request.methodDetails.chainId,
      currency: request.currency,
    }),
    types: Types.authorizationTypes,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: message.from,
      to: message.to as `0x${string}`,
      value: BigInt(message.value),
      validAfter: BigInt(message.validAfter),
      validBefore: BigInt(message.validBefore),
      nonce: message.nonce as `0x${string}`,
    },
  });
  return Credential.serialize(
    Credential.from({
      challenge,
      payload: { type: 'authorization', ...message, signature },
      ...(options.source !== undefined ? { source: options.source } : {}),
    }),
  );
}

// Re-serializes a genuine credential with one part changed and nothing re-signed
function altered(
  serialized: string,
  change: (credential: {
    challenge: Challenge.Challenge;
    payload: Record<string, unknown>;
  }) => void,
): string {
  const credential = Credential.deserialize(serialized) as unknown as {
    challenge: Challenge.Challenge;
    payload: Record<string, unknown>;
  };
  const copy = structuredClone(credential);
  change(copy);
  return Credential.serialize(Credential.from(copy));
}

async function verifyWith(
  provider: PaymentProvider,
  requirement: PaymentRequirement,
  payload: string,
  resource = paidResource(),
) {
  return provider.verify({
    requestId: 'req-1',
    resource,
    requirement,
    submission: { method: 'mpp', payload },
  });
}

beforeEach(() => {
  // verify() ends with the facilitator's read-only check; it passes unless a test says otherwise
  facilitator.verify.mockReset().mockResolvedValue({ isValid: true });
  facilitator.settle.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createMppPaymentProvider', () => {
  // Reported as MPP errors, not as the x402 errors the settlement provider
  // would raise for some of the same values
  it.each([
    ['a recipient that is not an address', { recipient: '0xnope' as `0x${string}` }],
    ['an asset that is not an address', { asset: '0x1234' as `0x${string}` }],
    ['a challenge secret with length below 32', { challengeSecret: 'short' }],
    ['a multi-line realm', { realm: 'gateway.test\r\nX-Evil: 1' }],
    ['a realm with a control character', { realm: 'gateway.test\x00' }],
    [
      'a realm with a character above U+00FF',
      { realm: `gateway.test${String.fromCodePoint(0x100)}` },
    ],
    ['a TTL that is not a positive whole number', { challengeTtlSeconds: 0 }],
    ['an asset without its EIP-712 domain name', { assetName: '' }],
    ['an unsupported network', { network: 'eip155:1' }],
  ])('refuses %s at construction', (_label, overrides) => {
    expect(() => makeProvider(overrides)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID', message: expect.stringMatching(/^MPP /) }),
    );
  });

  it('accepts a realm with a tab and Latin-1 text, which a challenge header can carry', async () => {
    const realm = `caf${String.fromCodePoint(0xe9)}\tgateway${String.fromCodePoint(0xff)}`;
    const requirement = await requirementFor(makeProvider({ realm }));
    const header = requirement.challenge.envelope?.['wwwAuthenticate'];

    expect(issuedChallenge(requirement).realm).toBe(realm);
    expect(Challenge.deserialize(String(header)).realm).toBe(realm);
  });

  it('refuses Base mainnet without allowMainnet when every other term is valid', () => {
    const mainnet = {
      network: 'eip155:8453',
      rpcUrl: 'https://base.example',
      asset: BASE_USDC,
      assetName: 'USD Coin',
      allowUnauthenticatedFacilitator: true,
    };
    expect(() => makeProvider(mainnet)).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        details: { path: 'payments.x402.allowMainnet' },
      }),
    );
    expect(() => makeProvider({ ...mainnet, allowMainnet: true })).not.toThrow();
  });

  it('refuses a settlement provider that is not x402', () => {
    expect(() => withSettlement({ ...x402Settlement(), name: 'mpp' })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});

describe('MPP createRequirement', () => {
  it('issues a challenge this gateway can later prove it issued, priced in base units', async () => {
    const clock = movableClock(Date.parse('2026-09-23T12:00:00.000Z'));
    const requirement = await requirementFor(makeProvider({ clock }));
    const challenge = issuedChallenge(requirement);
    const request = challenge.request as unknown as ChargeRequest & {
      methodDetails: { credentialTypes: string[] };
    };

    expect(Challenge.verify(challenge, { secretKey: SECRET })).toBe(true);
    expect(challenge).toMatchObject({ method: 'evm', intent: 'charge', realm: 'gateway.test' });
    expect(challenge.meta).toEqual({ resource: 'market_report', _mpp_nonce: 'req-1' });
    expect(request.amount).toBe('10000');
    expect(request.recipient).toBe(recipient);
    expect(request.currency).toBe(ASSET);
    expect(request.methodDetails).toMatchObject({
      chainId: 31337,
      credentialTypes: ['authorization'],
    });
    expect(requirement).toMatchObject({
      provider: 'mpp',
      amount: '0.01',
      destination: recipient,
      network: 'eip155:31337',
      asset: ASSET,
      expiresAt: '2026-09-23T12:05:00.000Z',
    });
  });

  it.each([
    ['more precision than USDC has', '0.0000001', 'PAYMENT_INVALID'],
    ['zero', '0', 'PAYMENT_INVALID'],
    ['scientific notation', '1e-2', 'PAYMENT_INVALID'],
    ['a negative amount', '-0.01', 'PAYMENT_INVALID'],
  ])('refuses %s', async (_label, amount, code) => {
    await expect(requirementFor(makeProvider(), paidResource(), amount)).rejects.toSatisfy(
      (error: unknown) => isCommerceError(error) && error.code === code,
    );
  });

  it.each<[string, number, Partial<MppProviderOptions>]>([
    [
      'eip155:84532',
      84532,
      { rpcUrl: 'https://sepolia.base.example', asset: BASE_SEPOLIA_USDC, assetName: 'USDC' },
    ],
    [
      'eip155:8453',
      8453,
      {
        rpcUrl: 'https://base.example',
        asset: BASE_USDC,
        assetName: 'USD Coin',
        allowMainnet: true,
        allowUnauthenticatedFacilitator: true,
      },
    ],
  ])(
    'issues the challenge for %s with the canonical Permit2 address',
    async (network, chainId, overrides) => {
      const requirement = await requirementFor(makeProvider({ network, ...overrides }));
      const request = issuedChallenge(requirement).request as unknown as ChargeRequest;
      expect(requirement.network).toBe(network);
      expect(request.methodDetails).toMatchObject({ chainId, permit2Address: PERMIT2_ADDRESS });
    },
  );

  function withExtra(r: PaymentRequirement, patch: Record<string, unknown>): PaymentRequirement {
    const accepted = r.challenge.accepts[0] as Record<string, unknown>;
    const extra = { ...(accepted['extra'] as Record<string, unknown>), ...patch };
    return { ...r, challenge: { ...r.challenge, accepts: [{ ...accepted, extra }] } };
  }

  it.each<[string, (r: PaymentRequirement) => PaymentRequirement]>([
    ['on another network', (r) => ({ ...r, network: 'eip155:8453' })],
    ['in another asset', (r) => ({ ...r, asset: OTHER_ASSET })],
    ['paying another recipient', (r) => ({ ...r, destination: stranger.address })],
    ['with another EIP-712 name', (r) => withExtra(r, { name: 'USD Coin' })],
    ['with another EIP-712 version', (r) => withExtra(r, { version: '1' })],
  ])('refuses an x402 settlement provider %s', async (_label, change) => {
    const base = x402Settlement();
    const provider = withSettlement({
      ...base,
      createRequirement: async (context) => change(await base.createRequirement(context)),
    });
    await expect(requirementFor(provider)).rejects.toSatisfy(
      (error: unknown) =>
        isCommerceError(error) &&
        error.code === 'CONFIG_INVALID' &&
        error.message.startsWith('MPP settlement provider must use the same'),
    );
  });

  it.each([
    ['upfront by default', {}, false],
    ['authorization for the rail', { paymentFlow: 'authorization' }, true],
    [
      'a per-resource authorization override',
      { resourcePaymentFlows: { market_report: 'authorization' } },
      true,
    ],
    [
      'a per-resource upfront override of an authorization rail',
      { paymentFlow: 'authorization', resourcePaymentFlows: { market_report: 'upfront' } },
      false,
    ],
    [
      "another resource's override",
      { resourcePaymentFlows: { other_report: 'authorization' } },
      false,
    ],
  ] as const)(
    'asks the pipeline to settle after the backend under %s',
    async (_label, flow, expected) => {
      const requirement = await requirementFor(makeProvider(flow));
      // No reuse marker: a challenge's credential is single-use, even unsettled
      expect(requirement.metadata).toEqual({ settleAfterBackend: expected });
      expect(requirement.paymentFlow).toBe(expected ? 'authorization' : 'upfront');
    },
  );

  it('gives distinct challenge ids to two requests issued at the same timestamp', async () => {
    const provider = makeProvider();
    const resource = paidResource();
    const requestedAt = new Date().toISOString();
    const first = await provider.createRequirement({
      requestId: 'req-a',
      resource,
      amount: '0.01',
      currency: 'USDC',
      requestedAt,
    });
    const second = await provider.createRequirement({
      requestId: 'req-b',
      resource,
      amount: '0.01',
      currency: 'USDC',
      requestedAt,
    });
    expect(issuedChallenge(first).id).not.toBe(issuedChallenge(second).id);
  });

  it('refuses a resource priced in anything but USDC', async () => {
    await expect(requirementFor(makeProvider(), paidResource(), '0.01', 'EUR')).rejects.toSatisfy(
      (error: unknown) => isCommerceError(error) && error.code === 'CONFIG_INVALID',
    );
  });
});

describe('MPP challenge body binding', () => {
  const BODY_A = 'sha-256=:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=:';
  const BODY_B = 'sha-256=:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=:';

  it('binds a request body digest into the challenge, and none without one', async () => {
    const provider = makeProvider();
    const bound = await requirementFor(provider, paidResource(), '0.01', 'USDC', BODY_A);
    expect(issuedChallenge(bound).digest).toBe(BODY_A);
    expect(issuedChallenge(await requirementFor(provider)).digest).toBeUndefined();
  });

  it('refuses a credential whose challenge bound another body, or one now absent', async () => {
    const provider = makeProvider();
    const resource = paidResource();
    const credential = await clientCredential(
      await requirementFor(provider, resource, '0.01', 'USDC', BODY_A),
    );

    for (const retry of [BODY_B, undefined]) {
      const result = await verifyWith(
        provider,
        await requirementFor(provider, resource, '0.01', 'USDC', retry),
        credential,
      );
      expect(result).toMatchObject({ status: 'rejected', rejectionReason: 'body_digest_mismatch' });
    }
    expect(facilitator.verify).not.toHaveBeenCalled();
  });

  it('accepts a matching body and an unbound credential', async () => {
    const provider = makeProvider();
    const resource = paidResource();
    const bound = await clientCredential(
      await requirementFor(provider, resource, '0.01', 'USDC', BODY_A),
    );
    const unbound = await clientCredential(await requirementFor(provider, resource));

    for (const credential of [bound, unbound]) {
      const result = await verifyWith(
        provider,
        await requirementFor(provider, resource, '0.01', 'USDC', BODY_A),
        credential,
      );
      expect(result.status).toBe('verified');
    }
  });
});

describe('MPP verify', () => {
  it('accepts a credential made by the mppx client after the facilitator check, without moving funds', async () => {
    const provider = makeProvider();
    const requirement = await requirementFor(provider);
    const credential = await clientCredential(requirement);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await verifyWith(provider, requirement, credential);

    expect(result).toMatchObject({
      status: 'verified',
      provider: 'mpp',
      payer: buyer.address,
      payee: recipient,
      amount: '0.01',
      network: 'eip155:31337',
      asset: ASSET,
    });
    const { nonce } = Credential.deserialize(credential).payload as { nonce: `0x${string}` };
    expect(result.replayKey).toBe(
      computeReplayKey({ chainId: 31337, asset: ASSET, from: buyer.address, nonce }),
    );
    expect(Method.broadcastCredential).not.toHaveBeenCalled();
    expect(facilitator.verify).toHaveBeenCalledTimes(1);
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('locates the authorization exactly as the x402 provider does for it', async () => {
    const x402 = x402Settlement();
    const seen: PaymentResult[] = [];
    const provider = withSettlement({
      ...x402,
      async verify(context) {
        const result = await x402.verify(context);
        seen.push(result);
        return result;
      },
    });
    const requirement = await requirementFor(provider);
    const credential = await clientCredential(requirement);
    const { nonce } = Credential.deserialize(credential).payload as { nonce: string };

    const locator = locatorOf(await verifyWith(provider, requirement, credential));

    expect(seen).toHaveLength(1);
    expect(locator).toStrictEqual(locatorOf(seen[0] as PaymentResult));
    expect(locator).toMatchObject({
      network: 'eip155:31337',
      method: 'eip3009',
      asset: ASSET,
      from: buyer.address,
      to: recipient,
      nonce: nonce.toLowerCase(),
    });
    await expectStoredLocator(locator, 'eip3009');
  });

  it('throws the retryable PAYMENT_PROVIDER_UNAVAILABLE when the facilitator cannot be reached', async () => {
    const provider = makeProvider();
    const requirement = await requirementFor(provider);
    facilitator.verify.mockRejectedValueOnce(new Error('fetch failed'));

    await expect(
      verifyWith(provider, requirement, await clientCredential(requirement)),
    ).rejects.toSatisfy(
      (error: unknown) => isCommerceError(error) && error.code === 'PAYMENT_PROVIDER_UNAVAILABLE',
    );
    expect(facilitator.settle).not.toHaveBeenCalled();
  });

  it("returns the facilitator's refusal as a rejection", async () => {
    const provider = makeProvider();
    const requirement = await requirementFor(provider);
    facilitator.verify.mockResolvedValueOnce({
      isValid: false,
      invalidReason: 'insufficient_funds',
    });

    expect(
      await verifyWith(provider, requirement, await clientCredential(requirement)),
    ).toMatchObject({
      status: 'rejected',
      rejectionReason: 'insufficient_funds',
    });
    expect(facilitator.settle).not.toHaveBeenCalled();
  });

  it('reports a nonce the facilitator found spent as an already-used challenge', async () => {
    const provider = makeProvider();
    const requirement = await requirementFor(provider);
    facilitator.verify.mockResolvedValueOnce({
      isValid: false,
      invalidReason: 'invalid_exact_evm_nonce_already_used',
    });

    expect(
      await verifyWith(provider, requirement, await clientCredential(requirement)),
    ).toMatchObject({ status: 'rejected', rejectionReason: 'challenge_already_used' });
  });

  it.each([
    [
      'names the challenge as used when the token contract has the nonce',
      async () => true,
      'challenge_already_used',
    ],
    [
      "keeps the facilitator's reason when the nonce is unused",
      async () => false,
      'insufficient_funds',
    ],
    [
      "keeps the facilitator's reason when the nonce cannot be read",
      async () => {
        throw new Error('rpc down');
      },
      'insufficient_funds',
    ],
  ])('after a facilitator refusal, %s', async (_label, nonceUsed, reason) => {
    const reader = vi.fn(nonceUsed);
    const provider = createMppProviderWithSettlement(BASE_OPTIONS, x402Settlement(), reader);
    const requirement = await requirementFor(provider);
    facilitator.verify.mockResolvedValueOnce({
      isValid: false,
      invalidReason: 'insufficient_funds',
    });
    const credential = await clientCredential(requirement);

    expect(await verifyWith(provider, requirement, credential)).toMatchObject({
      status: 'rejected',
      rejectionReason: reason,
    });
    expect(reader).toHaveBeenCalledWith(
      buyer.address,
      Types.challengeHash(issuedChallenge(requirement)),
    );
  });

  it('emits the same challengeClaim key for two payers signing one challenge, with distinct replayKeys', async () => {
    const provider = makeProvider();
    const requirement = await requirementFor(provider);
    const secondBuyer = privateKeyToAccount(generatePrivateKey());

    const first = await verifyWith(provider, requirement, await clientCredential(requirement));
    const second = await verifyWith(
      provider,
      requirement,
      await clientCredential(requirement, secondBuyer),
    );

    expect(first.status).toBe('verified');
    expect(second.status).toBe('verified');
    expect(first.replayKey).not.toBe(second.replayKey);
    const firstClaim = first.metadata?.[CHALLENGE_CLAIM_METADATA_KEY] as {
      key: string;
      expiresAt: string;
      reason: string;
    };
    const secondClaim = second.metadata?.[CHALLENGE_CLAIM_METADATA_KEY] as {
      key: string;
      expiresAt: string;
      reason: string;
    };
    expect(firstClaim).toEqual({
      key: expect.stringMatching(/^[0-9a-f]{64}$/),
      expiresAt: requirement.expiresAt,
      reason: 'challenge_already_used',
    });
    expect(secondClaim).toEqual(firstClaim);
  });

  it('rejects when the x402 check derives another replay key', async () => {
    const settlement = x402Settlement();
    const provider = withSettlement({
      ...settlement,
      verify: async (context) => ({
        ...(await settlement.verify(context)),
        replayKey: '0xanother',
      }),
    });
    const requirement = await requirementFor(provider);

    expect(
      await verifyWith(provider, requirement, await clientCredential(requirement)),
    ).toMatchObject({
      status: 'rejected',
      rejectionReason: 'settlement_mismatch',
    });
  });

  it('accepts a JSON credential object from the MPP MCP carrier', async () => {
    const provider = makeProvider();
    const requirement = await requirementFor(provider);
    const object = Credential.deserialize(await clientCredential(requirement));
    const result = await verifyWith(provider, requirement, JSON.stringify(object));
    expect(result.status).toBe('verified');
  });

  it.each(['{', '{"challenge":1}'])(
    'refuses malformed or incomplete credential JSON %s',
    async (payload) => {
      const provider = makeProvider();
      const result = await verifyWith(provider, await requirementFor(provider), payload);
      expect(result).toMatchObject({ status: 'rejected', rejectionReason: 'malformed_credential' });
    },
  );

  it('refuses a proof that is not an MPP credential', async () => {
    const provider = makeProvider();
    const result = await verifyWith(provider, await requirementFor(provider), 'Payment !!!');
    expect(result).toMatchObject({ status: 'rejected', rejectionReason: 'malformed_credential' });
  });

  it('refuses a requirement another rail issued', async () => {
    const provider = makeProvider();
    const requirement = await requirementFor(provider);
    const foreign = { ...requirement, provider: 'x402' as const };
    const result = await verifyWith(provider, foreign, await clientCredential(requirement));
    expect(result.rejectionReason).toBe('wrong_provider');
  });

  describe('challenge binding', () => {
    it('refuses a challenge whose terms were edited after issue', async () => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const tampered = altered(await clientCredential(requirement), (credential) => {
        (credential.challenge.request as Record<string, unknown>)['amount'] = '1';
      });
      const result = await verifyWith(provider, requirement, tampered);
      expect(result.rejectionReason).toBe('challenge_not_issued');
    });

    it('refuses a challenge signed with another gateway secret', async () => {
      const foreign = await requirementFor(makeProvider({ challengeSecret: 'o'.repeat(32) }));
      const provider = makeProvider();
      const result = await verifyWith(
        provider,
        await requirementFor(provider),
        await clientCredential(foreign),
      );
      expect(result.rejectionReason).toBe('challenge_not_issued');
    });

    it('refuses a challenge issued for another resource at the same price', async () => {
      const provider = makeProvider();
      const other = await requirementFor(provider, paidResource('other_report'));
      const result = await verifyWith(
        provider,
        await requirementFor(provider),
        await clientCredential(other),
      );
      expect(result.rejectionReason).toBe('wrong_resource');
    });

    it('refuses a challenge issued at another price', async () => {
      const provider = makeProvider();
      const cheaper = await requirementFor(provider, paidResource(), '0.005');
      const result = await verifyWith(
        provider,
        await requirementFor(provider),
        await clientCredential(cheaper),
      );
      expect(result.rejectionReason).toBe('wrong_amount');
    });

    it('refuses a challenge that pays another recipient', async () => {
      const elsewhere = await requirementFor(makeProvider({ recipient: stranger.address }));
      const provider = makeProvider();
      const result = await verifyWith(
        provider,
        await requirementFor(provider),
        await clientCredential(elsewhere),
      );
      expect(result.rejectionReason).toBe('wrong_recipient');
    });

    it('refuses a challenge in another asset', async () => {
      const otherAsset = await requirementFor(makeProvider({ asset: OTHER_ASSET }));
      const provider = makeProvider();
      const result = await verifyWith(
        provider,
        await requirementFor(provider),
        await clientCredential(otherAsset),
      );
      expect(result.rejectionReason).toBe('wrong_asset');
    });

    // Issued with this gateway's secret, as another gateway sharing it would, so
    // only the binding check tells it apart. The first case is the control.
    it.each<[string, string, Record<string, unknown>, string | undefined]>([
      ['identical terms', 'gateway.test', {}, undefined],
      ['another realm', 'other.test', {}, 'wrong_realm'],
      ['another network', 'gateway.test', { chainId: 8453 }, 'wrong_network'],
      [
        'splits',
        'gateway.test',
        { splits: [{ amount: '1', recipient: stranger.address }] },
        'unsupported_credential',
      ],
      // Older challenges may omit permit2Address
      [
        'no Permit2 address',
        'gateway.test',
        { permit2Address: undefined },
        'unsupported_credential',
      ],
      ['an external id', 'gateway.test', { externalId: 'order-1' }, 'wrong_terms'],
    ])(
      'checks a challenge from a gateway sharing the secret, with %s',
      async (_label, realm, request, reason) => {
        const shared = Challenge.fromMethod(Methods.charge, {
          secretKey: SECRET,
          realm,
          expires: new Date(Date.now() + 300_000),
          meta: { resource: 'market_report' },
          request: {
            amount: '0.01',
            currency: ASSET,
            recipient,
            chainId: 31337,
            decimals: 6,
            credentialTypes: ['authorization'],
            permit2Address: PERMIT2_ADDRESS,
            ...request,
          },
        });
        const provider = makeProvider();
        const result = await verifyWith(
          provider,
          await requirementFor(provider),
          await signedCredential(shared),
        );
        expect(result).toMatchObject(
          reason === undefined
            ? { status: 'verified' }
            : { status: 'rejected', rejectionReason: reason },
        );
      },
    );

    it('refuses a challenge with an unknown key in opaque', async () => {
      const extraOpaque = Challenge.fromMethod(Methods.charge, {
        secretKey: SECRET,
        realm: 'gateway.test',
        expires: new Date(Date.now() + 300_000),
        meta: { resource: 'market_report', extra: 'unexpected' },
        request: {
          amount: '0.01',
          currency: ASSET,
          recipient,
          chainId: 31337,
          decimals: 6,
          credentialTypes: ['authorization'],
          permit2Address: PERMIT2_ADDRESS,
        },
      });
      const provider = makeProvider();
      const result = await verifyWith(
        provider,
        await requirementFor(provider),
        await signedCredential(extraOpaque),
      );
      expect(result).toMatchObject({ status: 'rejected', rejectionReason: 'wrong_resource' });
    });

    it('refuses a challenge once its expiry has passed', async () => {
      const clock = movableClock();
      const provider = makeProvider({ clock, challengeTtlSeconds: 60 });
      const requirement = await requirementFor(provider);
      const credential = await clientCredential(requirement);
      clock.advance(61_000);
      const result = await verifyWith(provider, requirement, credential);
      expect(result.rejectionReason).toBe('challenge_expired');
      // This key lets the pipeline return 409 without a fresh challenge for
      // an uncertain settlement
      const { nonce } = Credential.deserialize(credential).payload as { nonce: `0x${string}` };
      expect(result.replayKey).toBe(
        computeReplayKey({ chainId: 31337, asset: ASSET, from: buyer.address, nonce }),
      );
    });

    it.each([
      ['one millisecond before its expiry instant', 59_999, { status: 'verified' }],
      [
        'at its expiry instant',
        60_000,
        { status: 'rejected', rejectionReason: 'challenge_expired' },
      ],
    ] as const)('decides a challenge %s', async (_label, elapsed, expected) => {
      const clock = movableClock();
      const provider = makeProvider({ clock, challengeTtlSeconds: 60 });
      const requirement = await requirementFor(provider);
      const credential = await clientCredential(requirement);
      clock.advance(elapsed);

      expect(await verifyWith(provider, requirement, credential)).toMatchObject(expected);
    });
  });

  describe('credential size', () => {
    // mppx checks the length of the serialized `Payment` value before base64url decoding
    const BOUND = 64 * 1024;

    function padded(credential: string, length: number): string {
      const withPad = (size: number) =>
        altered(credential, (copy) => {
          copy.payload['pad'] = 'x'.repeat(size);
        });
      const value = withPad(Math.floor(((length - withPad(0).length) * 3) / 4) - 4);
      // Fill the remaining bytes with spaces allowed after the scheme name
      return value.replace('Payment ', `Payment ${' '.repeat(length - value.length)}`);
    }

    it.each([
      ['at the bound', BOUND, { status: 'verified' }, 1],
      [
        'one character over it',
        BOUND + 1,
        { status: 'rejected', rejectionReason: 'malformed_credential' },
        0,
      ],
    ] as const)(
      'decides an HTTP credential %s, asking the facilitator only within it',
      async (_label, length, expected, calls) => {
        const provider = makeProvider();
        const requirement = await requirementFor(provider);
        const credential = padded(await clientCredential(requirement), length);

        expect(credential).toHaveLength(length);
        expect(await verifyWith(provider, requirement, credential)).toMatchObject(expected);
        expect(facilitator.verify).toHaveBeenCalledTimes(calls);
      },
    );

    it.each([
      ['within the bound', 0, { status: 'verified' }, 1],
      ['over the bound', BOUND, { status: 'rejected', rejectionReason: 'malformed_credential' }, 0],
    ] as const)('decides an MCP credential object %s', async (_label, size, expected, calls) => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const credential = Credential.deserialize(await clientCredential(requirement));
      const object = {
        ...credential,
        payload: { ...(credential.payload as Record<string, unknown>), pad: 'x'.repeat(size) },
      };

      expect(await verifyWith(provider, requirement, JSON.stringify(object))).toMatchObject(
        expected,
      );
      expect(facilitator.verify).toHaveBeenCalledTimes(calls);
    });
  });

  describe('authorization', () => {
    it('refuses a credential type other than authorization', async () => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const permit2 = altered(await clientCredential(requirement), (credential) => {
        credential.payload['type'] = 'permit2';
      });
      const result = await verifyWith(provider, requirement, permit2);
      expect(result.rejectionReason).toBe('unsupported_credential');
    });

    it.each([
      ['a payer that is not an address', { from: 'not-an-address' }],
      ['a nonce that is not 32 bytes', { nonce: '0x1234' }],
    ])('rejects %s without a replay key, rather than throwing', async (_label, fields) => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const malformed = altered(await clientCredential(requirement), (credential) => {
        Object.assign(credential.payload, fields);
      });

      const result = await verifyWith(provider, requirement, malformed);

      expect(result.status).toBe('rejected');
      expect(result).not.toHaveProperty('replayKey');
      expect(facilitator.verify).not.toHaveBeenCalled();
    });

    it('refuses a nonce that is not the challenge hash', async () => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const wrongNonce = altered(await clientCredential(requirement), (credential) => {
        credential.payload['nonce'] = `0x${'0'.repeat(64)}`;
      });
      const result = await verifyWith(provider, requirement, wrongNonce);
      expect(result.rejectionReason).toBe('wrong_nonce');
    });

    it('refuses the signed draft nonce format replaced by mppx 0.13', async () => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const challenge = issuedChallenge(requirement);
      // draft-evm-charge-00: keccak256(abi.encodePacked(challenge.id, challenge.realm))
      const draftNonce = keccak256(stringToBytes(`${challenge.id}${challenge.realm}`));
      const credential = await signedCredential(challenge, { nonce: draftNonce });
      const result = await verifyWith(provider, requirement, credential);
      expect(result.rejectionReason).toBe('wrong_nonce');
    });

    it('refuses a signature from someone other than the payer', async () => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const forged = await signedCredential(issuedChallenge(requirement), {}, { signer: stranger });
      const result = await verifyWith(provider, requirement, forged);
      expect(result.rejectionReason).toBe('invalid_signature');
    });

    it('refuses an authorization for a different amount than the challenge', async () => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const underpaid = await signedCredential(issuedChallenge(requirement), { value: '9999' });
      const result = await verifyWith(provider, requirement, underpaid);
      expect(result.rejectionReason).toBe('wrong_amount');
    });

    it('refuses an authorization that pays someone other than the recipient', async () => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const diverted = await signedCredential(issuedChallenge(requirement), {
        to: stranger.address,
      });
      const result = await verifyWith(provider, requirement, diverted);
      expect(result.rejectionReason).toBe('wrong_recipient');
    });

    it('refuses an authorization that is not valid yet', async () => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const early = await signedCredential(issuedChallenge(requirement), {
        validAfter: String(Math.floor(Date.now() / 1000) + 3600),
      });
      const result = await verifyWith(provider, requirement, early);
      expect(result.rejectionReason).toBe('authorization_not_yet_valid');
    });

    it('refuses an authorization that has already expired', async () => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const lapsed = await signedCredential(issuedChallenge(requirement), {
        validBefore: String(Math.floor(Date.now() / 1000) - 10),
      });
      const result = await verifyWith(provider, requirement, lapsed);
      expect(result.rejectionReason).toBe('authorization_expired');
    });

    it('refuses a declared source that is not the signer', async () => {
      const provider = makeProvider();
      const requirement = await requirementFor(provider);
      const misattributed = await signedCredential(
        issuedChallenge(requirement),
        {},
        { source: `did:pkh:eip155:31337:${stranger.address}` },
      );
      const result = await verifyWith(provider, requirement, misattributed);
      expect(result.rejectionReason).toBe('source_mismatch');
    });
  });
});

const SETTLED = {
  success: true,
  transaction: `0x${'ab'.repeat(32)}`,
  network: 'eip155:31337',
};

async function verifiedPayment(provider = makeProvider()) {
  const requirement = await requirementFor(provider);
  const credential = await clientCredential(requirement);
  const verification = await verifyWith(provider, requirement, credential);
  return {
    provider,
    credential,
    settle: () =>
      provider.settle({
        requestId: 'req-1',
        resource: paidResource(),
        requirement,
        submission: { method: 'mpp', payload: credential },
        verification,
      }),
  };
}

describe('MPP settle', () => {
  it('settles the signed authorization through the x402 facilitator', async () => {
    const { credential, settle } = await verifiedPayment();
    facilitator.settle.mockResolvedValueOnce({ ...SETTLED, payer: buyer.address });

    const result = await settle();

    expect(result).toMatchObject({
      status: 'settled',
      provider: 'mpp',
      externalReference: `0x${'ab'.repeat(32)}`,
      payer: buyer.address,
      payee: recipient,
      amount: '0.01',
      currency: 'USDC',
      network: 'eip155:31337',
    });
    const {
      type: _type,
      signature,
      ...authorization
    } = Credential.deserialize(credential).payload as Record<string, string>;
    const [payload, requirements] = facilitator.settle.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(payload['payload']).toEqual({ signature, authorization });
    expect(requirements).toMatchObject({
      scheme: 'exact',
      network: 'eip155:31337',
      amount: '10000',
      asset: ASSET,
      payTo: recipient,
      extra: { name: AUTHORIZATION.name, version: AUTHORIZATION.version },
    });
  });

  it.each<[string, PaymentResult]>([
    [
      'a rejected verification',
      { status: 'rejected', provider: 'mpp', amount: '0.01', currency: 'USDC' },
    ],
    // Nothing was reserved against a replay, so nothing may settle
    [
      'a verification without a replay key',
      { status: 'verified', provider: 'mpp', amount: '0.01', currency: 'USDC' },
    ],
  ])('refuses to settle after %s', async (_label, verification) => {
    const provider = makeProvider();
    const requirement = await requirementFor(provider);
    const settling = provider.settle({
      requestId: 'req-1',
      resource: paidResource(),
      requirement,
      submission: { method: 'mpp', payload: await clientCredential(requirement) },
      verification,
    });
    await expect(settling).rejects.toSatisfy(
      (error: unknown) =>
        isCommerceError(error) &&
        error.code === 'PAYMENT_INVALID' &&
        error.message.startsWith('MPP settle()'),
    );
    expect(facilitator.settle).not.toHaveBeenCalled();
  });

  it('returns a rejection when the settlement transaction fails', async () => {
    const { settle } = await verifiedPayment();
    facilitator.settle.mockResolvedValueOnce({
      success: false,
      errorReason: 'transaction_failed',
      transaction: '',
      network: 'eip155:31337',
    });

    expect(await settle()).toMatchObject({
      status: 'rejected',
      provider: 'mpp',
      rejectionReason: 'transaction_failed',
    });
  });

  it('propagates a timeout after settlement may have broadcast', async () => {
    const { settle } = await verifiedPayment();
    facilitator.settle.mockRejectedValueOnce(new Error('The operation timed out'));

    await expect(settle()).rejects.toSatisfy(
      (error: unknown) => isCommerceError(error) && error.code === 'PAYMENT_PROVIDER_UNAVAILABLE',
    );
  });

  it('includes the transaction hash when a broadcast is not confirmed', async () => {
    const { settle } = await verifiedPayment();
    facilitator.settle.mockResolvedValueOnce({
      success: false,
      errorReason: 'settlement_pending',
      transaction: '0xpending',
      network: 'eip155:31337',
    });

    await expect(settle()).rejects.toSatisfy(
      (error: unknown) =>
        isCommerceError(error) &&
        error.code === 'PAYMENT_PROVIDER_UNAVAILABLE' &&
        error.details?.['transactionHash'] === '0xpending',
    );
  });

  it('returns the settlement provider health unchanged', async () => {
    const health = { status: 'pass' as const, detail: 'ok', checkedAt: new Date().toISOString() };
    const provider = withSettlement({ ...x402Settlement(), health: async () => health });
    expect(await provider.health()).toBe(health);
  });
});

describe('MPP charge', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-18T00:00:00.000Z') });
    return () => vi.useRealTimers();
  });

  // Compare `charge` and legacy `settle` with the same credential and facilitator response
  async function payBoth(answer: Record<string, unknown>, provider = makeProvider()) {
    const requirement = await requirementFor(provider);
    const credential = await clientCredential(requirement);
    const context = {
      requestId: 'req-1',
      resource: paidResource(),
      requirement,
      submission: { method: 'mpp' as const, payload: credential },
      verification: await verifyWith(provider, requirement, credential),
    };
    facilitator.settle.mockResolvedValue(answer);
    const charged = await provider.charge?.(context);
    const settled = await provider.settle(context).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    return { charged, settled };
  }

  it('declares a separate, synchronous rail whose credentials are single-use', () => {
    expect(makeProvider().lifecycle).toEqual({
      verification: 'separate',
      settlement: 'synchronous',
      committed: 'on-charge',
      final: 'on-settled',
      uncertainOutcomes: ['unconfirmed'],
      retryAfterRejection: false,
    });
  });

  it('returns a settlement with the receipt settle() issues', async () => {
    const { charged, settled } = await payBoth({ ...SETTLED, payer: buyer.address });

    expect(charged).toEqual({
      status: 'settled',
      result: expect.objectContaining({
        provider: 'mpp',
        externalReference: SETTLED.transaction,
        metadata: expect.objectContaining({ receipt: expect.any(String) }),
      }),
    });
    expect(settled).toEqual({
      result: charged && 'result' in charged ? charged.result : undefined,
    });
  });

  it('returns a rejection relabeled for MPP, as settle() does', async () => {
    const { charged, settled } = await payBoth({
      success: false,
      errorReason: 'transaction_failed',
      transaction: '',
      network: 'eip155:31337',
    });

    expect(charged).toEqual({
      status: 'rejected',
      result: expect.objectContaining({ provider: 'mpp', rejectionReason: 'transaction_failed' }),
    });
    expect(settled).toEqual({
      result: charged && 'result' in charged ? charged.result : undefined,
    });
  });

  it('passes an unconfirmed outcome through with its transaction', async () => {
    const { charged, settled } = await payBoth({
      success: false,
      errorReason: 'settlement_pending',
      transaction: '0xpending',
      network: 'eip155:31337',
    });

    expect(settled).toMatchObject({
      error: { code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { transactionHash: '0xpending' } },
    });
    expect(charged).toEqual({
      status: 'unconfirmed',
      reason: 'x402 provider: settlement was broadcast but could not be confirmed',
      externalReference: '0xpending',
      cause: (settled as { error: unknown }).error,
    });
  });

  it('reports a timeout after a possible broadcast as unconfirmed, keeping its error', async () => {
    const timeout = new Error('The operation timed out');
    facilitator.settle.mockRejectedValue(timeout);
    const provider = makeProvider();
    const requirement = await requirementFor(provider);
    const credential = await clientCredential(requirement);

    await expect(
      provider.charge?.({
        requestId: 'req-1',
        resource: paidResource(),
        requirement,
        submission: { method: 'mpp', payload: credential },
        verification: await verifyWith(provider, requirement, credential),
      }),
    ).resolves.toMatchObject({
      status: 'unconfirmed',
      cause: { code: 'PAYMENT_PROVIDER_UNAVAILABLE', cause: timeout },
    });
  });

  it.each([
    ['a settlement', { ...SETTLED, payer: buyer.address }, 'settled'],
    [
      'a rejection',
      {
        success: false,
        errorReason: 'transaction_failed',
        transaction: '',
        network: 'eip155:31337',
      },
      'rejected',
    ],
  ] as const)(
    'charges %s through a settlement provider that has only settle()',
    async (_, answer, status) => {
      const { lifecycle: _lifecycle, charge: _charge, ...settleOnly } = x402Settlement();
      const through = await payBoth(answer, withSettlement(settleOnly));
      const direct = await payBoth(answer, withSettlement(x402Settlement()));

      expect(through.charged).toMatchObject({ status });
      expect(through.charged).toEqual(direct.charged);
    },
  );

  it('refuses to charge after a rejected verification, settling nothing', async () => {
    const provider = makeProvider();
    const requirement = await requirementFor(provider);

    await expect(
      provider.charge?.({
        requestId: 'req-1',
        resource: paidResource(),
        requirement,
        submission: { method: 'mpp', payload: await clientCredential(requirement) },
        verification: { status: 'rejected', provider: 'mpp', amount: '0.01', currency: 'USDC' },
      }),
    ).rejects.toMatchObject({ code: 'PAYMENT_INVALID' });
    expect(facilitator.settle).not.toHaveBeenCalled();
  });
});

describe('MPP through the execution pipeline', () => {
  function paidRequest(credential: string, requestId = 'req-1') {
    return {
      requestId,
      resourceId: 'market_report',
      input: {},
      protocol: 'http' as const,
      receivedAt: new Date().toISOString(),
      payment: { method: 'mpp' as const, payload: credential },
    };
  }

  // Records the order of backend and settlement calls
  function pipelineFor(provider: PaymentProvider, options: { backendFails?: boolean } = {}) {
    const calls: string[] = [];
    const store = createFakeStore();
    facilitator.settle.mockImplementation(async () => {
      calls.push('settle');
      return SETTLED;
    });
    const pipeline = createExecutionPipeline({
      resources: createResourceRegistry([paidResource()]),
      paymentProviders: [provider],
      store,
      backend: createFakeBackendExecutor(async () => {
        calls.push('backend');
        if (options.backendFails) throw new Error('backend down');
        return { status: 200, headers: {}, body: { ok: true }, durationMs: 5 };
      }),
      events: store,
      logger: createCapturingLogger(),
      clock: createFakeClock(),
      ids: createFakeIdGenerator(),
    });
    return { pipeline, store, calls };
  }

  const hasCode = (code: string) => (error: unknown) =>
    isCommerceError(error) && error.code === code;

  it('delivers once, then refuses the same credential as a replay', async () => {
    const provider = makeProvider();
    const { pipeline } = pipelineFor(provider);
    const credential = await clientCredential(await requirementFor(provider));

    expect(await pipeline.execute(paidRequest(credential))).toMatchObject({ kind: 'delivered' });
    await expect(pipeline.execute(paidRequest(credential, 'req-2'))).rejects.toSatisfy(
      hasCode('PAYMENT_REPLAYED'),
    );
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
  });

  it('settles before the backend by default and issues a receipt', async () => {
    const provider = makeProvider();
    const { pipeline, calls } = pipelineFor(provider);
    const credential = await clientCredential(await requirementFor(provider));

    const outcome = await pipeline.execute(paidRequest(credential));

    expect(calls).toEqual(['settle', 'backend']);
    expect(outcome).toMatchObject({
      kind: 'delivered',
      payment: { provider: 'mpp', status: 'settled', metadata: { receipt: expect.any(String) } },
    });
  });

  it('settles after the backend under authorization', async () => {
    const provider = makeProvider({ paymentFlow: 'authorization' });
    const { pipeline, calls } = pipelineFor(provider);
    const credential = await clientCredential(await requirementFor(provider));

    await pipeline.execute(paidRequest(credential));

    expect(calls).toEqual(['backend', 'settle']);
  });

  it('settles nothing when the backend fails under authorization, and refuses the credential afterwards', async () => {
    const provider = makeProvider({ paymentFlow: 'authorization' });
    const { pipeline, store, calls } = pipelineFor(provider, { backendFails: true });
    const credential = await clientCredential(await requirementFor(provider));

    const failed = pipeline.execute(paidRequest(credential));

    await expect(failed).rejects.toSatisfy(
      (error: unknown) =>
        isCommerceError(error) &&
        error.code === 'BACKEND_ERROR' &&
        error.details?.['payment'] === undefined,
    );
    expect(await store.listPaymentAttempts()).toMatchObject([
      { status: 'rejected', rejectionReason: 'backend_failed' },
    ]);
    await expect(pipeline.execute(paidRequest(credential, 'req-2'))).rejects.toSatisfy(
      (error: unknown) =>
        isCommerceError(error) && error.code === 'PAYMENT_REPLAYED' && error.httpStatus === 402,
    );
    expect(calls).toEqual(['backend']);
  });

  it('keeps the payment settled when the backend fails under upfront', async () => {
    const provider = makeProvider({ paymentFlow: 'upfront' });
    const { pipeline, store, calls } = pipelineFor(provider, { backendFails: true });
    const credential = await clientCredential(await requirementFor(provider));

    await expect(pipeline.execute(paidRequest(credential))).rejects.toSatisfy(
      hasCode('BACKEND_ERROR'),
    );

    expect(calls).toEqual(['settle', 'backend']);
    expect(await store.listPaymentAttempts()).toMatchObject([{ status: 'settled' }]);
  });

  it('withholds the response when settlement is not confirmed after the backend ran', async () => {
    const provider = makeProvider({ paymentFlow: 'authorization' });
    const { pipeline, store, calls } = pipelineFor(provider);
    facilitator.settle.mockRejectedValueOnce(new Error('The operation timed out'));
    const credential = await clientCredential(await requirementFor(provider));

    await expect(pipeline.execute(paidRequest(credential))).rejects.toSatisfy(
      (error: unknown) =>
        isCommerceError(error) &&
        error.code === 'PAYMENT_SETTLEMENT_FAILED' &&
        error.details?.['settlementUncertain'] === true,
    );

    expect(calls).toEqual(['backend']);
    expect(await store.listPaymentAttempts()).toMatchObject([{ status: 'settlement-uncertain' }]);
  });
});
