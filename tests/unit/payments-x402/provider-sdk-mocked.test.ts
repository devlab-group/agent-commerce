/**
 * The x402 provider's branches that depend on what the SDK facilitator returns
 * or throws: success, rejection with and without a reason, and thrown errors of
 * several shapes. Mocked at the SDK boundary; tests/e2e/payment covers real
 * on-chain settlement.
 */

import {
  BaseError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  HttpRequestError,
  TimeoutError,
  WaitForTransactionReceiptTimeoutError,
} from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommerceResource, Logger, PaymentContext } from '../../../src/core';
import { isCommerceError, NOOP_LOGGER } from '../../../src/core';
import { createPaymentProof } from '../../../src/payments/x402/client';
import { createX402PaymentProvider } from '../../../src/payments/x402/provider';
import { computeReplayKey } from '../../../src/payments/x402/replay-key';

const verifyMock = vi.fn();
const settleMock = vi.fn();

// Every client call the SDK's EVM signer can make
const SIGNER_METHODS = [
  'readContract',
  'verifyTypedData',
  'writeContract',
  'sendTransaction',
  'waitForTransactionReceipt',
  'getCode',
] as const;
type SignerMethod = (typeof SIGNER_METHODS)[number];

// The signer the provider hands the SDK for the current session, and the
// error every call through it fails with
const signer = vi.hoisted(() => ({
  current: undefined as Record<SignerMethod, (args: object) => Promise<unknown>> | undefined,
  error: new Error('unexpected signer call') as unknown,
}));

// The mocked facilitator answers verify() and settle() itself, so scheme
// registration only records the signer
vi.mock('@x402/core/facilitator', () => ({
  x402Facilitator: class {
    verify(...args: unknown[]) {
      return verifyMock(...args);
    }
    settle(...args: unknown[]) {
      return settleMock(...args);
    }
  },
}));

vi.mock('@x402/evm/exact/facilitator', () => ({
  registerExactEvmScheme: (facilitator: unknown, config: { signer: typeof signer.current }) => {
    signer.current = config.signer;
    return facilitator;
  },
}));

vi.mock('../../../src/payments/x402/chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/payments/x402/chain')>();
  const fail = () => Promise.reject(signer.error);
  return {
    ...actual,
    createLocalFacilitatorClient: () => ({
      account: { address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' },
      readContract: fail,
      verifyTypedData: fail,
      writeContract: fail,
      sendTransaction: fail,
      waitForTransactionReceipt: fail,
      getCode: fail,
    }),
  };
});

const ASSET = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as const;
const PAY_TO = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as const;
const BUYER_PRIVATE_KEY =
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as const;
const BUYER_ADDRESS = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' as const;
const RPC_URL = 'http://127.0.0.1:19321'; // never contacted: verify and settle are mocked

const RESOURCE: CommerceResource = {
  id: 'demo.report',
  name: 'Demo report',
  handler: { type: 'http', method: 'GET', url: 'http://merchant.invalid/api/report' },
  pricing: { type: 'fixed', amount: '0.01', currency: 'USD' },
  exposedVia: ['http'],
  paymentMethods: ['x402'],
};

function paymentContext(): PaymentContext {
  return {
    requestId: 'req-1',
    resource: RESOURCE,
    amount: '0.01',
    currency: 'USD',
    requestedAt: new Date().toISOString(),
  };
}

describe('provider - SDK-boundary branches (mocked x402/facilitator)', () => {
  beforeEach(() => {
    verifyMock.mockReset();
    settleMock.mockReset();
  });

  function makeProvider(logger: Logger = NOOP_LOGGER) {
    return createX402PaymentProvider({
      network: 'eip155:31337',
      rpcUrl: RPC_URL,
      asset: ASSET,
      assetName: 'MockUSDC',
      assetVersion: '2',
      assetDecimals: 6,
      payTo: PAY_TO,
      facilitator: { mode: 'local', signerPrivateKey: BUYER_PRIVATE_KEY },
      logger,
    });
  }

  it('createRequirement falls back to the resource name when description is absent', async () => {
    const provider = makeProvider();
    const { description, ...resourceWithoutDescription } = RESOURCE;
    const requirement = await provider.createRequirement({
      ...paymentContext(),
      resource: resourceWithoutDescription,
    });
    // v2 keeps the description on the envelope's `resource`, not on the
    // requirement
    const envelope = requirement.challenge.envelope as { resource: Record<string, unknown> };
    expect(envelope.resource['description']).toBe(RESOURCE.name);
  });

  it('rejects at construction time for a non-integer or negative assetDecimals', async () => {
    expect(() => createX402PaymentProvider({ ...baseOptions(), assetDecimals: -1 })).toThrow();
    expect(() => createX402PaymentProvider({ ...baseOptions(), assetDecimals: 1.5 })).toThrow();

    function baseOptions() {
      return {
        network: 'eip155:31337',
        rpcUrl: RPC_URL,
        asset: ASSET,
        assetName: 'MockUSDC',
        assetVersion: '2',
        assetDecimals: 6,
        payTo: PAY_TO,
        facilitator: { mode: 'local' as const, signerPrivateKey: BUYER_PRIVATE_KEY },
      };
    }
  });

  it('rejects when the requirement has an empty accepts array', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const emptied = { ...requirement, challenge: { ...requirement.challenge, accepts: [] } };
    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement: emptied,
      submission: { method: 'x402', payload: 'irrelevant' },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('missing_payment_requirements');
  });

  it('rejects a malformed "to" address while "from" is valid', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    const decoded = JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
    decoded.payload.authorization.to = 'not-an-address';
    const tampered = Buffer.from(JSON.stringify(decoded)).toString('base64');

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: tampered },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_payload');
  });

  it('verify() returns verified with a replayKey when the SDK reports isValid', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    verifyMock.mockResolvedValueOnce({ isValid: true });

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
    });
    expect(result.status).toBe('verified');
    // Chain id, asset, payer and nonce of this authorization, and nothing else
    const { nonce } = JSON.parse(Buffer.from(proof, 'base64').toString('utf8')).payload
      .authorization;
    expect(result.replayKey).toBe(
      computeReplayKey({ chainId: 31337, asset: ASSET, from: BUYER_ADDRESS, nonce }),
    );
    expect(result.payer).toBe(BUYER_ADDRESS);
    expect(verifyMock).toHaveBeenCalledOnce();
  });

  it('hands the facilitator its own requirement, never the copy the buyer echoes back', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const offered = requirement.challenge.accepts[0] as Record<string, unknown>;
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: offered,
    });
    // Differences verify() tolerates in `accepted`: a mismatch in a compared
    // field is refused before the facilitator is called
    const decoded = JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
    decoded.accepted = {
      ...decoded.accepted,
      maxTimeoutSeconds: 9999,
      extra: { ...decoded.accepted.extra, clientNote: 'added by the client' },
    };
    const payload = Buffer.from(JSON.stringify(decoded)).toString('base64');
    verifyMock.mockResolvedValueOnce({ isValid: true });
    settleMock.mockResolvedValueOnce({
      success: true,
      transaction: `0x${'ab'.repeat(32)}`,
      network: 'eip155:31337',
    });

    const verification = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload },
    });
    await provider.settle({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload },
      verification,
    });

    expect(verifyMock.mock.calls[0]?.[1]).toEqual(offered);
    expect(settleMock.mock.calls[0]?.[1]).toEqual(offered);
  });

  it('forwards the payload without the resource the buyer echoed back', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    // SDK clients echo the challenge's `resource`, a `resource://` URL
    const decoded = JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
    decoded.resource = (requirement.challenge.envelope as { resource: unknown }).resource;
    const payload = Buffer.from(JSON.stringify(decoded)).toString('base64');
    verifyMock.mockResolvedValueOnce({ isValid: true });
    settleMock.mockResolvedValueOnce({
      success: true,
      transaction: `0x${'ab'.repeat(32)}`,
      network: 'eip155:31337',
    });

    const verification = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload },
    });
    await provider.settle({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload },
      verification,
    });

    expect(verification.status).toBe('verified');
    for (const call of [verifyMock.mock.calls[0], settleMock.mock.calls[0]]) {
      expect(call?.[0]).not.toHaveProperty('resource');
      expect(call?.[0]).toMatchObject({ x402Version: 2, payload: decoded.payload });
    }
  });

  it('verify() falls back to "invalid_payment" when the SDK gives no invalidReason', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    verifyMock.mockResolvedValueOnce({ isValid: false });

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe('invalid_payment');
  });

  it.each([
    ['unsupported characters', 'do not expose: secret', 'invalid_payment'],
    ['exactly 128 characters', 'x'.repeat(128), 'x'.repeat(128)],
    ['more than 128 characters', 'x'.repeat(129), 'invalid_payment'],
    [
      'the longest SDK reason',
      'invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction_too_high',
      'invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction_too_high',
    ],
    ['an empty value', '', 'invalid_payment'],
    ['only whitespace', '   ', 'invalid_payment'],
    ['surrounding whitespace', '  insufficient_funds  ', 'insufficient_funds'],
  ])('verify() normalizes a facilitator reason with %s', async (_case, invalidReason, expected) => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    verifyMock.mockResolvedValueOnce({ isValid: false, invalidReason });

    const result = await provider.verify({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe(expected);
  });

  it('verify() throws PAYMENT_PROVIDER_UNAVAILABLE when the SDK throws a non-connection error', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    verifyMock.mockRejectedValueOnce(new TypeError('something exploded'));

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

  it('verify() throws PAYMENT_PROVIDER_UNAVAILABLE when the SDK throws a connection-shaped error', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    verifyMock.mockRejectedValueOnce(new Error('fetch failed: ECONNREFUSED'));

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

  it('settle() returns settled with externalReference on SDK success', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    settleMock.mockResolvedValueOnce({
      success: true,
      transaction: `0x${'ab'.repeat(32)}`,
      network: 'eip155:31337',
      payer: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
    });

    const result = await provider.settle({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
      verification: {
        status: 'verified',
        provider: 'x402',
        amount: '0.01',
        currency: 'USD',
        network: 'eip155:31337',
        asset: ASSET,
        replayKey: '0xabc',
      },
    });
    expect(result.status).toBe('settled');
    expect(result.externalReference).toBe(`0x${'ab'.repeat(32)}`);
    expect(result.payee).toBe(PAY_TO);
    expect(result.network).toBe('eip155:31337');
    expect(result.asset).toBe(ASSET);
    expect(result.replayKey).toBe('0xabc');
    // The local chain's token has no symbol, so the resource's currency names it
    expect(result.currency).toBe('USD');
    expect(result.metadata).not.toHaveProperty('quote');
    expect(result.settledAt).toBeDefined();
  });

  it('settle() omits payer when the SDK success response does not include one', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    settleMock.mockResolvedValueOnce({
      success: true,
      transaction: `0x${'fe'.repeat(32)}`,
      network: 'eip155:31337',
    });

    const result = await provider.settle({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
      verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
    });
    expect(result.status).toBe('settled');
    expect(result.payer).toBeUndefined();
  });

  it('settle() returns rejected with the SDK errorReason on failure, defaulting when absent', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });

    settleMock.mockResolvedValueOnce({
      success: false,
      network: 'eip155:31337',
      errorReason: 'insufficient_funds',
      payer: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
    });
    const withReason = await provider.settle({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
      verification: {
        status: 'verified',
        provider: 'x402',
        amount: '0.01',
        currency: 'USD',
        asset: ASSET,
        replayKey: '0xdef',
      },
    });
    expect(withReason.status).toBe('rejected');
    expect(withReason.rejectionReason).toBe('insufficient_funds');
    expect(withReason.payer).toBe('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
    expect(withReason.asset).toBe(ASSET);
    expect(withReason.replayKey).toBe('0xdef');

    settleMock.mockResolvedValueOnce({ success: false, network: 'eip155:31337' });
    const withoutReason = await provider.settle({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
      verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
    });
    expect(withoutReason.status).toBe('rejected');
    expect(withoutReason.rejectionReason).toBe('settlement_failed');
  });

  it.each([
    ['unsupported characters', 'do not expose: secret', 'settlement_failed'],
    ['exactly 128 characters', 'x'.repeat(128), 'x'.repeat(128)],
    ['more than 128 characters', 'x'.repeat(129), 'settlement_failed'],
    ['an empty value', '', 'settlement_failed'],
    ['only whitespace', '   ', 'settlement_failed'],
    ['surrounding whitespace', '  insufficient_funds  ', 'insufficient_funds'],
  ])('settle() normalizes a facilitator reason with %s', async (_case, errorReason, expected) => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    settleMock.mockResolvedValueOnce({
      success: false,
      network: 'eip155:31337',
      errorReason,
    });

    const result = await provider.settle({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
      verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionReason).toBe(expected);
  });

  it('settle() rejects an on-chain revert but reports an unclassified throw as unavailable', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });

    settleMock.mockRejectedValueOnce(
      new ContractFunctionRevertedError({ abi: [], functionName: 'transferWithAuthorization' }),
    );
    const reverted = await provider.settle({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
      verification: {
        status: 'verified',
        provider: 'x402',
        amount: '0.01',
        currency: 'USD',
        network: 'eip155:31337',
        asset: ASSET,
        replayKey: '0xreverted',
      },
    });
    expect(reverted.status).toBe('rejected');
    expect(reverted.rejectionReason).toBe('transaction_reverted');
    expect(reverted.network).toBe('eip155:31337');
    expect(reverted.asset).toBe(ASSET);
    expect(reverted.replayKey).toBe('0xreverted');

    // viem's wrapper around a revert is still a revert
    settleMock.mockRejectedValueOnce(
      new ContractFunctionExecutionError(
        new ContractFunctionRevertedError({ abi: [], functionName: 'transferWithAuthorization' }),
        { abi: [], functionName: 'transferWithAuthorization' },
      ),
    );
    const wrapped = await provider.settle({
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402', payload: proof },
      verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
    });
    expect(wrapped.rejectionReason).toBe('transaction_reverted');

    // An unclassified throw leaves the broadcast unknown, so it must come back
    // as an unavailable provider, never a rejection. The same wrapper around an
    // RPC error is one of those.
    for (const thrown of [
      new TypeError('boom'),
      new ContractFunctionExecutionError(new BaseError('nonce too low'), {
        abi: [],
        functionName: 'transferWithAuthorization',
      }),
    ]) {
      settleMock.mockRejectedValueOnce(thrown);
      await expect(
        provider.settle({
          requestId: 'req-1',
          resource: RESOURCE,
          requirement,
          submission: { method: 'x402', payload: proof },
          verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
        }),
      ).rejects.toSatisfy(
        (error: unknown) => isCommerceError(error) && error.code === 'PAYMENT_PROVIDER_UNAVAILABLE',
      );
    }
  });

  it('settle() throws PAYMENT_PROVIDER_UNAVAILABLE when the SDK throws a connection-shaped error', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    settleMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:19321'));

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

  it.each<[string, string, string, string?]>([
    ['without a hash, as an unknown outcome', '', 'throws'],
    ['with a value that is not a hash, as an unknown outcome', 'not-a-hash', 'throws'],
    ['with a truncated hash, as an unknown outcome', '0xdeadbeef', 'throws'],
    ['with a hash, as a mined revert', `0x${'cd'.repeat(32)}`, 'rejected'],
    // The SDK's answer when the receipt wait failed and its pending store could
    // not record the broadcast
    [
      'with a hash for a broadcast it could not record, as an unknown outcome',
      `0x${'cd'.repeat(32)}`,
      'throws',
      'settlement_pending, but failed to persist for retry: store offline',
    ],
  ])(
    'settle() treats the SDK catch-all transaction failure %s',
    async (_label, transaction, outcome, errorMessage) => {
      const provider = makeProvider();
      const requirement = await provider.createRequirement(paymentContext());
      const proof = await createPaymentProof({
        buyerPrivateKey: BUYER_PRIVATE_KEY,
        accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
      });
      settleMock.mockResolvedValueOnce({
        success: false,
        errorReason: 'invalid_exact_evm_transaction_failed',
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        transaction,
        network: 'eip155:31337',
      });

      const settled = provider.settle({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402', payload: proof },
        verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
      });

      if (outcome === 'throws') {
        await expect(settled).rejects.toSatisfy(
          (err: unknown) => isCommerceError(err) && err.code === 'PAYMENT_PROVIDER_UNAVAILABLE',
        );
      } else {
        await expect(settled).resolves.toMatchObject({
          status: 'rejected',
          rejectionReason: 'invalid_exact_evm_transaction_failed',
        });
      }
    },
  );

  it('settle() records a reverted transaction on its rejection', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    const REVERTED_TX_HASH = `0x${'ef'.repeat(32)}`;
    settleMock.mockResolvedValueOnce({
      success: false,
      errorReason: 'invalid_exact_evm_transaction_failed',
      transaction: REVERTED_TX_HASH,
      network: 'eip155:31337',
    });

    await expect(
      provider.settle({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402', payload: proof },
        verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
      }),
    ).resolves.toMatchObject({
      status: 'rejected',
      rejectionReason: 'invalid_exact_evm_transaction_failed',
      externalReference: REVERTED_TX_HASH,
    });
  });

  // Only a reverted receipt proves a named transaction moved nothing. The SDK
  // reports a mined transfer whose Transfer log it cannot match as a failure.
  it.each([
    [
      'a mined transfer whose Transfer log did not match',
      'invalid_exact_evm_transfer_event_mismatch',
    ],
    ['a reason outside the SDK vocabulary', 'unexpected_settle_error'],
    ['no reason', undefined],
  ])(
    'settle() treats a failure naming a transaction with %s as an unknown outcome',
    async (_label, errorReason) => {
      const provider = makeProvider();
      const requirement = await provider.createRequirement(paymentContext());
      const proof = await createPaymentProof({
        buyerPrivateKey: BUYER_PRIVATE_KEY,
        accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
      });
      const MINED_TX_HASH = `0x${'12'.repeat(32)}`;
      settleMock.mockResolvedValueOnce({
        success: false,
        ...(errorReason !== undefined ? { errorReason } : {}),
        transaction: MINED_TX_HASH,
        network: 'eip155:31337',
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
        (err: unknown) =>
          isCommerceError(err) &&
          err.code === 'PAYMENT_PROVIDER_UNAVAILABLE' &&
          err.details?.['transactionHash'] === MINED_TX_HASH,
      );
    },
  );

  it('settle() attaches transactionHash to PAYMENT_PROVIDER_UNAVAILABLE when the broadcast succeeded but confirmation timed out', async () => {
    // `settlement_pending` means the transfer was broadcast and may be on-chain,
    // so it becomes an unavailable provider carrying the hash, never a
    // rejection
    const warn = vi.fn();
    const provider = makeProvider({ ...NOOP_LOGGER, warn });
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });

    const BROADCAST_TX_HASH = `0x${'ab'.repeat(32)}` as const;
    settleMock.mockResolvedValueOnce({
      success: false,
      errorReason: 'settlement_pending',
      transaction: BROADCAST_TX_HASH,
      network: 'eip155:31337',
      payer: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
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
      (err: unknown) =>
        isCommerceError(err) &&
        err.code === 'PAYMENT_PROVIDER_UNAVAILABLE' &&
        err.details?.['transactionHash'] === BROADCAST_TX_HASH,
    );
    // Keep the reported reason at warn for settlement diagnostics
    expect(warn).toHaveBeenCalledWith(
      { reportedReason: 'settlement_pending' },
      'x402 settle(): settlement was broadcast but could not be confirmed; outcome unknown',
    );
  });

  it('settle() omits transactionHash from PAYMENT_PROVIDER_UNAVAILABLE when the broadcast itself never happened', async () => {
    // The RPC failed before any broadcast, so there is no hash to report and
    // none may be invented
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    settleMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:19321'));

    await expect(
      provider.settle({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402', payload: proof },
        verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isCommerceError(err) &&
        err.code === 'PAYMENT_PROVIDER_UNAVAILABLE' &&
        err.details === undefined,
    );
  });

  it('settle() throws PAYMENT_INVALID when the decoded submission is not an exact/EVM payload', async () => {
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());

    await expect(
      provider.settle({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402', payload: 'not-decodable' },
        verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
      }),
    ).rejects.toSatisfy((err: unknown) => isCommerceError(err) && err.code === 'PAYMENT_INVALID');
  });
  // Check the structured `charge` outcome and the matching 2.12 result or error from `settle`
  describe('charge()', () => {
    const TX = `0x${'cd'.repeat(32)}`;
    const UNCLASSIFIED =
      'x402 provider: settlement failed with an unclassified error; outcome unknown';

    async function payBoth(answer: Record<string, unknown>) {
      const provider = makeProvider();
      const requirement = await provider.createRequirement(paymentContext());
      const proof = await createPaymentProof({
        buyerPrivateKey: BUYER_PRIVATE_KEY,
        accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
      });
      const context = {
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402' as const, payload: proof },
        verification: {
          status: 'verified' as const,
          provider: 'x402' as const,
          amount: '0.01',
          currency: 'USD',
          replayKey: '0xabc',
        },
      };
      settleMock.mockResolvedValue(answer);
      const charged = await provider.charge?.(context);
      const settled = await provider.settle(context).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      return { charged, settled };
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-18T00:00:00.000Z') });
      return () => vi.useRealTimers();
    });

    it('declares a separate, synchronous rail that may retry after a rejection', () => {
      expect(makeProvider().lifecycle).toEqual({
        verification: 'separate',
        settlement: 'synchronous',
        committed: 'on-charge',
        final: 'on-settled',
        uncertainOutcomes: ['not-submitted', 'unconfirmed'],
        retryAfterRejection: true,
      });
    });

    it.each([
      ['a settlement', { success: true, transaction: TX, network: 'eip155:31337' }, 'settled'],
      [
        'a transaction that failed on chain',
        {
          success: false,
          errorReason: 'invalid_exact_evm_transaction_failed',
          transaction: TX,
          network: 'eip155:31337',
        },
        'rejected',
      ],
      [
        'a refusal without a transaction',
        { success: false, errorReason: 'insufficient_funds', network: 'eip155:31337' },
        'rejected',
      ],
    ] as const)(
      'returns %s as a verdict carrying the result settle() returns',
      async (_, answer, status) => {
        const { charged, settled } = await payBoth(answer);

        expect(charged).toEqual({ status, result: expect.objectContaining({ status }) });
        expect(settled).toEqual({
          result: charged && 'result' in charged ? charged.result : undefined,
        });
      },
    );

    it.each([
      [
        'a broadcast it could not confirm',
        {
          success: false,
          errorReason: 'settlement_pending',
          transaction: TX,
          network: 'eip155:31337',
        },
        {
          status: 'unconfirmed',
          reason: 'x402 provider: settlement was broadcast but could not be confirmed',
          externalReference: TX,
        },
      ],
      [
        'a failure naming a transaction that may have moved funds',
        {
          success: false,
          errorReason: 'invalid_exact_evm_transfer_event_mismatch',
          transaction: TX,
          network: 'eip155:31337',
        },
        {
          status: 'unconfirmed',
          reason:
            'x402 provider: the facilitator reported a failed settlement with a transaction; outcome unknown',
          externalReference: TX,
        },
      ],
      [
        'a failed broadcast without a hash',
        {
          success: false,
          errorReason: 'invalid_exact_evm_transaction_failed: nonce too low',
          network: 'eip155:31337',
        },
        { status: 'unconfirmed', reason: UNCLASSIFIED },
      ],
      [
        'a success without a valid transaction',
        { success: true, transaction: '0x12', network: 'eip155:31337' },
        {
          status: 'unconfirmed',
          reason:
            'x402 provider: the facilitator reported a settlement without a valid transaction; outcome unknown',
        },
      ],
      [
        'a success on another network',
        { success: true, transaction: TX, network: 'eip155:8453' },
        {
          status: 'unconfirmed',
          reason:
            'x402 provider: the facilitator reported a settlement without a valid transaction; outcome unknown',
        },
      ],
    ] as const)(
      'reports %s as unconfirmed, where settle() throws it',
      async (_, answer, outcome) => {
        const { charged, settled } = await payBoth(answer);

        expect(settled).toEqual({ error: expect.any(Error) });
        const error = (settled as { error: unknown }).error;
        // Compare the attached cause with the error from legacy `settle`
        expect(charged).toEqual({ ...outcome, cause: error });
        expect(isCommerceError(error) && error.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
        expect((error as Error).message).toBe(outcome.reason);
        expect(isCommerceError(error) ? error.details : 'not a CommerceError').toEqual(
          'externalReference' in outcome
            ? { transactionHash: outcome.externalReference }
            : undefined,
        );
      },
    );

    it('reports a facilitator call that throws as unconfirmed, keeping its error in the cause chain', async () => {
      const unreachable = new Error('connect ECONNREFUSED 127.0.0.1:19321');
      settleMock.mockRejectedValue(unreachable);
      const provider = makeProvider();
      const requirement = await provider.createRequirement(paymentContext());
      const proof = await createPaymentProof({
        buyerPrivateKey: BUYER_PRIVATE_KEY,
        accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
      });

      const charged = await provider.charge?.({
        requestId: 'req-1',
        resource: RESOURCE,
        requirement,
        submission: { method: 'x402', payload: proof },
        verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
      });

      expect(charged).toEqual({
        status: 'unconfirmed',
        reason: 'x402 provider: local facilitator unreachable during settle()',
        cause: expect.any(Error),
      });
      expect((charged as { cause: unknown }).cause).toMatchObject({
        code: 'PAYMENT_PROVIDER_UNAVAILABLE',
        message: 'x402 provider: local facilitator unreachable during settle()',
        cause: unreachable,
      });
    });
  });
});

describe('provider - a failed signer call is classified as an outage or a verdict', () => {
  // The pinned SDK folds an RPC error inside verify() or settle() into an
  // ordinary negative result, as these mocks do. Only the provider's watched
  // signer can tell an outage from a bad payment. Most cases use the error
  // classes the pinned viem transport and receipt poll throw, because message
  // matching breaks across upgrades.
  beforeEach(() => {
    verifyMock.mockReset();
    settleMock.mockReset();
  });

  function makeProvider() {
    return createX402PaymentProvider({
      network: 'eip155:31337',
      rpcUrl: RPC_URL,
      asset: ASSET,
      assetName: 'MockUSDC',
      assetVersion: '2',
      assetDecimals: 6,
      payTo: PAY_TO,
      facilitator: { mode: 'local', signerPrivateKey: BUYER_PRIVATE_KEY },
    });
  }

  async function signerCall(method: SignerMethod): Promise<boolean> {
    try {
      await signer.current?.[method]({});
      return true;
    } catch {
      return false;
    }
  }

  async function payThroughFailingSigner(error: unknown, method: SignerMethod = 'readContract') {
    signer.error = error;
    verifyMock.mockImplementationOnce(async () =>
      (await signerCall(method))
        ? { isValid: true }
        : { isValid: false, invalidReason: 'invalid_exact_evm_signature' },
    );
    settleMock.mockImplementationOnce(async () =>
      (await signerCall(method))
        ? { success: true, transaction: `0x${'ab'.repeat(32)}`, network: 'eip155:31337' }
        : {
            success: false,
            errorReason: 'invalid_exact_evm_signature',
            transaction: '',
            network: 'eip155:31337',
          },
    );
    const provider = makeProvider();
    const requirement = await provider.createRequirement(paymentContext());
    const proof = await createPaymentProof({
      buyerPrivateKey: BUYER_PRIVATE_KEY,
      accepts: requirement.challenge.accepts[0] as Record<string, unknown>,
    });
    const context = {
      requestId: 'req-1',
      resource: RESOURCE,
      requirement,
      submission: { method: 'x402' as const, payload: proof },
    };
    return {
      verify: () => provider.verify(context),
      settle: () =>
        provider.settle({
          ...context,
          verification: { status: 'verified', provider: 'x402', amount: '0.01', currency: 'USD' },
        }),
    };
  }

  it.each([
    ['TimeoutError (fetch-level timeout)', () => new TimeoutError({ body: {}, url: RPC_URL })],
    [
      'HttpRequestError (wraps ECONNREFUSED and other fetch failures)',
      () => new HttpRequestError({ url: RPC_URL, body: {}, cause: new Error('ECONNREFUSED') }),
    ],
    [
      'WaitForTransactionReceiptTimeoutError (settle() broadcast, then the receipt poll gave up)',
      () => new WaitForTransactionReceiptTimeoutError({ hash: `0x${'ab'.repeat(32)}` }),
    ],
    // Outside viem's classes, so only the message identifies it
    ['raw connection error', () => new Error('connect ECONNREFUSED 127.0.0.1:8545')],
  ])(
    'reports a %s as PAYMENT_PROVIDER_UNAVAILABLE, never as a rejection',
    async (_label, makeError) => {
      const { verify, settle } = await payThroughFailingSigner(makeError());
      const unavailable = (err: unknown) =>
        isCommerceError(err) && err.code === 'PAYMENT_PROVIDER_UNAVAILABLE';

      await expect(verify()).rejects.toSatisfy(unavailable);
      await expect(settle()).rejects.toSatisfy(unavailable);
    },
  );

  it.each(SIGNER_METHODS)('watches %s for a transport failure', async (method) => {
    const { verify, settle } = await payThroughFailingSigner(
      new HttpRequestError({ url: RPC_URL, body: {}, cause: new Error('ECONNREFUSED') }),
      method,
    );
    const unavailable = (err: unknown) =>
      isCommerceError(err) && err.code === 'PAYMENT_PROVIDER_UNAVAILABLE';

    await expect(verify()).rejects.toSatisfy(unavailable);
    await expect(settle()).rejects.toSatisfy(unavailable);
  });

  it('still rejects the payment when a signer call fails for a reason other than transport', async () => {
    const { verify, settle } = await payThroughFailingSigner(new BaseError('execution reverted'));

    await expect(verify()).resolves.toMatchObject({
      status: 'rejected',
      rejectionReason: 'invalid_exact_evm_signature',
    });
    await expect(settle()).resolves.toMatchObject({
      status: 'rejected',
      rejectionReason: 'invalid_exact_evm_signature',
    });
  });
});
