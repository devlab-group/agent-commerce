import { describe, expect, it } from 'vitest';
import {
  matchUcpRoute,
  merchantHeaders,
  toResourceInput,
  withoutInactiveFields,
} from '../../../src/protocols/ucp/requests';
import { COMPLETE_REQUEST, CREATE_REQUEST, UPDATE_REQUEST } from './fixtures';

describe('matchUcpRoute', () => {
  it.each([
    ['POST', '/ucp/checkout-sessions', 'createCheckout', '/checkout-sessions', undefined],
    ['GET', '/ucp/checkout-sessions/c1', 'getCheckout', '/checkout-sessions/c1', 'c1'],
    ['PUT', '/ucp/checkout-sessions/c1', 'updateCheckout', '/checkout-sessions/c1', 'c1'],
    [
      'POST',
      '/ucp/checkout-sessions/c1/complete',
      'completeCheckout',
      '/checkout-sessions/c1/complete',
      'c1',
    ],
    [
      'POST',
      '/ucp/checkout-sessions/c1/cancel',
      'cancelCheckout',
      '/checkout-sessions/c1/cancel',
      'c1',
    ],
    ['GET', '/ucp/orders/o1', 'getOrder', '/orders/o1', 'o1'],
    // Encoding and query parameters must leave the idempotency scope unchanged
    ['GET', '/ucp/checkout-sessions/%63%31?x=1', 'getCheckout', '/checkout-sessions/c1', 'c1'],
    ['GET', '/ucp/orders/a%2Fb', 'getOrder', '/orders/a%2Fb', 'a/b'],
  ])('%s %s is %s', (method, url, operation, path, id) => {
    expect(matchUcpRoute(method, url, '/ucp')).toEqual({
      ok: true,
      operation,
      path,
      ...(id !== undefined ? { id } : {}),
    });
  });

  it.each([
    '/ucp',
    '/ucp/',
    '/ucp/orders',
    '/ucp/checkout-sessions/c1/refund',
    '/ucp/checkout-sessions/c1/complete/again',
    '/ucp/checkout-sessions%2F%7Bid%7D',
    '/ucp/orders/%0A',
    '/ucp/orders/%E0%A4%A',
    `/ucp/orders/${'a'.repeat(513)}`,
    '/ucporders/o1',
    undefined,
  ])('answers 404 for %s', (url) => {
    expect(matchUcpRoute('GET', url, '/ucp')).toMatchObject({ ok: false, status: 404 });
  });

  it.each([
    ['GET', '/ucp/checkout-sessions', 'POST'],
    ['POST', '/ucp/checkout-sessions/c1', 'GET, PUT'],
    ['GET', '/ucp/checkout-sessions/c1/complete', 'POST'],
    ['DELETE', '/ucp/orders/o1', 'GET'],
  ])('answers 405 for %s %s and allows %s', (method, url, allow) => {
    expect(matchUcpRoute(method, url, '/ucp')).toMatchObject({
      ok: false,
      status: 405,
      body: { code: 'method_not_allowed' },
      headers: { allow },
    });
  });
});

describe('toResourceInput', () => {
  const route = (operation: Parameters<typeof toResourceInput>[0]['operation'], id?: string) => ({
    ok: true as const,
    operation,
    path: '/unused',
    ...(id !== undefined ? { id } : {}),
  });

  it('puts the ID under path and the request under body', () => {
    expect(toResourceInput(route('createCheckout'), CREATE_REQUEST, [])).toEqual({
      ok: true,
      input: { body: CREATE_REQUEST },
    });
    expect(toResourceInput(route('completeCheckout', 'c1'), COMPLETE_REQUEST, [])).toEqual({
      ok: true,
      input: { path: { id: 'c1' }, body: COMPLETE_REQUEST },
    });
    expect(toResourceInput(route('cancelCheckout', 'c1'), { reason: 'x' }, [])).toEqual({
      ok: true,
      input: { path: { id: 'c1' } },
    });
  });

  it('checks each operation against its own schema', () => {
    expect(toResourceInput(route('updateCheckout', 'c1'), UPDATE_REQUEST, []).ok).toBe(true);
    expect(toResourceInput(route('completeCheckout', 'c1'), {}, [])).toMatchObject({
      status: 400,
      body: { content: 'The request body is invalid at $.payment (required).' },
    });
    for (const body of [[], null, 'text', 1]) {
      expect(toResourceInput(route('createCheckout'), body, [])).toMatchObject({
        status: 400,
        body: { code: 'invalid_request' },
      });
    }
  });
});

it.each([
  [[], { id: 1 }],
  [['discount'], { id: 1, discounts: 2 }],
  [['fulfillment'], { id: 1, fulfillment: 3 }],
  [['discount', 'fulfillment'], { id: 1, discounts: 2, fulfillment: 3 }],
] as const)('withoutInactiveFields keeps the fields of %j', (extensions, expected) => {
  expect(withoutInactiveFields({ id: 1, discounts: 2, fulfillment: 3 }, extensions)).toEqual(
    expected,
  );
});

describe('merchantHeaders', () => {
  const caller = {
    identityUrl: 'https://platform.example/ucp',
    profileUrl: 'https://platform.example/ucp-2',
  };

  it("names the platform and its profile by their registered URLs and ignores the caller's", () => {
    const sent = {
      'ucp-agent': 'profile="https://evil.example"',
      'agent-platform-profile': 'https://evil.example',
      cookie: 'a=b',
    };

    expect(merchantHeaders(sent, caller)).toEqual({
      'ucp-agent': 'profile="https://platform.example/ucp"',
      'agent-platform-profile': 'https://platform.example/ucp-2',
    });
  });

  it.each([
    ['1024 characters', 'a'.repeat(1024), true],
    ['1025 characters', 'a'.repeat(1025), false],
    ['nothing', '', false],
    ['text outside ASCII', 'café', false],
  ])('forwards a language or request ID of %s: %s', (_label, value, kept) => {
    const forwarded = merchantHeaders({ 'accept-language': value, 'request-id': value }, caller);

    expect([forwarded['accept-language'], forwarded['request-id']]).toEqual(
      kept ? [value, value] : [undefined, undefined],
    );
  });
});
