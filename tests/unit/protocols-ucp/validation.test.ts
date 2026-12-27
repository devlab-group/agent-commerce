import { describe, expect, it } from 'vitest';
import type { UcpExtension } from '../../../src/protocols/ucp/constants';
import { validateUcpCheckout, validateUcpDocument } from '../../../src/protocols/ucp/validation';
import {
  CHECKOUT_RESPONSE,
  COMPLETE_REQUEST,
  CREATE_REQUEST,
  EC_KEY,
  ORDER_RESPONSE,
  platformProfile,
  UPDATE_REQUEST,
} from './fixtures';

const BOTH: readonly UcpExtension[] = ['discount', 'fulfillment'];

describe('checkout requests', () => {
  it.each([
    ['createRequest', CREATE_REQUEST],
    ['updateRequest', UPDATE_REQUEST],
    ['completeRequest', COMPLETE_REQUEST],
  ] as const)("accepts UCP's own %s, with and without extensions", (document, body) => {
    expect(validateUcpCheckout(document, [], body)).toBeUndefined();
    expect(validateUcpCheckout(document, BOTH, body)).toBeUndefined();
  });

  it.each([
    ['createRequest', {}, { code: 'required', path: '$.line_items' }],
    ['updateRequest', { buyer: {} }, { code: 'required', path: '$.line_items' }],
    ['completeRequest', CREATE_REQUEST, { code: 'required', path: '$.payment' }],
    [
      'createRequest',
      { line_items: [{ item: { id: 'a' }, quantity: 0 }] },
      { code: 'minimum', path: '$.line_items[0].quantity' },
    ],
    [
      'createRequest',
      { line_items: [{ item: {}, quantity: 1 }] },
      { code: 'required', path: '$.line_items[0].item.id' },
    ],
    ['createRequest', [], { code: 'type' }],
    ['createRequest', null, { code: 'type' }],
  ] as const)('refuses a %s of %j and names the problem', (document, body, failure) => {
    expect(validateUcpCheckout(document, [], body)).toEqual(failure);
  });

  // The merchant computes `totals`, and older clients may still send `id`.
  // The create schema omits both fields but allows extra properties.
  it('ignores fields a platform may not set, whatever they hold', () => {
    expect(
      validateUcpCheckout('createRequest', [], { ...CREATE_REQUEST, totals: 'free', id: 7 }),
    ).toBeUndefined();
  });

  describe('extension fields', () => {
    const update = (fulfillment: unknown) => ({ ...UPDATE_REQUEST, fulfillment });

    it('checks a field only while its extension is active', () => {
      const body = { ...CREATE_REQUEST, discounts: { codes: [5] } };
      const failure = { code: 'type', path: '$.discounts.codes[0]' };

      expect(validateUcpCheckout('createRequest', ['discount'], body)).toEqual(failure);
      expect(validateUcpCheckout('createRequest', ['fulfillment', 'discount'], body)).toEqual(
        failure,
      );
      expect(validateUcpCheckout('createRequest', ['fulfillment'], body)).toBeUndefined();
      expect(validateUcpCheckout('createRequest', [], body)).toBeUndefined();
    });

    it('still checks the base checkout when only an extension is active', () => {
      expect(validateUcpCheckout('createRequest', ['discount'], { discounts: {} })).toEqual({
        code: 'required',
        path: '$.line_items',
      });
    });

    it('requires a fulfillment type on create and line items on update', () => {
      const method = { destinations: [{ address_country: 'US' }] };

      expect(
        validateUcpCheckout('createRequest', BOTH, {
          ...CREATE_REQUEST,
          fulfillment: { methods: [method] },
        }),
      ).toEqual({ code: 'required', path: '$.fulfillment.methods[0].type' });
      expect(validateUcpCheckout('updateRequest', BOTH, update({ methods: [method] }))).toEqual({
        code: 'required',
        path: '$.fulfillment.methods[0].line_item_ids',
      });
      expect(
        validateUcpCheckout(
          'updateRequest',
          BOTH,
          update({
            methods: [
              {
                ...method,
                line_item_ids: ['li_1'],
                groups: [{ id: 'package_1', selected_option_id: 'express' }],
              },
            ],
          }),
        ),
      ).toBeUndefined();
    });
  });
});

describe('pickup at a store', () => {
  const pickup = (destination: object) => ({
    methods: [
      { id: 'pickup', type: 'pickup', line_item_ids: ['li_1'], destinations: [destination] },
    ],
  });
  const STORE = { id: 'store_1', name: 'Uptown Store' };
  const DOCUMENTS = [
    ['createRequest', CREATE_REQUEST],
    ['updateRequest', UPDATE_REQUEST],
    ['response', CHECKOUT_RESPONSE],
  ] as const;

  // These stores match both schemas, so the upstream `oneOf` would reject them
  it.each(DOCUMENTS)('is accepted in a %s, with and without an address', (document, body) => {
    const address = { street_address: '1 High St', address_country: 'US' };
    for (const store of [STORE, { ...STORE, address }]) {
      const checkout = { ...body, fulfillment: pickup(store) };
      expect(validateUcpCheckout(document, BOTH, checkout)).toBeUndefined();
    }
  });

  it.each(DOCUMENTS)('still has its fields checked in a %s', (document, body) => {
    const checkout = { ...body, fulfillment: pickup({ ...STORE, id: 7, name: 7 }) };
    expect(validateUcpCheckout(document, BOTH, checkout)).toMatchObject({
      path: expect.stringContaining('$.fulfillment.methods[0].destinations[0]'),
    });
  });

  it('needs an ID in a response', () => {
    const { id: _id, ...unnamed } = STORE;
    const checkout = { ...CHECKOUT_RESPONSE, fulfillment: pickup(unnamed) };
    expect(validateUcpCheckout('response', BOTH, checkout)).toEqual({
      code: 'required',
      path: '$.fulfillment.methods[0].destinations[0].id',
    });
  });
});

describe('merchant responses', () => {
  it('accepts a complete checkout', () => {
    expect(validateUcpCheckout('response', BOTH, CHECKOUT_RESPONSE)).toBeUndefined();
  });

  it.each(['ucp', 'id', 'line_items', 'status', 'currency', 'totals', 'links'])(
    'refuses a checkout without %s',
    (field) => {
      const { [field as 'id']: _removed, ...rest } = CHECKOUT_RESPONSE;
      expect(validateUcpCheckout('response', [], rest)).toEqual({
        code: 'required',
        path: `$.${field}`,
      });
    },
  );

  it('refuses an applied discount without its amount only while discount is active', () => {
    const response = { ...CHECKOUT_RESPONSE, discounts: { applied: [{ title: '10% off' }] } };

    expect(validateUcpCheckout('response', ['discount'], response)).toEqual({
      code: 'required',
      path: '$.discounts.applied[0].amount',
    });
    expect(validateUcpCheckout('response', [], response)).toBeUndefined();
  });

  it('accepts a complete order and refuses one without its checkout id', () => {
    const { checkout_id: _removed, ...rest } = ORDER_RESPONSE;

    expect(validateUcpDocument('order', ORDER_RESPONSE)).toBeUndefined();
    expect(validateUcpDocument('order', rest)).toEqual({
      code: 'required',
      path: '$.checkout_id',
    });
  });
});

describe('platform profiles', () => {
  const profile = platformProfile();

  // An unsupported key affects only signatures that use it. The rest of
  // the platform profile must remain usable.
  it("accepts unknown keys beside UCP's own", () => {
    expect(
      validateUcpDocument('platformProfile', {
        ...profile,
        signing_keys: [
          EC_KEY,
          { kid: 'enc-1', kty: 'OKP', crv: 'X25519', x: EC_KEY.x, use: 'enc', alg: 'ECDH-ES' },
          { kid: 'pq-1', kty: 'AKP', alg: 'ML-DSA-65', pub: 'AA' },
        ],
      }),
    ).toBeUndefined();
  });

  it.each([
    ['a private key', { ...profile, signing_keys: [{ ...EC_KEY, d: 'AA' }] }, 'not'],
    ['no ucp member', { version: '2026-04-08' }, 'required'],
    ['a version that is not a date', { ucp: { ...profile.ucp, version: 'draft' } }, 'pattern'],
    [
      'no payment handler registry',
      { ucp: { version: '2026-04-08', services: {}, capabilities: {} } },
      'required',
    ],
    [
      'a capability without its schema URL',
      {
        ucp: {
          ...profile.ucp,
          capabilities: { 'dev.ucp.shopping.checkout': [{ version: '2026-04-08' }] },
        },
      },
      'required',
    ],
    [
      'a capability name that is not a reverse domain',
      { ucp: { ...profile.ucp, capabilities: { Checkout: [] } } },
      'pattern',
    ],
  ])('refuses %s', (_case, document, code) => {
    expect(validateUcpDocument('platformProfile', document)?.code).toBe(code);
  });
});
