/**
 * Check the response the platform receives and whether a retry can reach
 * the merchant. Expected responses follow the pinned UCP sections on error
 * codes, protocol errors and business outcomes.
 */
import { describe, expect, it } from 'vitest';
import { CommerceError } from '../../../src/core';
import { BackendErrorResponse } from '../../../src/core/execution/backend-http';
import type { UcpOperation } from '../../../src/protocols/ucp/constants';
import { fromMerchantError, fromMerchantResponse } from '../../../src/protocols/ucp/responses';
import { validateUcpDocument } from '../../../src/protocols/ucp/validation';
import { CHECKOUT_RESPONSE, ORDER_RESPONSE } from './fixtures';

const VERSION = '2026-04-08';
const UCP = {
  version: VERSION,
  capabilities: { 'dev.ucp.shopping.checkout': [{ version: VERSION }] },
};
const CONFIGURED = { 'com.google.pay': [{ id: 'configured', version: '2026-01-11' }] };
const { ucp: _checkoutUcp, ...CHECKOUT } = CHECKOUT_RESPONSE;
const { ucp: _orderUcp, ...ORDER } = ORDER_RESPONSE;
const MESSAGE = {
  type: 'error',
  code: 'item_unavailable',
  content: 'Sold out',
  severity: 'unrecoverable',
};

const respond = (operation: UcpOperation, backendStatus: number, body: unknown) =>
  fromMerchantResponse(
    operation,
    { backendStatus, body },
    { ucp: UCP, extensions: [] },
    CONFIGURED,
  );

describe('fromMerchantResponse', () => {
  // Only a successful createCheckout returns 201 to the platform
  it.each<[UcpOperation, number, number]>([
    ['createCheckout', 201, 201],
    ['createCheckout', 200, 201],
    ['getCheckout', 200, 200],
    ['updateCheckout', 200, 200],
    ['updateCheckout', 201, 200],
    ['completeCheckout', 200, 200],
    ['completeCheckout', 201, 200],
    ['cancelCheckout', 200, 200],
  ])('relays a %s checkout on the merchant status %i as %i', (operation, backend, status) => {
    expect(respond(operation, backend, CHECKOUT)).toEqual({
      answer: {
        status,
        body: { ...CHECKOUT, ucp: { ...UCP, payment_handlers: CONFIGURED } },
      },
      claim: 'completed',
    });
  });

  it('replaces the version and capabilities the merchant wrote, and keeps its payment handlers', () => {
    const own = { 'com.shop.pay': [{ id: 'own', version: '2026-01-11' }] };
    const { answer } = respond('getCheckout', 200, {
      ...CHECKOUT,
      ucp: { version: '1999-01-01', capabilities: { 'com.x.y': [] }, payment_handlers: own },
    });

    expect(answer.body).toEqual({ ...CHECKOUT, ucp: { ...UCP, payment_handlers: own } });
  });

  it('keeps an empty handler list, which says that none fits this cart', () => {
    const { answer } = respond('getCheckout', 200, { ...CHECKOUT, ucp: { payment_handlers: {} } });

    expect(answer.body).toEqual({ ...CHECKOUT, ucp: { ...UCP, payment_handlers: {} } });
  });

  it('removes credentials from the payment handlers the merchant wrote', () => {
    const handler = { id: 'own', version: '2026-01-11' };
    const { answer } = respond('getCheckout', 200, {
      ...CHECKOUT,
      ucp: {
        payment_handlers: {
          'com.shop.pay': [
            {
              ...handler,
              credential: 'secret',
              config: { mode: 'live', credential: { token: 't' } },
            },
          ],
        },
      },
    });

    expect(answer.body).toEqual({
      ...CHECKOUT,
      ucp: {
        ...UCP,
        payment_handlers: { 'com.shop.pay': [{ ...handler, config: { mode: 'live' } }] },
      },
    });
  });

  it('writes no payment handlers into an order', () => {
    const { answer } = respond('getOrder', 200, { ...ORDER, ucp: { payment_handlers: {} } });

    expect(answer).toEqual({ status: 200, body: { ...ORDER, ucp: UCP } });
  });

  it.each<[UcpOperation, number]>([
    ['createCheckout', 201],
    ['createCheckout', 200],
    ['completeCheckout', 200],
    ['completeCheckout', 201],
    ['getOrder', 200],
  ])('answers 200 for an error envelope on %s (merchant status %i)', (operation, status) => {
    const { answer, claim } = respond(operation, status, {
      ucp: { version: '1999-01-01', status: 'error' },
      messages: [MESSAGE],
    });

    expect(answer).toEqual({
      status: 200,
      body: { ucp: { ...UCP, status: 'error' }, messages: [MESSAGE] },
    });
    expect(claim).toBe('completed');
  });

  it.each<[string, UcpOperation, number, unknown, object]>([
    [
      'a 202, which leaves the outcome open',
      'completeCheckout',
      202,
      CHECKOUT,
      { reason: 'unexpected-backend-status', backendStatus: 202 },
    ],
    [
      'a 204',
      'cancelCheckout',
      204,
      '',
      { reason: 'unexpected-backend-status', backendStatus: 204 },
    ],
    ['text', 'getCheckout', 200, '<html>', { reason: 'backend-response-not-a-json-object' }],
    ['an array', 'getCheckout', 200, [CHECKOUT], { reason: 'backend-response-not-a-json-object' }],
    [
      'a checkout without totals',
      'getCheckout',
      200,
      { ...CHECKOUT, totals: undefined },
      { reason: 'backend-response-not-ucp', path: '$.totals', keyword: 'required' },
    ],
    [
      'an order without a checkout ID',
      'getOrder',
      200,
      { ...ORDER, checkout_id: undefined },
      { reason: 'backend-response-not-ucp', path: '$.checkout_id', keyword: 'required' },
    ],
    [
      'an error envelope without messages',
      'getCheckout',
      200,
      { ucp: { status: 'error' }, messages: [] },
      { reason: 'backend-response-not-ucp', path: '$.messages', keyword: 'minItems' },
    ],
  ])('never relays %s', (_label, operation, status, body, problem) => {
    expect(respond(operation, status, body)).toEqual({
      answer: expect.objectContaining({
        status: 500,
        body: { code: 'merchant_error', content: expect.not.stringContaining('html') },
      }),
      claim: 'unresolved',
      problem,
    });
  });

  it('never relays malformed payment handlers', () => {
    const { answer, claim } = respond('getCheckout', 200, {
      ...CHECKOUT,
      ucp: { payment_handlers: { 'com.shop.pay': [{ version: '2026-01-11' }] } },
    });

    expect([answer.status, claim]).toEqual([500, 'unresolved']);
  });

  const escalation = {
    ...CHECKOUT,
    status: 'requires_escalation',
    continue_url: 'https://shop.example/checkout/1',
    messages: [{ ...MESSAGE, severity: 'requires_buyer_input' }],
  };
  const taxed = (lines: readonly number[]) => ({
    ...CHECKOUT,
    totals: [
      { type: 'subtotal', amount: 5000 },
      {
        type: 'tax',
        amount: 400,
        lines: lines.map((amount) => ({ display_text: 'Tax', amount })),
      },
      { type: 'total', amount: 5400 },
    ],
  });

  it.each<[string, object, readonly string[] | undefined]>([
    ['a complete escalation', escalation, undefined],
    [
      'an escalation for review',
      { ...escalation, messages: [{ ...MESSAGE, severity: 'requires_buyer_review' }] },
      undefined,
    ],
    [
      'an escalation to an http URL',
      { ...escalation, continue_url: 'http://shop.example/' },
      ['requires_escalation needs an https continue_url'],
    ],
    [
      'an escalation without a buyer message',
      { ...escalation, messages: [MESSAGE] },
      ['requires_escalation needs a requires_buyer_input or requires_buyer_review message'],
    ],
    ['another status without either', CHECKOUT, undefined],
    ['lines that add up', taxed([150, 250]), undefined],
    ['no lines', taxed([]), undefined],
    [
      'lines that do not add up',
      taxed([150, 249]),
      ['the lines of a total must add up to its amount'],
    ],
  ])('relays %s and reports the rules it breaks', (_label, body, rules) => {
    const { answer, claim, problem } = respond('completeCheckout', 200, body);

    expect([answer.status, claim]).toEqual([200, 'completed']);
    expect(problem).toEqual(rules === undefined ? undefined : { reason: 'breaks-ucp-rule', rules });
  });
});

const merchantStatus = (status: number, headers: Record<string, string> = {}) =>
  new CommerceError('BACKEND_ERROR', 'Backend responded', {
    details: { status },
    cause: new BackendErrorResponse(status, { detail: 'merchant secret' }, headers),
  });

const failed = (operation: UcpOperation, error: CommerceError) =>
  fromMerchantError(operation, error, UCP);

describe('fromMerchantError', () => {
  // UCP defines `unrecoverable` as "No resource exists to act on". Using it
  // for an existing checkout could prompt a duplicate purchase.
  it.each<[number, UcpOperation, string, string]>([
    [404, 'getOrder', 'not_found', 'unrecoverable'],
    [410, 'getOrder', 'not_found', 'unrecoverable'],
    [403, 'getOrder', 'unauthorized', 'unrecoverable'],
    [403, 'getCheckout', 'unauthorized', 'unrecoverable'],
    [409, 'createCheckout', 'conflict', 'unrecoverable'],
    [409, 'updateCheckout', 'conflict', 'recoverable'],
    [409, 'completeCheckout', 'conflict', 'recoverable'],
    [409, 'cancelCheckout', 'conflict', 'recoverable'],
  ])('turns a merchant %i on %s into a 200 with %s, %s', (status, operation, code, severity) => {
    const { answer, claim } = failed(operation, merchantStatus(status));

    expect(answer).toEqual({
      status: 200,
      body: {
        ucp: { ...UCP, status: 'error' },
        messages: [{ type: 'error', code, content: expect.any(String), severity }],
      },
    });
    expect(validateUcpDocument('errorResponse', answer.body)).toBeUndefined();
    expect(claim).toBe('completed');
  });

  it.each([400, 422])('turns a merchant %i into a 400', (status) => {
    const { answer, claim } = failed('updateCheckout', merchantStatus(status));

    expect(answer).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    expect(claim).toBe('completed');
  });

  it.each([
    ['a merchant 401', merchantStatus(401)],
    ['a merchant 403 on a change', merchantStatus(403)],
    ['a merchant 405', merchantStatus(405)],
    ['a merchant 500', merchantStatus(500)],
    ['a merchant 503 on a change', merchantStatus(503)],
    ['a timeout', new CommerceError('BACKEND_TIMEOUT', 'slow')],
    ['a dropped connection', new CommerceError('BACKEND_ERROR', 'transport')],
    ['an unexpected error', new CommerceError('INTERNAL_ERROR', 'bug')],
    ['a storage error', new CommerceError('STORAGE_ERROR', 'disk')],
  ])('keeps the outcome open after %s', (_label, error) => {
    const { answer, claim } = failed('completeCheckout', error);

    expect(answer).toMatchObject({ status: 500, body: { code: 'merchant_error' } });
    expect(answer.headers).toBeUndefined();
    expect(claim).toBe('unresolved');
  });

  it('invites a retry of a read when the merchant answers 503', () => {
    for (const operation of ['getCheckout', 'getOrder'] as const) {
      const { answer } = failed(operation, merchantStatus(503, { 'retry-after': '12' }));

      expect(answer).toMatchObject({
        status: 503,
        body: { code: 'service_unavailable' },
        headers: { 'retry-after': '12' },
      });
    }
  });

  it.each([
    ['7', '7'],
    ['0', '1'],
    ['86400', '300'],
    ['Wed, 21 Oct 2026 07:28:00 GMT', '5'],
    [undefined, '5'],
  ])('relays a merchant 429 with Retry-After %s as %s, and lets a retry run', (sent, relayed) => {
    const { answer, claim } = failed(
      'completeCheckout',
      merchantStatus(429, sent !== undefined ? { 'retry-after': sent } : {}),
    );

    expect(answer).toMatchObject({
      status: 429,
      body: { code: 'rate_limited' },
      headers: { 'retry-after': relayed },
    });
    expect(claim).toBe('released');
  });

  it.each<[CommerceError['code'], number, string]>([
    ['INPUT_INVALID', 400, 'invalid_request'],
    ['GATEWAY_BUSY', 503, 'service_unavailable'],
    ['RESOURCE_NOT_FOUND', 500, 'internal_error'],
    ['CONFIG_INVALID', 500, 'internal_error'],
    ['PAYMENT_PROVIDER_UNAVAILABLE', 500, 'internal_error'],
  ])('lets a retry run after %s, which precedes the merchant call', (code, status, wireCode) => {
    const { answer, claim } = failed('completeCheckout', new CommerceError(code, 'internal text'));

    expect(answer).toMatchObject({ status, body: { code: wireCode } });
    expect(claim).toBe('released');
  });

  it('never repeats the merchant body or an internal message', () => {
    for (const status of [400, 401, 403, 404, 409, 429, 500, 503]) {
      const { answer } = failed('getCheckout', merchantStatus(status));

      expect(JSON.stringify(answer)).not.toMatch(/merchant secret|Backend responded/);
    }
  });
});
