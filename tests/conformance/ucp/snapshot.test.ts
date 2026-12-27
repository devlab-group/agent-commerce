/**
 * Check each vendored schema against its upstream Git blob ID, then verify
 * that the generator reproduces the committed bundle byte for byte.
 *
 * To check the IDs, run `git ls-tree -r <commit> source` in the upstream
 * repository using the commit in `src/protocols/ucp/spec/2026-04-08/README.md`.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deriveRequest, renderUcpBundle, UCP_BUNDLE_PATH } from '../../../scripts/ucp-schemas';

const SPEC_DIR = 'src/protocols/ucp/spec/2026-04-08';

const PINNED = `
ef3a49c641dffbb24de1337b47df0ed59f42dfe2 discovery/profile_schema.json
9eb2eb33f55e6efc6e569c9cbaf792cc8fc3e116 schemas/capability.json
205a8ef76fe0ff958455bac0b85d78a3f0207c56 schemas/payment_handler.json
88f6456985e7a0966b00c58ec3eceb6b5359d363 schemas/service.json
302e822740933cf1d31f204e912afd1913a241f2 schemas/shopping/checkout.json
85c3a2287f8bb992bbe2737ba9d600d6d99f3d10 schemas/shopping/discount.json
7fe611907bb55790ab4cbbc2337bf4f017c66cde schemas/shopping/fulfillment.json
d6611a7e5521e98d2ae3349d503930491d122303 schemas/shopping/order.json
e572e0646d7486e9a03f9021a3d21c2596b97bbd schemas/shopping/payment.json
c4fa91fbd8d529aa91e7df171e8be1c5161df67b schemas/shopping/types/adjustment.json
3464f3f25f9c6562fa7fa10d6c10dbc7a7dc6738 schemas/shopping/types/amount.json
fc752d703d60ea1e8bdf24d2bfa4a12d34c6a37e schemas/shopping/types/attribution.json
cf847b355ead8938e35ef414479418fe93ad9644 schemas/shopping/types/available_payment_instrument.json
d84deb96054b876519398f524d66f35c9be6bfd3 schemas/shopping/types/business_fulfillment_config.json
507bcf39357e26ca0ff6633aa6a872689ea239bc schemas/shopping/types/buyer.json
b828b355bfd5c032a4e9c491668a59d149d842d6 schemas/shopping/types/context.json
48c5fec7abbf1da9d88749abedb9f795038b7b07 schemas/shopping/types/error_code.json
fb5ac3d748cd05151a06399ebfb8ce471aec54ca schemas/shopping/types/error_response.json
40ceb9da002e370f7de7bba979c46385640eb3fe schemas/shopping/types/expectation.json
6aa8c0589d9e580ce79b0b09bb8dbd5409601e99 schemas/shopping/types/fulfillment.json
ca4af01d830c8a8ea4288c53dc4bb2dca1122b23 schemas/shopping/types/fulfillment_available_method.json
cc6708dc902e0ba09e0b56c2a79dfe0406c75b40 schemas/shopping/types/fulfillment_destination.json
5d0ba7e7f5edf39213106403c8afbbbdc491117d schemas/shopping/types/fulfillment_event.json
6f0529ef8e28dcc449c741172bc08f3e0f40021d schemas/shopping/types/fulfillment_group.json
92e02e40a415802e4748b846a03ec65a664c30aa schemas/shopping/types/fulfillment_method.json
ad87908564615254ff5c91f74cfcd50b4162e4a5 schemas/shopping/types/fulfillment_option.json
3c6c3db052695ca51878bced9e3caf89cf0cfae2 schemas/shopping/types/info_code.json
cde81e1a909b92bcac974daf85b414ba556b0245 schemas/shopping/types/item.json
0eba9ed053401dcae823623804c65cc354519db7 schemas/shopping/types/line_item.json
b377b4a024ac69b9fcf2b2170197adb87f5e6c34 schemas/shopping/types/link.json
c0bbbe905a194bf084fb1d8d8ee197e79d1359e1 schemas/shopping/types/message.json
2b157a98a79d5d49709d961529d52f38f88b3e7e schemas/shopping/types/message_error.json
a782df92d8bb4f5f3aeb66c98227c76b76363e08 schemas/shopping/types/message_info.json
18aedbefacd086cd55403d48ce72deddbd5a3cb1 schemas/shopping/types/message_warning.json
bfb4ab281013d2ce37a4aa7409da5825f9e0ba78 schemas/shopping/types/order_confirmation.json
5f639dcff75a05799c14adb82aaddf03d8d13eba schemas/shopping/types/order_line_item.json
d7be3a0a8710e7953fbe744c70c77c0509cfb73f schemas/shopping/types/payment_credential.json
aed227306202cba382c86b87564631b5beaab820 schemas/shopping/types/payment_instrument.json
3cf69437be84bfe12214991ee40b666a7094d042 schemas/shopping/types/postal_address.json
8ec9c6768802f13e21faa0698e00664f3e65a8be schemas/shopping/types/retail_location.json
6ecbfd9d1a37983fb38a6dd3ea9d3ca5554f8c98 schemas/shopping/types/reverse_domain_name.json
a452a6b2d3b7bfec35dc9201fac5d6e7b1a26318 schemas/shopping/types/shipping_destination.json
874823290243099336155a0cdb234825e2eb287e schemas/shopping/types/signals.json
b68d57789af0ff65a0fb84ce865f77c03a8bf351 schemas/shopping/types/signed_amount.json
a6361a88bd20126b455411ec2aee80d531e9f43c schemas/shopping/types/total.json
c2574e8f8dd77166beab8b5c09b299b12644e64b schemas/shopping/types/totals.json
67f7afc02b2c10c97ae560bc0c531ea71f52adea schemas/shopping/types/warning_code.json
3a07530bdda6d61ff74939f70dba52549c585934 schemas/transports/embedded_config.json
4d80342c3efb9781954db10417e71792fff60766 schemas/ucp.json
`;

// Git hashes the header "blob <size>\0" followed by the file's bytes
function gitBlobHash(path: string): string {
  const content = readFileSync(path);
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

const readSchema = (path: string) =>
  JSON.parse(readFileSync(join(SPEC_DIR, path), 'utf8')) as Record<string, unknown>;

describe('UCP 2026-04-08 snapshot', () => {
  it('holds exactly the pinned upstream files', () => {
    const files = readdirSync(SPEC_DIR, { recursive: true, encoding: 'utf8' })
      .filter((path) => path.endsWith('.json'))
      .sort();

    expect(files.map((path) => `${gitBlobHash(join(SPEC_DIR, path))} ${path}`)).toEqual(
      PINNED.trim().split('\n'),
    );
  });

  it('has a bundle that matches the vendored files; `npm run ucp:schemas` rebuilds it', () => {
    expect(readFileSync(UCP_BUNDLE_PATH, 'utf8') === renderUcpBundle()).toBe(true);
  });

  // If an extension adds `requires`, negotiation must check its version constraints
  it.each(['discount', 'fulfillment'])('declares no version constraint in %s', (extension) => {
    expect(readSchema(`schemas/shopping/${extension}.json`)).not.toHaveProperty('requires');
  });
});

describe('request schemas derived from ucp_request marks', () => {
  const marked = {
    type: 'object',
    required: ['id', 'note', 'items'],
    properties: {
      id: { type: 'string', ucp_request: { create: 'omit', update: 'required' } },
      note: { type: 'string', ucp_request: 'optional' },
      code: { type: 'string', ucp_request: { create: 'required', update: 'optional' } },
      items: {
        type: 'array',
        items: { required: ['a'], properties: { a: { ucp_request: 'omit' } } },
      },
    },
  };

  it('drops, requires or relaxes a field as its mark says, at every depth', () => {
    expect(deriveRequest(marked, 'create')).toEqual({
      type: 'object',
      required: ['items', 'code'],
      properties: {
        note: { type: 'string' },
        code: { type: 'string' },
        items: { type: 'array', items: { properties: {} } },
      },
    });
    expect(deriveRequest(marked, 'update')).toEqual({
      type: 'object',
      required: ['id', 'items'],
      properties: {
        id: { type: 'string' },
        note: { type: 'string' },
        code: { type: 'string' },
        items: { type: 'array', items: { properties: {} } },
      },
    });
  });

  it('leaves a field as written for an operation its mark does not name', () => {
    expect(deriveRequest(marked, 'complete')).toMatchObject({ required: ['id', 'items'] });
  });

  it('reads marks inside definitions and allOf branches, but not inside instance data', () => {
    const field = { properties: { a: { ucp_request: 'omit' }, b: {} } };
    const data = { properties: { a: { ucp_request: 'omit' } } };

    expect(
      deriveRequest(
        { $defs: { one: field }, allOf: [field], default: data, enum: [data] },
        'create',
      ),
    ).toEqual({
      $defs: { one: { properties: { b: {} } } },
      allOf: [{ properties: { b: {} } }],
      default: data,
      enum: [data],
    });
  });

  it.each([
    ['value', 'hidden'],
    ['value for one operation', { create: 'hidden' }],
    ['transition', { transition: { from: 'required', to: 'omit', description: 'x' } }],
  ])('refuses a mark with an unknown %s', (_case, mark) => {
    expect(() => deriveRequest({ properties: { a: { ucp_request: mark } } }, 'create')).toThrow(
      /"a" has a ucp_request/,
    );
  });
});
