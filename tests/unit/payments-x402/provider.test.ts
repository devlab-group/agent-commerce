import { describe, expect, it } from 'vitest';
import type {
  CommerceResource,
  PaymentContext,
  PaymentRequirement,
  PaymentVerificationContext,
} from '../../../src/core';
import { isCommerceError } from '../../../src/core';
import { createPaymentProof } from '../../../src/payments/x402/client';
import {
  createX402PaymentProvider,
  type X402ProviderOptions,
} from '../../../src/payments/x402/provider';
import { unreachableRpcUrl } from '../../fixtures/x402/lossy-rpc';

// The connection is refused at once, so the "provider unavailable" path runs
// without a chain (tests/e2e/payment boots a real one)
const UNREACHABLE_RPC_URL = await unreachableRpcUrl();

const ASSET = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as const;
const PAY_TO = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as const;
const BUYER_PRIVATE_KEY =
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as const;

function makeProvider(overrides: Partial<X402ProviderOptions> = {}) {
  return createX402PaymentProvider({
    network: 'eip155:31337',
    rpcUrl: UNREACHABLE_RPC_URL,
    asset: ASSET,
    assetName: 'MockUSDC',
    assetVersion: '2',
    assetDecimals: 6,
    payTo: PAY_TO,
    facilitator: { mode: 'local', signerPrivateKey: BUYER_PRIVATE_KEY },
    ...overrides,
  });
}

const RESOURCE: CommerceResource = {
  id: 'demo.report',
  name: 'Demo report',
  description: 'A paid demo report',
  handler: { type: 'http', method: 'GET', url: 'http://merchant.invalid/api/report' },
  pricing: { type: 'fixed', amount: '0.01', currency: 'USD' },
  exposedVia: ['http'],
  paymentMethods: ['x402'],
};

function paymentContext(overrides: Partial<PaymentContext> = {}): PaymentContext {
  return {
    requestId: 'req-1',
    resource: RESOURCE,
    amount: '0.01',
    currency: 'USD',
    requestedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('descriptor', () => {
  it('is honest about what is and is not supported', () => {
    const provider = makeProvider();
    expect(provider.name).toBe('x402');
    expect(provider.descriptor.name).toBe('x402');
    expect(provider.descriptor.kind).toBe('payment');
    expect(provider.descriptor.status).toBe('stable');
    expect(provider.descriptor.supportedSpec).toContain('x402/v2');
    expect(provider.descriptor.capabilities).toContain('exact-evm');
    expect(provider.descriptor.capabilities).toContain('eip-3009');
    // What the provider does not implement must be listed
    expect(provider.descriptor.capabilities).not.toContain('permit2');
    expect(provider.descriptor.unsupported).toContain('permit2 gas sponsoring extensions');
    expect(provider.descriptor.unsupported).toContain('batch-settlement scheme');
    // The descriptor names the deployment, because chain id 84532 alone cannot
    // tell local from Base Sepolia
    expect(provider.descriptor.capabilities).toContain('local-facilitator');
    expect(provider.descriptor.capabilities).toContain('mode=local');
  });
});

describe('createRequirement', () => {
  it('builds an x402 v2 PaymentRequirements object with a base-unit amount', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());

    expect(requirement.provider).toBe('x402');
    expect(requirement.resourceId).toBe('demo.report');
    expect(requirement.requestId).toBe('req-1');
    expect(requirement.amount).toBe('0.01');
    expect(requirement.destination).toBe(PAY_TO);
    expect(requirement.network).toBe('eip155:31337');
    expect(requirement.asset).toBe(ASSET);
    expect(requirement.challenge.provider).toBe('x402');
    expect(requirement.challenge.accepts).toHaveLength(1);

    const accepted = requirement.challenge.accepts[0] as Record<string, unknown>;
    expect(accepted['scheme']).toBe('exact');
    expect(accepted['network']).toBe('eip155:31337');
    expect(accepted['amount']).toBe('10000'); // 0.01 * 10^6
    expect(accepted['payTo']).toBe(PAY_TO);
    expect(accepted['asset']).toBe(ASSET);
    // Explicit EIP-712 values avoid a token version() call
    // assetTransferMethod selects EIP-3009; the default `authorization` flow
    // is not declared, as x402 v2 section 6.1 allows
    expect(accepted['extra']).toEqual({
      name: 'MockUSDC',
      version: '2',
      assetTransferMethod: 'eip3009',
    });
    // Settle after the backend, and allow retries of a payload that settled nothing
    expect(requirement.paymentFlow).toBe('authorization');
    expect(requirement.metadata).toEqual({
      settleAfterBackend: true,
      reuseRejectedAuthorization: true,
    });
  });

  it('declares upfront and requests settlement before the backend', async () => {
    const requirement = await makeProvider({ paymentFlow: 'upfront' }).createRequirement(
      paymentContext(),
    );

    const accepted = requirement.challenge.accepts[0] as { extra: Record<string, unknown> };
    expect(accepted.extra['paymentFlow']).toBe('upfront');
    expect(requirement.paymentFlow).toBe('upfront');
    expect(requirement.metadata).toEqual({
      settleAfterBackend: false,
      reuseRejectedAuthorization: true,
    });
  });

  it('lets one resource override the flow', async () => {
    const provider = makeProvider({ resourcePaymentFlows: { 'demo.report': 'upfront' } });

    const overridden = await provider.createRequirement(paymentContext());
    const other = await provider.createRequirement(
      paymentContext({ resource: { ...paymentContext().resource, id: 'other.report' } }),
    );

    expect(overridden.metadata).toMatchObject({ settleAfterBackend: false });
    expect(other.metadata).toMatchObject({ settleAfterBackend: true });
    expect([overridden.paymentFlow, other.paymentFlow]).toEqual(['upfront', 'authorization']);
  });

  it('carries the v2 PaymentRequired envelope, matching the accepts it lists', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());

    const envelope = requirement.challenge.envelope as Record<string, unknown> | undefined;
    expect(envelope).toBeDefined();
    expect(envelope?.['x402Version']).toBe(2);
    expect(requirement.challenge.version).toBe('2');
    // The envelope must offer the same requirement the challenge lists
    expect(envelope?.['accepts']).toEqual(requirement.challenge.accepts);

    const resource = envelope?.['resource'] as Record<string, unknown>;
    expect(resource['url']).toContain('demo.report');
    expect(resource['description']).toBe('A paid demo report');
    expect(resource['mimeType']).toBe('application/json');
  });

  it("declares a resource's own media type, and application/json for the rest", async () => {
    const provider = makeProvider({ resourceMimeTypes: { 'demo.report': 'text/html' } });
    const mimeType = async (id: string) => {
      const requirement = await provider.createRequirement(
        paymentContext({ resource: { ...paymentContext().resource, id } }),
      );
      const envelope = requirement.challenge.envelope as { resource: Record<string, unknown> };
      return envelope.resource['mimeType'];
    };

    expect(await mimeType('demo.report')).toBe('text/html');
    expect(await mimeType('other.report')).toBe('application/json');
  });

  it('sets an expiresAt in the future, bounded by maxTimeoutSeconds', async () => {
    const provider = makeProvider({ maxTimeoutSeconds: 30 });
    const before = Date.now();
    const requirement = await provider.createRequirement(paymentContext());
    expect(requirement.expiresAt).toBeDefined();
    const expiresAtMs = Date.parse(requirement.expiresAt as string);
    expect(expiresAtMs).toBeGreaterThan(before);
    expect(expiresAtMs).toBeLessThanOrEqual(before + 30_000 + 1000);
  });

  it('produces a distinct id per call', async () => {
    const provider = makeProvider();
    const a = await provider.createRequirement(paymentContext());
    const b = await provider.createRequirement(paymentContext());
    expect(a.id).not.toBe(b.id);
  });
});

describe('verify - rejects before touching the network', () => {
  it('rejects a payload that is not valid base64/JSON', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: '!!! not base64 or json !!!' },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_payload');
  });

  it('rejects valid base64 that decodes to non-JSON', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const payload = Buffer.from('this is not json{{{').toString('base64');
    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_payload');
  });

  it('rejects valid JSON that does not match the x402 PaymentPayload schema', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const payload = Buffer.from(JSON.stringify({ hello: 'world' })).toString('base64');
    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_payload');
  });

  it('rejects an empty string payload', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: '' },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_payload');
  });

  it('rejects when the requirement has already expired', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const expired = { ...requirement, expiresAt: new Date(Date.now() - 60_000).toISOString() };
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement: expired,
      submission: { method: 'x402', payload: proof },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('requirement_expired');
  });

  it.each([
    ['the requirement', (r: PaymentRequirement) => ({ ...r, provider: 'mpp' as const })],
    [
      'its challenge',
      (r: PaymentRequirement) => ({
        ...r,
        challenge: { ...r.challenge, provider: 'mpp' as const },
      }),
    ],
  ])('rejects when %s was generated for another provider', async (_label, retag) => {
    const provider = makeProvider();
    const tampered = retag(await provider.createRequirement(paymentContext()));
    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement: tampered,
      submission: { method: 'x402', payload: 'anything' },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('wrong_provider');
  });

  it('rejects when the configured asset does not match the requirement asset (defensive invariant)', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const accepted = requirement.challenge.accepts[0] as Record<string, unknown>;
    const tampered = {
      ...requirement,
      challenge: {
        ...requirement.challenge,
        accepts: [{ ...accepted, asset: '0x00000000000000000000000000000000000000dd' }],
      },
    };
    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement: tampered,
      submission: { method: 'x402', payload: 'anything' },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('wrong_asset');
  });

  it('rejects the wrong network', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    // Decode, change the network, re-encode. v2 carries the network on the
    // accepted requirement, not at the top level.
    const decoded = JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
    decoded.accepted.network = 'eip155:8453';
    const tamperedProof = Buffer.from(JSON.stringify(decoded)).toString('base64');

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: tamperedProof },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_network');
  });

  it('rejects the wrong recipient', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
      overrides: { payTo: '0x00000000000000000000000000000000000000ee' },
    });
    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_exact_evm_payload_recipient_mismatch');
  });

  // 0.01 at 6 decimals is 10000 base units. An overpayment is refused as well
  it.each(['9999', '10001'])(
    'rejects an authorized value other than the price: %s',
    async (value) => {
      const provider = makeProvider();
      const requirement = await provider.createRequirement(paymentContext());
      const proof = await createPaymentProof({
        buyerPrivateKey: BUYER_PRIVATE_KEY,
        accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
        overrides: { value },
      });
      const result = await provider.verify({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402', payload: proof },
      });
      expect(result.status).toBe('rejected');
      expect(result.rejectionReason).toBe('invalid_exact_evm_payload_authorization_value_mismatch');
    },
  );

  it('rejects a value that is not a valid integer string (malformed authorization)', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    const decoded = JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
    decoded.payload.authorization.value = 'not-a-number';
    const tamperedProof = Buffer.from(JSON.stringify(decoded)).toString('base64');

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: tamperedProof },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_payload');
  });

  it('rejects a malformed "from" address in the authorization', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    const decoded = JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
    decoded.payload.authorization.from = 'not-an-address';
    const tamperedProof = Buffer.from(JSON.stringify(decoded)).toString('base64');

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: tamperedProof },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_payload');
  });

  it('rejects a v1 payload - this gateway speaks x402 v2 only', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const v1Payload = {
      x402Version: 1,
      scheme: 'exact',
      network: 'base-sepolia',
      payload: {
        signature: `0x${'ab'.repeat(65)}`,
        authorization: {
          from: PAY_TO,
          to: PAY_TO,
          value: '10000',
          validAfter: '0',
          validBefore: '99999999999',
          nonce: `0x${'cd'.repeat(32)}`,
        },
      },
    };
    const proof = Buffer.from(JSON.stringify(v1Payload)).toString('base64');

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_x402_version');
  });

  it('rejects a Permit2 payload for an EIP-3009 offer', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const permit2Payload = {
      x402Version: 2,
      accepted: requirement.challenge.accepts[0],
      payload: {
        signature: `0x${'ab'.repeat(65)}`,
        permit2Authorization: {
          from: PAY_TO,
          permitted: { token: ASSET, amount: '10000' },
          spender: PAY_TO,
          nonce: '1',
          deadline: '99999999999',
        },
      },
    };
    const proof = Buffer.from(JSON.stringify(permit2Payload)).toString('base64');

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('unsupported_scheme');
  });

  it('rejects an EIP-3009 authorization offered under another scheme', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    const decoded = JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
    decoded.accepted.scheme = 'upto';

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: {
        method: 'x402',
        payload: Buffer.from(JSON.stringify(decoded)).toString('base64'),
      },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('unsupported_scheme');
  });

  it('omits network/asset from a rejected result when the requirement never had them', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const { network, asset, ...requirementWithoutNetworkOrAsset } = requirement;

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement: requirementWithoutNetworkOrAsset,
      submission: { method: 'x402', payload: 'garbage' },
    });
    expect(result.status).toBe('rejected');
    expect(result.network).toBeUndefined();
    expect(result.asset).toBeUndefined();
  });

  it('never throws for a garbage submission - always returns a rejected result', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const verifyOnce = (payload: string) =>
      provider.verify({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402', payload },
      } satisfies PaymentVerificationContext);

    for (const garbage of [
      '',
      'not-base64-or-json!!',
      Buffer.from('null').toString('base64'),
      Buffer.from('[]').toString('base64'),
    ]) {
      await expect(verifyOnce(garbage)).resolves.toMatchObject({ status: 'rejected' });
    }
  });

  // The SDK client writes decimal uint256 strings and a 32-byte hex nonce; any
  // other spelling is refused before it can reach the replay key or the receipt
  it.each([
    ['a short nonce', { nonce: '0x1234' }],
    ['an uppercase 0X nonce', { nonce: `0X${'11'.repeat(32)}` }],
    ['a 33-byte nonce', { nonce: `0x${'11'.repeat(33)}` }],
    ['a numeric nonce', { nonce: 12345 }],
    ['a hex value', { value: '0x2710' }],
    ['a padded value', { value: '010000' }],
    ['a value with whitespace', { value: ' 10000 ' }],
    ['a signed validBefore', { validBefore: '+99999999999' }],
  ])('refuses an EIP-3009 authorization with %s', async (_label, change) => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    const decoded = JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
    decoded.payload.authorization = { ...decoded.payload.authorization, ...change };

    await expect(
      provider.verify({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: {
          method: 'x402',
          payload: Buffer.from(JSON.stringify(decoded)).toString('base64'),
        },
      }),
    ).resolves.toMatchObject({ status: 'rejected', rejectionReason: 'invalid_payload' });
  });
});

describe('verify - provider unavailable', () => {
  it('throws PAYMENT_PROVIDER_UNAVAILABLE when the RPC is unreachable for an otherwise well-formed payload', async () => {
    const provider = makeProvider(); // rpcUrl points at nothing listening
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });

    await expect(
      provider.verify({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402', payload: proof },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => isCommerceError(err) && err.code === 'PAYMENT_PROVIDER_UNAVAILABLE',
    );
  });
});

describe('createX402PaymentProvider - Anvil dev-key guards', () => {
  const PUBLIC_RPC_URL = 'https://mainnet.base.org';
  const DEV_PAY_TO = PAY_TO; // fixture PAY_TO is a well-known Anvil address
  const REAL_PAY_TO = `0x${'f0'.repeat(20)}` as const;
  // Not a well-known Anvil key, so only the payTo guard can fire: the "own
  // facilitator key, dev payTo" case
  const REAL_FACILITATOR_KEY = `0x${'22'.repeat(32)}` as const;

  it("throws CONFIG_INVALID for a dev payTo against a public RPC, even with the operator's own facilitator key", () => {
    expect(() =>
      makeProvider({
        rpcUrl: PUBLIC_RPC_URL,
        payTo: DEV_PAY_TO,
        facilitator: { mode: 'local', signerPrivateKey: REAL_FACILITATOR_KEY },
      }),
    ).toThrow();
    try {
      makeProvider({
        rpcUrl: PUBLIC_RPC_URL,
        payTo: DEV_PAY_TO,
        facilitator: { mode: 'local', signerPrivateKey: REAL_FACILITATOR_KEY },
      });
      expect.fail('should have thrown');
    } catch (err) {
      expect(isCommerceError(err)).toBe(true);
      if (isCommerceError(err)) expect(err.code).toBe('CONFIG_INVALID');
    }
  });

  it('throws CONFIG_INVALID for a dev payTo against a public RPC even with a remote facilitator', () => {
    // An operator brings their own facilitator key but keeps the local-demo
    // payTo. The destination guard must not depend on facilitator.mode.
    expect(() =>
      makeProvider({
        rpcUrl: PUBLIC_RPC_URL,
        payTo: DEV_PAY_TO,
        facilitator: { mode: 'remote', url: 'https://facilitator.invalid', auth: { type: 'none' } },
      }),
    ).toThrow();
    try {
      makeProvider({
        rpcUrl: PUBLIC_RPC_URL,
        payTo: DEV_PAY_TO,
        facilitator: { mode: 'remote', url: 'https://facilitator.invalid', auth: { type: 'none' } },
      });
      expect.fail('should have thrown');
    } catch (err) {
      expect(isCommerceError(err)).toBe(true);
      if (isCommerceError(err)) expect(err.code).toBe('CONFIG_INVALID');
    }
  });

  it('throws CONFIG_INVALID for a well-known Anvil signer key against a public RPC', () => {
    // The same configuration as the case below except for the key
    expect(() =>
      makeProvider({
        rpcUrl: PUBLIC_RPC_URL,
        payTo: REAL_PAY_TO,
        facilitator: { mode: 'local', signerPrivateKey: BUYER_PRIVATE_KEY },
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        message: expect.stringContaining('signerPrivateKey is a well-known Anvil development key'),
      }),
    );
  });

  it('accepts a real (non-dev) payTo against a public RPC - the correct configuration', () => {
    expect(() =>
      makeProvider({
        rpcUrl: PUBLIC_RPC_URL,
        payTo: REAL_PAY_TO,
        facilitator: { mode: 'local', signerPrivateKey: REAL_FACILITATOR_KEY },
      }),
    ).not.toThrow();
  });
});

describe('createX402PaymentProvider - address checks', () => {
  // Config load checks the shape only; the provider also checks the EIP-55
  // checksum, and a message never repeats the value, which could be a key
  it.each(['payTo', 'asset'] as const)(
    'refuses a %s with a bad checksum without echoing it',
    (field) => {
      const badChecksum = '0x111111111111111111111111111111111111ABcd';
      let thrown: unknown;
      try {
        makeProvider({ [field]: badChecksum });
      } catch (err) {
        thrown = err;
      }
      expect(isCommerceError(thrown) && thrown.code).toBe('CONFIG_INVALID');
      expect((thrown as Error).message).toContain(`"${field}" is not a valid EVM address`);
      expect((thrown as Error).message).not.toContain(badChecksum);
    },
  );
});

describe('createX402PaymentProvider - deployment guardrails', () => {
  // The provider applies these itself, for a library caller who never runs the
  // config loader. Each case breaks one term of a valid Base mainnet deployment.
  const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
  const MERCHANT = `0x${'f0'.repeat(20)}` as const;
  const FACILITATOR_URL = 'https://facilitator.example';
  const mainnet = (overrides: Partial<X402ProviderOptions> = {}) =>
    makeProvider({
      network: 'eip155:8453',
      rpcUrl: 'https://base.example',
      asset: BASE_USDC,
      assetName: 'USD Coin',
      payTo: MERCHANT,
      facilitator: {
        mode: 'remote',
        url: FACILITATOR_URL,
        auth: { type: 'bearer', token: 'facilitator-token' },
      },
      allowMainnet: true,
      ...overrides,
    });

  it('builds a mainnet provider when every guardrail holds', () => {
    expect(mainnet().descriptor.capabilities).toContain('mode=mainnet');
  });

  it('offers another token on a built-in mainnet with its own decimals and EIP-712 domain', async () => {
    const provider = mainnet({ asset: ASSET, assetName: 'MockUSDC', assetDecimals: 18 });
    const requirement = await provider.createRequirement(paymentContext());
    expect(requirement.challenge.accepts[0]).toMatchObject({
      network: 'eip155:8453',
      asset: ASSET,
      amount: '10000000000000000',
      extra: { name: 'MockUSDC', version: '2' },
    });
  });

  it.each<[string, Partial<X402ProviderOptions>, string]>([
    ['no allowMainnet', { allowMainnet: false }, 'allowMainnet'],
    [
      'the in-process facilitator',
      { facilitator: { mode: 'local', signerPrivateKey: `0x${'22'.repeat(32)}` } },
      'facilitator.mode',
    ],
    [
      'a plain-HTTP facilitator on a private host',
      {
        facilitator: {
          mode: 'remote',
          url: 'http://10.0.0.5',
          auth: { type: 'bearer', token: 'facilitator-token' },
        },
      },
      'facilitator.url',
    ],
    [
      'a facilitator without a credential',
      { facilitator: { mode: 'remote', url: FACILITATOR_URL, auth: { type: 'none' } } },
      'allowUnauthenticatedFacilitator',
    ],
    [
      'a blank bearer token',
      {
        facilitator: { mode: 'remote', url: FACILITATOR_URL, auth: { type: 'bearer', token: ' ' } },
      },
      'facilitator.auth.token',
    ],
    ['the zero address as payTo', { payTo: `0x${'0'.repeat(40)}` }, 'payTo'],
    // A loopback RPC, so only the deployment check can see that the dev
    // address would receive mainnet funds
    ['a well-known Anvil payTo', { rpcUrl: 'http://127.0.0.1:8545', payTo: PAY_TO }, 'payTo'],
    ["Base Sepolia's EIP-712 name", { assetName: 'USDC' }, 'assetName'],
    ['another EIP-712 version', { assetVersion: '1' }, 'assetVersion'],
  ])('refuses %s', (_label, overrides, field) => {
    expect(() => mainnet(overrides)).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        details: { path: `payments.x402.${field}` },
      }),
    );
  });
});

describe('settle', () => {
  it('throws PAYMENT_INVALID if settle() is called without a successful verify()', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    // A well-formed proof, so the verification guard is the only reason to refuse
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });

    await expect(
      provider.settle({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402', payload: proof },
        verification: {
          status: 'rejected',
          provider: 'x402',
          amount: '0.01',
          currency: 'USD',
          rejectionReason: 'invalid_exact_evm_payload_authorization_value_mismatch',
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isCommerceError(err) &&
        err.code === 'PAYMENT_INVALID' &&
        err.message.includes('without a successful verify()'),
    );
  });

  it('throws PAYMENT_PROVIDER_UNAVAILABLE, not a rejection, when the RPC fails during settle()', async () => {
    // The SDK re-verifies inside settle() and returns the RPC failure as an
    // ordinary `success: false`, so only the transport flag keeps it off the buyer
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });

    await expect(
      provider.settle({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402', payload: proof },
        verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => isCommerceError(err) && err.code === 'PAYMENT_PROVIDER_UNAVAILABLE',
    );
  });
});

describe('health', () => {
  it('never throws, and reports fail when the RPC is unreachable', async () => {
    const provider = makeProvider();
    const health = await provider.health();
    expect(health.status).toBe('fail');
    expect(health.detail).toBeDefined();
    expect(health.checkedAt).toBeDefined();
  });

  it('rejects an invalid asset address at construction time (fail closed on bad config)', () => {
    expect(() => makeProvider({ asset: 'not-an-address' as `0x${string}` })).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        message: expect.stringContaining('"asset"'),
      }),
    );
  });

  it('rejects an invalid payTo address at construction time', () => {
    expect(() => makeProvider({ payTo: 'not-an-address' as `0x${string}` })).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        message: expect.stringContaining('"payTo"'),
      }),
    );
  });
});
