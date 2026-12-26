import { describe, expect, it } from 'vitest';
import { negotiateUcp } from '../../../src/protocols/ucp/negotiation';
import { buildUcpProfile } from '../../../src/protocols/ucp/profile';
import { validateUcpDocument } from '../../../src/protocols/ucp/validation';
import { EC_KEY, platformProfile } from './fixtures';

const MINIMAL = {
  publicBaseUrl: 'https://shop.example',
  mountPath: '/ucp',
  paymentHandlers: {},
};
const checkoutOnly = buildUcpProfile(MINIMAL);
const everything = buildUcpProfile({
  ...MINIMAL,
  discount: true,
  fulfillment: true,
  orders: true,
  signingKeys: [EC_KEY],
});

const V = [{ version: '2026-04-08' }];

describe('capabilities both sides support', () => {
  it('answers a checkout with checkout and its shared extensions, never orders', () => {
    expect(negotiateUcp(everything, platformProfile(), 'checkout')).toEqual({
      ok: true,
      ucp: {
        version: '2026-04-08',
        capabilities: {
          'dev.ucp.shopping.checkout': V,
          'dev.ucp.shopping.discount': V,
          'dev.ucp.shopping.fulfillment': V,
        },
      },
      extensions: ['discount', 'fulfillment'],
    });
  });

  it('answers an order read with orders alone', () => {
    expect(negotiateUcp(everything, platformProfile(), 'order')).toEqual({
      ok: true,
      ucp: { version: '2026-04-08', capabilities: { 'dev.ucp.shopping.order': V } },
      extensions: [],
    });
  });

  it.each([
    ['the platform does not', everything, platformProfile(['checkout', 'fulfillment'])],
    ['the merchant does not', checkoutOnly, platformProfile(['checkout', 'discount'])],
  ])('leaves out an extension %s support', (_case, business, platform) => {
    const result = negotiateUcp(business, platform, 'checkout');
    expect(result.ok && result.extensions).not.toContain('discount');
    expect(result.ok && result.ucp.capabilities).not.toHaveProperty(['dev.ucp.shopping.discount']);
  });

  it('finds the shared version among several, and ignores capabilities it does not know', () => {
    const { ucp } = platformProfile(['checkout', 'cart']);
    const capabilities = {
      ...ucp.capabilities,
      'dev.ucp.shopping.checkout': [{ version: '2026-08-25' }, { version: '2026-04-08' }],
      'dev.ucp.shopping.discount': [{ version: '2026-08-25' }],
    };

    expect(negotiateUcp(everything, { ucp: { ...ucp, capabilities } }, 'checkout')).toEqual({
      ok: true,
      ucp: { version: '2026-04-08', capabilities: { 'dev.ucp.shopping.checkout': V } },
      extensions: [],
    });
  });
});

describe('refusals', () => {
  it.each(['2026-01-23', '2026-08-25'])(
    'answers 422 version_unsupported to a platform on %s',
    (version) => {
      const platform = platformProfile();
      const result = negotiateUcp(
        everything,
        { ucp: { ...platform.ucp, version } },
        'checkout',
        'https://shop.example/cart',
      );

      expect(result).toEqual({
        ok: false,
        status: 422,
        body: {
          code: 'version_unsupported',
          content: `Protocol version ${version} is not supported. This business supports version 2026-04-08.`,
          continue_url: 'https://shop.example/cart',
        },
      });
    },
  );

  it.each([
    [
      'the platform has no checkout',
      everything,
      platformProfile(['order', 'discount']),
      'checkout',
    ],
    [
      'the platform has only another checkout version',
      everything,
      platformProfile(['checkout'], '2026-08-25'),
      'checkout',
    ],
    [
      'the platform lists no capabilities',
      everything,
      { ucp: { version: '2026-04-08', services: {}, payment_handlers: {} } },
      'checkout',
    ],
    ['the merchant declares no orders', checkoutOnly, platformProfile(), 'order'],
  ] as const)(
    'answers 200 with capabilities_incompatible when %s',
    (_case, business, platform, root) => {
      const result = negotiateUcp(business, platform, root, 'https://shop.example/');

      expect(result).toMatchObject({
        ok: false,
        status: 200,
        body: {
          ucp: { version: '2026-04-08', status: 'error', capabilities: {} },
          messages: [{ code: 'capabilities_incompatible', severity: 'unrecoverable' }],
          continue_url: 'https://shop.example/',
        },
      });
      expect(!result.ok && validateUcpDocument('errorResponse', result.body)).toBeUndefined();
    },
  );

  it('leaves out continue_url when the merchant has none', () => {
    const result = negotiateUcp(checkoutOnly, platformProfile([]), 'checkout');
    expect(!result.ok && result.body).not.toHaveProperty('continue_url');
  });
});
