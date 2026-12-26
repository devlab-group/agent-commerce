// Fixtures adapted from the pinned UCP examples in `checkout-rest.md`,
// `order.md` and `overview.md`
import type { UcpProfile } from '../../../src/protocols/ucp/profile';

const VERSION = '2026-04-08';

export const CREATE_REQUEST = { line_items: [{ item: { id: 'item_123' }, quantity: 2 }] };

export const UPDATE_REQUEST = {
  buyer: { email: 'jane@example.com', first_name: 'Jane', last_name: 'Doe' },
  line_items: [{ item: { id: 'item_123' }, id: 'li_1', quantity: 2 }],
};

export const COMPLETE_REQUEST = {
  payment: {
    instruments: [
      {
        id: 'pi_gpay_5678',
        handler_id: 'gpay_1234',
        type: 'card',
        credential: { type: 'PAYMENT_GATEWAY', token: 'examplePaymentMethodToken' },
      },
    ],
  },
};

export const CHECKOUT_RESPONSE = {
  ucp: {
    version: VERSION,
    capabilities: { 'dev.ucp.shopping.checkout': [{ version: VERSION }] },
    payment_handlers: { 'com.google.pay': [{ id: 'gpay_1234', version: VERSION }] },
  },
  id: 'chk_1234567890',
  status: 'incomplete',
  currency: 'USD',
  line_items: [
    {
      id: 'li_1',
      item: { id: 'item_123', title: 'Red T-Shirt', price: 2500 },
      quantity: 2,
      totals: [
        { type: 'subtotal', amount: 5000 },
        { type: 'total', amount: 5000 },
      ],
    },
  ],
  totals: [
    { type: 'subtotal', amount: 5000 },
    { type: 'tax', amount: 400 },
    { type: 'total', amount: 5400 },
  ],
  links: [{ type: 'terms_of_service', url: 'https://business.example.com/terms' }],
};

export const ORDER_RESPONSE = {
  ucp: { version: VERSION, capabilities: { 'dev.ucp.shopping.order': [{ version: VERSION }] } },
  id: 'order_123',
  checkout_id: 'chk_1234567890',
  permalink_url: 'https://business.example.com/orders/123',
  currency: 'USD',
  line_items: [
    {
      id: 'li_1',
      item: { id: 'item_123', title: 'Red T-Shirt', price: 2500 },
      quantity: { original: 2, total: 2, fulfilled: 0 },
      totals: [
        { type: 'subtotal', amount: 5000 },
        { type: 'total', amount: 5000 },
      ],
      status: 'processing',
    },
  ],
  fulfillment: {},
  totals: [
    { type: 'subtotal', amount: 5000 },
    { type: 'total', amount: 5000 },
  ],
};

/** Example public keys from UCP's `signatures.md` */
export const EC_KEY = {
  kid: 'key-2024-01-15',
  kty: 'EC',
  crv: 'P-256',
  x: 'WKn-ZIGevcwGIyyrzFoZNBdaq9_TsqzGl96oc0CWuis',
  y: 'y77t-RvAHRKTsSGdIYUfweuOvwrvDD-Q3Hv5J0fSKbE',
  use: 'sig',
  alg: 'ES256',
};
export const ED25519_KEY = {
  kid: 'poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U',
  kty: 'OKP',
  crv: 'Ed25519',
  x: 'JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs',
};

export const capability = (name: string, version = VERSION) => ({
  version,
  spec: `https://ucp.dev/${version}/specification/${name}`,
  schema: `https://ucp.dev/${version}/schemas/shopping/${name}.json`,
});

/** Builds a platform profile that advertises the requested shopping capabilities */
export function platformProfile(
  names: readonly string[] = ['checkout', 'order', 'discount', 'fulfillment'],
  version = VERSION,
): UcpProfile {
  return {
    ucp: {
      version: VERSION,
      services: {},
      capabilities: Object.fromEntries(
        names.map((name) => [`dev.ucp.shopping.${name}`, [capability(name, version)]]),
      ),
      payment_handlers: {},
    },
  };
}
