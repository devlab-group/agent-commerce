/**
 * Run `mppx`'s own validator (`mppx/validation`) against the running gateway
 * over a real HTTP socket and record the exact checks that pass and fail.
 */
import { Receipt } from 'mppx';
import { Mppx } from 'mppx/client';
import { charge as clientCharge } from 'mppx/evm/client';
import {
  buildUrl,
  type CheckResult,
  type PaymentValidator,
  paymentSuccessLabel,
  validate,
} from 'mppx/validation';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BASE_SEPOLIA_CHAIN_ID,
  DEFAULT_REPORT,
  type MppStack,
  resetFacilitator,
  SETTLED_TX,
  startMppStack,
} from './support/gateway';

let stack: MppStack | undefined;

beforeEach(() => {
  resetFacilitator();
});

afterEach(async () => {
  await stack?.close();
  stack = undefined;
});

function buildPaymentValidator(current: MppStack): PaymentValidator {
  return async (baseUrl, endpoint, _verbose, options) => {
    const url = buildUrl(baseUrl, endpoint, options.query);
    const mppx = Mppx.create({
      methods: [clientCharge({ account: current.buyer })],
      polyfill: false,
    });
    const headers: Record<string, string> = {};
    for (const raw of options.extraHeaders ?? []) {
      const idx = raw.indexOf(':');
      if (idx > 0) headers[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim();
    }
    if (options.body !== undefined && !headers['content-type'] && !headers['Content-Type']) {
      headers['content-type'] = 'application/json';
    }
    const response = await mppx.fetch(url, {
      method: endpoint.method,
      headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
    });
    const results: CheckResult[] = [];
    if (response.status !== 200) {
      results.push({
        label: 'Payment: failed',
        detail: `HTTP ${response.status}`,
        severity: 'fail',
      });
      return { results, succeeded: false };
    }
    results.push({ label: paymentSuccessLabel, severity: 'pass' });

    const receipt = Receipt.fromResponse(response);
    const body = await response.json();
    if (
      receipt.status === 'success' &&
      receipt.method === 'evm' &&
      receipt.reference === SETTLED_TX &&
      (receipt as Receipt.Receipt & { chainId?: number }).chainId === BASE_SEPOLIA_CHAIN_ID &&
      typeof (receipt as Receipt.Receipt & { challengeId?: string }).challengeId === 'string'
    ) {
      results.push({ label: 'Payment-Receipt valid', detail: receipt.reference, severity: 'pass' });
    } else {
      results.push({
        label: 'Payment-Receipt valid',
        detail: JSON.stringify(receipt),
        severity: 'fail',
      });
    }
    if (JSON.stringify(body) !== JSON.stringify(DEFAULT_REPORT)) {
      results.push({ label: 'Response body delivered', severity: 'fail' });
    }
    return { results, succeeded: results.every((check) => check.severity !== 'fail') };
  };
}

describe('mppx validator against the gateway', () => {
  it('passes every challenge, error-handling and payment check; fails only excluded discovery', async () => {
    stack = await startMppStack();
    const result = await validate({
      url: stack.url,
      endpoint: 'POST:/api/resources/market_report/invoke',
      body: JSON.stringify({ query: 'validator' }),
      payment: buildPaymentValidator(stack),
    });

    // Discovery: gateway intentionally excludes the MPP discovery extension (`/openapi.json`) and `/llms.txt`
    expect(result.discovery.found).toBe(false);
    expect(result.discovery.checks.map((c) => ({ label: c.label, severity: c.severity }))).toEqual([
      { label: 'llms.txt found and nonempty', severity: 'suggested' },
      { label: 'Document found', severity: 'fail' },
    ]);

    expect(result.endpoints).toHaveLength(1);
    const endpoint = result.endpoints[0];
    if (endpoint === undefined) throw new Error('expected one validated endpoint');

    expect(endpoint.challenge.filter((c) => c.severity !== 'pass')).toEqual([]);
    expect(endpoint.challenge.map((c) => c.label)).toEqual([
      'Returns 402 without credentials',
      'WWW-Authenticate header present',
      'Challenge parseable',
      'Challenge has id',
      'Challenge has realm',
      'Challenge expires in the future',
      'Realm matches server hostname',
      'Valid recipient address',
      'Valid currency address',
      'Amount is valid integer string',
      'Has chainId',
    ]);

    expect(endpoint.errorHandling.filter((c) => c.severity !== 'pass')).toEqual([]);
    expect(endpoint.errorHandling.map((c) => c.label)).toEqual([
      'Malformed credential returns 402',
      'Error response includes fresh challenge',
    ]);

    expect(endpoint.paymentSucceeded).toBe(true);
    expect(endpoint.payment.filter((c) => c.severity !== 'pass')).toEqual([]);
    expect(endpoint.payment.map((c) => c.label)).toEqual([
      paymentSuccessLabel,
      'Payment-Receipt valid',
    ]);

    // The single recorded failure across the entire run is the excluded `/openapi.json` discovery doc
    expect(result.summary).toEqual({
      passed: 15,
      failed: 1,
      warnings: 0,
      suggested: 1,
      skipped: 0,
    });
  });

  it('validates a two-rail (x402 + MPP) resource cleanly, recognizing both x402 and MPP headers', async () => {
    stack = await startMppStack({ includeX402: true, railOrder: ['x402', 'mpp'] });
    const result = await validate({
      url: stack.url,
      endpoint: 'POST:/api/resources/market_report/invoke',
      body: JSON.stringify({ query: 'dual-rail' }),
      headers: ['Accept-Payment: evm/charge'],
      payment: buildPaymentValidator(stack),
    });

    const endpoint = result.endpoints[0];
    if (endpoint === undefined) throw new Error('expected one validated endpoint');
    expect(endpoint.challenge.filter((c) => c.severity !== 'pass')).toEqual([]);
    expect(endpoint.challenge.map((c) => c.label)).toContain('x402 payment challenge');
    expect(endpoint.errorHandling.filter((c) => c.severity !== 'pass')).toEqual([]);
    expect(endpoint.paymentSucceeded).toBe(true);
  });

  it('validates a two-rail (x402 + MPP) resource even without Accept-Payment', async () => {
    stack = await startMppStack({ includeX402: true, railOrder: ['x402', 'mpp'] });
    const result = await validate({
      url: stack.url,
      endpoint: 'POST:/api/resources/market_report/invoke',
      body: JSON.stringify({ query: 'dual-rail-default' }),
      payment: buildPaymentValidator(stack),
    });

    const endpoint = result.endpoints[0];
    if (endpoint === undefined) throw new Error('expected one validated endpoint');
    expect(endpoint.challenge.filter((c) => c.severity !== 'pass')).toEqual([]);
    expect(endpoint.challenge.map((c) => c.label)).toContain('x402 payment challenge');
    expect(endpoint.errorHandling.filter((c) => c.severity !== 'pass')).toEqual([]);
    expect(endpoint.paymentSucceeded).toBe(true);
  });
});
