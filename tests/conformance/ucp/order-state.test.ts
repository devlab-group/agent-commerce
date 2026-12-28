/**
 * Two platforms use the same shop. The gateway identifies the caller so the
 * shop can restrict access to each platform's own checkouts and orders.
 * Verify order events with the key the gateway publishes for the shop.
 */
import { createHash, createPublicKey, type JsonWebKey, verify } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPLETE_REQUEST, platformProfile } from '../../unit/protocols-ucp/fixtures';
import { type FlowerShop, orderCapability, startFlowerShop } from './support/flower-shop';
import { startUcpStack, type UcpStack, ucpFetch } from './support/gateway';

type Platform = 'google' | 'other';
type Body = Record<string, unknown>;

interface Delivery {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

const CREATE = {
  line_items: [
    { item: { id: 'bouquet_roses' }, quantity: 2 },
    { item: { id: 'pot_ceramic' }, quantity: 1 },
  ],
  fulfillment: {
    methods: [
      {
        type: 'shipping',
        destinations: [{ id: 'home', street_address: '123 Main St', address_country: 'US' }],
        selected_destination_id: 'home',
        groups: [{ selected_option_id: 'std-ship' }],
      },
    ],
  },
};
const UPDATE = { line_items: [{ item: { id: 'pot_ceramic' }, quantity: 9 }] };
const KEYS = { create: 'create-abcdefghijklmnopqrstuv', complete: 'complete-abcdefghijklmnopqrst' };

let webhooks: Server;
let deliveries: Delivery[];
let shop: FlowerShop;
let stack: UcpStack;

beforeEach(async () => {
  deliveries = [];
  webhooks = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    deliveries.push({ path: req.url ?? '', headers: req.headers, body });
    res.end();
  });
  await new Promise<void>((resolve) => webhooks.listen(0, '127.0.0.1', resolve));
  const webhookUrl = `http://127.0.0.1:${(webhooks.address() as AddressInfo).port}`;
  const profile = (name: string) => {
    const { ucp } = platformProfile();
    const order = [orderCapability(`${webhookUrl}/${name}`)];
    return {
      ucp: { ...ucp, capabilities: { ...ucp.capabilities, 'dev.ucp.shopping.order': order } },
    };
  };
  shop = await startFlowerShop({ businessProfile: () => `${stack.url}/.well-known/ucp` });
  stack = await startUcpStack({
    merchantOrigin: shop.origin,
    signingKeys: [shop.signingKey],
    profiles: {
      '/google': profile('google'),
      '/google-2': profile('google-2'),
      '/other': profile('other'),
    },
  });
});

afterEach(async () => {
  await stack.close();
  await shop.close();
  webhooks.closeAllConnections();
  await new Promise<void>((resolve) => webhooks.close(() => resolve()));
});

const create = async (platform: Platform, key?: string) => {
  const { status, body } = await ucpFetch(stack, '/checkout-sessions', {
    platform,
    body: CREATE,
    ...(key !== undefined ? { key } : {}),
  });
  expect(status).toBe(201);
  return body as Body & { id: string };
};

const read = (platform: Platform, path: string) =>
  ucpFetch(stack, path, { platform, method: 'GET' });

async function buy(platform: Platform, key?: string, profile = `/${platform}`) {
  const checkout = await create(platform);
  const path = `/checkout-sessions/${checkout.id}/complete`;
  const { body } = await ucpFetch(stack, path, {
    platform,
    profile,
    body: COMPLETE_REQUEST,
    ...(key !== undefined ? { key } : {}),
  });
  expect(body['status']).toBe('completed');
  return { path, completed: body, orderId: (body['order'] as { id: string }).id };
}

describe.each<[Platform, Platform]>([
  ['google', 'other'],
  ['other', 'google'],
])("%s's checkouts and orders, for %s", (owner, intruder) => {
  it('look like IDs that never existed, and stay as they were', async () => {
    const { orderId } = await buy(owner);
    const { id } = await create(owner);
    const attempts = (checkoutId: string, order: string) => [
      { path: `/checkout-sessions/${checkoutId}`, method: 'GET' },
      { path: `/checkout-sessions/${checkoutId}`, method: 'PUT', body: UPDATE },
      { path: `/checkout-sessions/${checkoutId}/complete`, method: 'POST', body: COMPLETE_REQUEST },
      { path: `/checkout-sessions/${checkoutId}/cancel`, method: 'POST' },
      { path: `/orders/${order}`, method: 'GET' },
    ];
    const send = async (requests: ReturnType<typeof attempts>) => {
      const answers = [];
      for (const { path, ...init } of requests) {
        const { status, body } = await ucpFetch(stack, path, { platform: intruder, ...init });
        answers.push({ status, body });
      }
      return answers;
    };
    const before = await Promise.all([
      read(owner, `/checkout-sessions/${id}`),
      read(owner, `/orders/${orderId}`),
    ]);

    const answers = await send(attempts(id, orderId));

    expect(answers).toEqual(await send(attempts('chk_none', 'order_none')));
    for (const { status, body } of answers) {
      expect(status).toBe(200);
      expect(body['messages']).toEqual([expect.objectContaining({ code: 'not_found' })]);
    }
    const after = await Promise.all([
      read(owner, `/checkout-sessions/${id}`),
      read(owner, `/orders/${orderId}`),
    ]);
    expect(after.map(({ body }) => body)).toEqual(before.map(({ body }) => body));
    expect(after[0]?.body).toMatchObject({ id, status: 'ready_for_complete' });
    expect(after[1]?.body).toMatchObject({ id: orderId });
    expect(shop.orderIds()).toEqual([orderId]);
  });

  it('are not replayed under the same Idempotency-Key and body', async () => {
    const created = await create(owner, KEYS.create);
    const { path, completed, orderId } = await buy(owner, KEYS.complete);

    const ownCreate = await create(intruder, KEYS.create);
    const stolen = await ucpFetch(stack, path, {
      platform: intruder,
      body: COMPLETE_REQUEST,
      key: KEYS.complete,
    });

    expect(ownCreate.id).not.toBe(created.id);
    expect(stolen.body['messages']).toEqual([expect.objectContaining({ code: 'not_found' })]);
    expect(stolen.body).not.toHaveProperty('order');
    const replay = await ucpFetch(stack, path, {
      platform: owner,
      body: COMPLETE_REQUEST,
      key: KEYS.complete,
    });
    expect(replay.body).toEqual(completed);
    expect(shop.orderIds()).toEqual([orderId]);
  });
});

// Check the body digest, then verify the signature with the key from the `UCP-Agent` profile
async function isVerified({ path, headers, body }: Delivery): Promise<boolean> {
  const field = (name: string) => String(headers[name]);
  const [, parameters = '', names = '', keyId] =
    /^sig1=(\(([^)]*)\);keyid="([^"]+)")$/.exec(field('signature-input')) ?? [];
  const [, profileUrl = ''] = /^profile="([^"]+)"$/.exec(field('ucp-agent')) ?? [];
  const profile = (await (await fetch(profileUrl)).json()) as { signing_keys: JsonWebKey[] };
  const key = profile.signing_keys.find(({ kid }) => kid === keyId);
  if (key === undefined) return false;
  const digest = createHash('sha256').update(body).digest('base64');
  if (field('content-digest') !== `sha-256=:${digest}:`) return false;
  const derived: Record<string, string> = {
    '@method': 'POST',
    '@authority': field('host'),
    '@path': path,
  };
  const components = names.split(' ').map((name) => name.slice(1, -1));
  for (const required of [...Object.keys(derived), 'ucp-agent', 'content-digest', 'content-type']) {
    expect(components).toContain(required);
  }
  const base = [
    ...components.map((name) => `"${name}": ${derived[name] ?? field(name)}`),
    `"@signature-params": ${parameters}`,
  ].join('\n');
  const signature = /^sig1=:(.+):$/.exec(field('signature'))?.[1] ?? '';
  return verify(
    'sha256',
    Buffer.from(base),
    { key: createPublicKey({ key, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64'),
  );
}

describe('order events', () => {
  const received = async (count: number) => {
    await vi.waitFor(() => expect(deliveries).toHaveLength(count));
    return deliveries[count - 1] as Delivery;
  };

  it("verify with the key in the gateway's profile and carry the order as Get Order does", async () => {
    const { orderId } = await buy('google');
    const created = await received(1);
    expect(await isVerified(created)).toBe(true);
    expect(JSON.parse(created.body)).toEqual((await read('google', `/orders/${orderId}`)).body);

    shop.ship(orderId);
    const shipped = await received(2);
    expect(await isVerified(shipped)).toBe(true);
    const order = JSON.parse(shipped.body);
    expect(order).toEqual((await read('google', `/orders/${orderId}`)).body);
    expect(order.line_items.map((line: Body) => line['status'])).toEqual([
      'fulfilled',
      'fulfilled',
    ]);
    expect(shipped.headers['webhook-id']).not.toBe(created.headers['webhook-id']);
  });

  it('reach only the platform that placed the order', async () => {
    await buy('google');
    await received(1);
    await buy('other');
    await received(2);

    expect(deliveries.map(({ path }) => path)).toEqual(['/google', '/other']);
  });

  it('reach the webhook of the profile that bought, while its owner stays the platform', async () => {
    const { orderId } = await buy('google', undefined, '/google-2');
    await received(1);
    shop.ship(orderId);
    await received(2);

    expect(deliveries.map(({ path }) => path)).toEqual(['/google-2', '/google-2']);
    expect((await read('google', `/orders/${orderId}`)).body).toMatchObject({ id: orderId });
  });

  it('stop verifying once their body, address or key differs', async () => {
    await buy('google');
    const event = await received(1);
    const altered = event.body.replace('"USD"', '"EUR"');
    const digest = createHash('sha256').update(altered).digest('base64');
    const headers = { ...event.headers, 'content-digest': `sha-256=:${digest}:` };

    expect(await isVerified({ ...event, body: altered })).toBe(false);
    expect(await isVerified({ ...event, body: altered, headers })).toBe(false);
    expect(await isVerified({ ...event, path: '/other' })).toBe(false);
    const stranger = await startFlowerShop({ businessProfile: () => '' });
    const lookalike = await startUcpStack({ signingKeys: [stranger.signingKey] });
    try {
      const agent = `profile="${lookalike.url}/.well-known/ucp"`;
      const claimed = { ...event.headers, 'ucp-agent': agent };
      expect(await isVerified({ ...event, headers: claimed })).toBe(false);
    } finally {
      await lookalike.close();
      await stranger.close();
    }
  });
});
