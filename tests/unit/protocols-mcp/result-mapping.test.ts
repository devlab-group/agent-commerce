import { describe, expect, it } from 'vitest';
import {
  CommerceError,
  DELIVERY_SUMMARY_META_KEY,
  type DeliveredOutcome,
  type PaymentRequiredOutcome,
} from '../../../src/core';
import {
  AUTHORIZATION_RECEIPT_DETAIL,
  AUTHORIZATION_RECEIPT_META_KEY,
} from '../../../src/core/domain/wire';
import { errorResult, mapOutcome } from '../../../src/protocols/mcp/result-mapping';

describe('errorResult', () => {
  // Finished replays return a fresh challenge with the paid network's replay code
  it.each([
    ['near:testnet', 'invalid_exact_near_payload_delegate_action_nonce_already_used'],
    ['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', 'duplicate_settlement'],
    ['eip155:84532', 'invalid_exact_evm_nonce_already_used'],
  ])('gives an x402 replay on %s its family code', (network, code) => {
    const replay = new CommerceError(
      'PAYMENT_REPLAYED',
      'Payment authorization has already been used',
      {
        httpStatus: 402,
        details: { attemptStatus: 'settled', network, challenge: { x402Version: 2, accepts: [] } },
      },
    );

    const result = errorResult(replay, 'x402');

    expect(result._meta?.['x402/error']).toMatchObject({ error: code });
  });
});

describe('the authorization receipt on a tool result', () => {
  const RECEIPT = 'eyJhbGciOiJFUzI1NiJ9.eyJzdGF0dXMiOiJzdWNjZXNzIn0.c2ln';
  const delivered: DeliveredOutcome = {
    kind: 'delivered',
    requestId: 'req-1',
    resourceId: 'report',
    backendStatus: 200,
    body: { ok: true },
    durationMs: 1,
    receipt: {
      id: 'rcpt-1',
      requestId: 'req-1',
      resourceId: 'report',
      deliveredAt: '2026-01-01T00:00:00.000Z',
      backendStatus: 200,
      authorization: { method: 'ap2', reference: 'sha256:R', metadata: { signedReceipt: RECEIPT } },
    },
  };

  it('puts the receipt beside the delivery summary, redelivered or not', () => {
    for (const outcome of [delivered, { ...delivered, redelivered: true as const }]) {
      const meta = mapOutcome(outcome)._meta;
      expect(meta?.[AUTHORIZATION_RECEIPT_META_KEY]).toBe(RECEIPT);
      expect(meta?.[DELIVERY_SUMMARY_META_KEY]).toMatchObject({ resourceId: 'report' });
    }
  });

  it('puts a refusal receipt in the error result meta, not its envelope', () => {
    const refusal = new CommerceError('AUTHORIZATION_INVALID', 'Mandate refused', {
      details: { reason: 'expired', [AUTHORIZATION_RECEIPT_DETAIL]: RECEIPT },
    });

    const result = errorResult(refusal);

    expect(result.isError).toBe(true);
    expect(result._meta).toEqual({ [AUTHORIZATION_RECEIPT_META_KEY]: RECEIPT });
    expect(result.structuredContent).toMatchObject({ details: { reason: 'expired' } });
    expect(JSON.stringify(result.structuredContent)).not.toContain(RECEIPT);
    expect(JSON.stringify(result.content)).not.toContain(RECEIPT);
  });

  it('keeps the x402 settlement meta beside a receipt on a backend failure', () => {
    const failed = new CommerceError('BACKEND_ERROR', 'Backend failed', {
      details: {
        payment: {
          status: 'settled',
          provider: 'x402',
          currency: 'USDC',
          network: 'eip155:31337',
          externalReference: '0xabc',
        },
        [AUTHORIZATION_RECEIPT_DETAIL]: RECEIPT,
      },
    });

    const meta = errorResult(failed, 'x402')._meta;

    expect(meta?.[AUTHORIZATION_RECEIPT_META_KEY]).toBe(RECEIPT);
    expect(meta?.['x402/payment-response']).toMatchObject({ success: true });
  });

  it('carries no receipt on a payment-required result or a delivery without one', () => {
    const { authorization: _, ...unsigned } = delivered.receipt;
    const required: PaymentRequiredOutcome = {
      kind: 'payment-required',
      requestId: 'req-1',
      resourceId: 'report',
      requirement: {
        id: 'req-1',
        requestId: 'req-1',
        resourceId: 'report',
        provider: 'x402',
        amount: '0.01',
        currency: 'USDC',
        destination: '0x1111111111111111111111111111111111111111',
        network: 'eip155:31337',
        challenge: { provider: 'x402', version: '2', accepts: [], envelope: { x402Version: 2 } },
      },
    };

    expect(mapOutcome(required)._meta).not.toHaveProperty(AUTHORIZATION_RECEIPT_META_KEY);
    expect(mapOutcome({ ...delivered, receipt: unsigned })._meta).not.toHaveProperty(
      AUTHORIZATION_RECEIPT_META_KEY,
    );
    expect(errorResult(new CommerceError('BACKEND_ERROR', 'x'))._meta).toBeUndefined();
  });
});
