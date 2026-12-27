import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CommerceError } from '../../../src/core';
import {
  buildUcpProfile,
  type UcpProfileOptions,
  type UcpSigningKey,
} from '../../../src/protocols/ucp/profile';
import { capability, EC_KEY, ED25519_KEY } from './fixtures';

const HANDLERS = {
  'com.google.pay': [
    { id: 'gpay_1234', version: '2026-01-11', config: { environment: 'PRODUCTION' } },
  ],
};

const OPTIONS: UcpProfileOptions = {
  publicBaseUrl: 'https://shop.example/',
  mountPath: '/ucp',
  paymentHandlers: HANDLERS,
};

function refusal(options: Partial<UcpProfileOptions>): CommerceError {
  try {
    buildUcpProfile({ ...OPTIONS, ...options });
  } catch (error) {
    if (error instanceof CommerceError) return error;
    throw error;
  }
  throw new Error('expected the profile to be refused');
}

describe('the published profile', () => {
  it('declares one REST service, checkout and the payment handlers', () => {
    expect(buildUcpProfile(OPTIONS)).toEqual({
      ucp: {
        version: '2026-04-08',
        services: {
          'dev.ucp.shopping': [
            {
              version: '2026-04-08',
              spec: 'https://ucp.dev/2026-04-08/specification/overview',
              schema: 'https://ucp.dev/2026-04-08/services/shopping/rest.openapi.json',
              transport: 'rest',
              endpoint: 'https://shop.example/ucp',
            },
          ],
        },
        capabilities: { 'dev.ucp.shopping.checkout': [capability('checkout')] },
        payment_handlers: HANDLERS,
      },
    });
  });

  it('declares orders and extensions only when the merchant configured them', () => {
    const config = { allows_multi_destination: { shipping: true } };
    const profile = buildUcpProfile({
      ...OPTIONS,
      discount: true,
      fulfillment: config,
      orders: true,
      signingKeys: [EC_KEY, ED25519_KEY],
    });

    expect(profile.ucp.capabilities).toEqual({
      'dev.ucp.shopping.checkout': [capability('checkout')],
      'dev.ucp.shopping.order': [capability('order')],
      'dev.ucp.shopping.discount': [
        { ...capability('discount'), extends: 'dev.ucp.shopping.checkout' },
      ],
      'dev.ucp.shopping.fulfillment': [
        { ...capability('fulfillment'), extends: 'dev.ucp.shopping.checkout', config },
      ],
    });
    expect(profile.signing_keys).toEqual([EC_KEY, ED25519_KEY]);
  });

  it('leaves out an extension set to false', () => {
    const { capabilities } = buildUcpProfile({
      ...OPTIONS,
      discount: false,
      fulfillment: true,
    }).ucp;

    expect(Object.keys(capabilities ?? {})).toEqual([
      'dev.ucp.shopping.checkout',
      'dev.ucp.shopping.fulfillment',
    ]);
  });

  it('keeps the payment handler registry when it is empty', () => {
    expect(buildUcpProfile({ ...OPTIONS, paymentHandlers: {} }).ucp.payment_handlers).toEqual({});
  });
});

describe('the endpoint', () => {
  it.each(['http://localhost:4000', 'http://127.0.0.1:4000', 'http://[::1]:4000'])(
    'allows plain HTTP on loopback: %s',
    (publicBaseUrl) => {
      const service = buildUcpProfile({ ...OPTIONS, publicBaseUrl }).ucp.services[
        'dev.ucp.shopping'
      ];
      expect(service?.[0]?.['endpoint']).toBe(`${publicBaseUrl}/ucp`);
    },
  );

  it.each(['http://shop.example', 'http://localhost.shop.example', 'ftp://localhost', 'shop'])(
    'refuses %s',
    (publicBaseUrl) => {
      expect(refusal({ publicBaseUrl })).toMatchObject({
        code: 'CONFIG_INVALID',
        details: { path: 'publicBaseUrl' },
      });
    },
  );
});

describe('signing keys', () => {
  const withKeys = (...signingKeys: UcpSigningKey[]) => refusal({ orders: true, signingKeys });

  it('refuses orders without a key, and a key without orders', () => {
    expect(refusal({ orders: true })).toMatchObject({
      code: 'CONFIG_INVALID',
      details: { path: 'orders' },
    });
    expect(refusal({ signingKeys: [EC_KEY] })).toMatchObject({
      code: 'CONFIG_INVALID',
      details: { path: 'signingKeys' },
    });
  });

  const generated = {
    EC: generateKeyPairSync('ec', { namedCurve: 'P-256' }),
    Ed25519: generateKeyPairSync('ed25519'),
    RSA: generateKeyPairSync('rsa', { modulusLength: 2048 }),
  };

  it.each(Object.entries(generated))(
    'publishes the public half of an %s key and refuses the private one unseen',
    (_type, { publicKey, privateKey }) => {
      const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k' };
      const privateJwk = { ...privateKey.export({ format: 'jwk' }), kid: 'k' };
      const published = buildUcpProfile({ ...OPTIONS, orders: true, signingKeys: [publicJwk] });
      const error = withKeys(privateJwk);

      expect(published.signing_keys).toEqual([publicJwk]);
      expect(error).toMatchObject({
        code: 'CONFIG_INVALID',
        details: { path: 'signingKeys[0]' },
      });
      expect(JSON.stringify([error.message, error.details])).not.toContain(privateJwk.d);
    },
  );

  it.each([
    ['a symmetric key', { kid: 'k', kty: 'oct', k: 'c2VjcmV0' }],
    ['a symmetric key without its value', { kid: 'k', kty: 'oct' }],
    // The adapter must reject `priv` even though the profile schema allows it
    ['a private member UCP does not know', { ...EC_KEY, priv: 'c2VjcmV0' }],
    ['a point off its curve', { ...EC_KEY, x: EC_KEY.y }],
    ['a key for encryption', { ...EC_KEY, use: 'enc' }],
    ['a key-agreement curve', { ...ED25519_KEY, crv: 'X25519' }],
    ['a key without an id', { ...EC_KEY, kid: undefined }],
    ['an algorithm of another curve', { ...EC_KEY, alg: 'ES384' }],
  ])('refuses %s', (_case, key) => {
    expect(withKeys(key).code).toBe('CONFIG_INVALID');
  });

  it('refuses two keys with one id', () => {
    expect(withKeys(EC_KEY, { ...ED25519_KEY, kid: EC_KEY.kid })).toMatchObject({
      code: 'CONFIG_INVALID',
      details: { path: 'signingKeys[1]' },
    });
  });
});

describe('payment handlers', () => {
  const handler = (schema: string) => [{ id: 'h', version: '2026-04-08', schema }];

  it.each([
    ['com.example.pay', 'https://example.com/pay.json'],
    ['com.example.pay', 'https://pay.example.com/schema.json'],
    ['uk.co.example.shop.pay', 'https://example.co.uk/pay.json'],
  ])('accepts %s with its schema at %s', (name, schema) => {
    const paymentHandlers = { [name]: handler(schema) };
    expect(buildUcpProfile({ ...OPTIONS, paymentHandlers }).ucp.payment_handlers).toEqual(
      paymentHandlers,
    );
  });

  it.each([
    'https://example.org/pay.json',
    // `com.exam` matches only part of the `example` label in `com.example.pay`
    'https://exam.com/pay.json',
    'https://com/pay.json',
    'https://other.example.com/pay.json',
    'http://example.com/pay.json',
    'https://user@example.com/pay.json',
    // Ajv accepts this URI, but the URL parser rejects a port above 65535
    'https://example.com:99999/pay.json',
  ])('refuses com.example.pay with its schema at %s', (schema) => {
    expect(refusal({ paymentHandlers: { 'com.example.pay': handler(schema) } })).toMatchObject({
      code: 'CONFIG_INVALID',
      details: { path: 'paymentHandlers["com.example.pay"]' },
    });
  });

  it.each([
    ['without an id', { 'com.google.pay': [{ version: '2026-01-11' }] }],
    ['with a version that is not a date', { 'com.google.pay': [{ id: 'g', version: 'v1' }] }],
    ['under a name that is not a reverse domain', { gpay: [{ id: 'g', version: '2026-01-11' }] }],
  ])('refuses a handler %s', (_case, paymentHandlers) => {
    expect(refusal({ paymentHandlers }).code).toBe('CONFIG_INVALID');
  });
});

it('refuses a fulfillment configuration UCP does not define', () => {
  expect(refusal({ fulfillment: { allows_multi_destination: { drone: true } } })).toMatchObject({
    code: 'CONFIG_INVALID',
    details: { path: 'fulfillment' },
  });
});
