// Convert payment-required outcomes to the 402 envelope used by adapters
import { describe, expect, it } from 'vitest';
import {
  type PaymentMethodName,
  type PaymentRequiredOutcome,
  type PaymentRequirement,
  toPaymentRequiredEnvelope,
} from '../../../../src/core';

const requirement = (provider: PaymentMethodName): PaymentRequirement => ({
  id: `requirement-${provider}`,
  requestId: 'req-1',
  resourceId: 'res-1',
  provider,
  amount: '0.01',
  currency: 'USDC',
  destination: `payee-${provider}`,
  network: 'eip155:84532',
  challenge: { provider, version: '1', accepts: [{ rail: provider }], envelope: { provider } },
  metadata: { internal: true },
});
const payment = (provider: PaymentMethodName) => ({
  provider,
  version: '1',
  amount: '0.01',
  currency: 'USDC',
  destination: `payee-${provider}`,
  network: 'eip155:84532',
  accepts: [{ rail: provider }],
  envelope: { provider },
});
const outcome = (extra: Partial<PaymentRequiredOutcome> = {}): PaymentRequiredOutcome => ({
  kind: 'payment-required',
  requestId: 'req-1',
  resourceId: 'res-1',
  requirement: requirement('x402'),
  ...extra,
});
const base = {
  status: 'payment-required',
  code: 'PAYMENT_REQUIRED',
  requestId: 'req-1',
  resourceId: 'res-1',
};

describe('toPaymentRequiredEnvelope', () => {
  it('describes one offer as `payment`, with no offer list or reason', () => {
    expect(toPaymentRequiredEnvelope(outcome())).toStrictEqual({
      ...base,
      message:
        'Payment of 0.01 USDC is required for resource "res-1". Retry with a x402 payment proof.',
      payment: payment('x402'),
    });
  });

  it('lists every offer, the first also as `payment`, without provider metadata', () => {
    const offers = [requirement('x402'), requirement('mpp')];

    expect(toPaymentRequiredEnvelope(outcome({ offers }))).toStrictEqual({
      ...base,
      message:
        'Payment of 0.01 USDC is required for resource "res-1". Retry with a payment proof for one of: x402, mpp.',
      payment: payment('x402'),
      offers: [payment('x402'), payment('mpp')],
    });
  });

  it('repeats why the submitted proof selected no offer', () => {
    expect(
      toPaymentRequiredEnvelope(outcome({ reason: 'payment_method_not_offered' })),
    ).toMatchObject({ ...base, reason: 'payment_method_not_offered' });
  });
});
