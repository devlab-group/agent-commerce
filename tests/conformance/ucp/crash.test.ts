/**
 * Kill the gateway before or after it receives the merchant's response.
 * Restart it with the same database and retry the purchase. The merchant
 * stays up so we can check that it placed just one order.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import { startMain } from '../../unit/gateway/start-main';
import { COMPLETE_REQUEST, platformProfile } from '../../unit/protocols-ucp/fixtures';
import { type FlowerShop, startFlowerShop } from './support/flower-shop';

const API_KEY = 'crash-test-key';
const CREATE = {
  line_items: [{ item: { id: 'bouquet_roses' }, quantity: 1 }],
  fulfillment: {
    methods: [
      {
        type: 'shipping',
        destinations: [{ id: 'home', address_country: 'US' }],
        selected_destination_id: 'home',
        groups: [{ selected_option_id: 'exp-ship-us' }],
      },
    ],
  },
};

let dir: string;
let platform: Server;
let platformOrigin: string;
let shop: FlowerShop;
let hold: ((path: string) => Promise<unknown> | undefined) | undefined;
let gateways: ReturnType<typeof startMain>[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-commerce-ucp-crash-'));
  gateways = [];
  hold = undefined;
  platform = createServer((_req, res) => res.end(JSON.stringify(platformProfile())));
  await new Promise<void>((resolve) => platform.listen(0, '127.0.0.1', resolve));
  platformOrigin = `http://127.0.0.1:${(platform.address() as AddressInfo).port}`;
  shop = await startFlowerShop({
    businessProfile: () => 'http://localhost:8180/.well-known/ucp',
    beforeReply: (path) => hold?.(path),
  });
});

afterEach(async () => {
  for (const gateway of gateways) gateway.stop();
  await shop.close();
  platform.closeAllConnections();
  await new Promise<void>((resolve) => platform.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

// Use a free port on each start and reuse the receipt database in `dir`
async function startGateway() {
  const config = parse(
    readFileSync('tests/ucp-suite/config.yaml', 'utf8')
      .replaceAll('http://127.0.0.1:3100', shop.origin)
      .replaceAll('http://localhost:8285', platformOrigin),
  );
  config.server.port = 0;
  config.storage.receipts.path = join(dir, 'receipts.sqlite');
  const gateway = startMain(dir, config, {
    UCP_SUITE_API_KEY: API_KEY,
    UCP_ORDER_KEY_X: String(shop.signingKey['x']),
    UCP_ORDER_KEY_Y: String(shop.signingKey['y']),
  });
  gateways.push(gateway);
  await gateway.printed('"gateway listening"');

  async function send(method: string, path: string, body?: unknown, key?: string) {
    const response = await fetch(`${gateway.url()}/ucp/checkout-sessions${path}`, {
      method,
      headers: {
        'x-api-key': API_KEY,
        'ucp-agent': `profile="${platformOrigin}/profiles/agent.json"`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(key !== undefined ? { 'idempotency-key': key } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const document = (await response.json()) as Record<string, unknown> & { id: string };
    return { status: response.status, body: document };
  }
  const crash = async () => {
    gateway.child.kill('SIGKILL');
    await gateway.exited;
  };
  return { send, crash };
}

const completions = () => shop.calls.filter((call) => call.endsWith('/complete'));

it('replays a finished purchase after a crash without calling the merchant again', async () => {
  const before = await startGateway();
  const { body: checkout } = await before.send('POST', '', CREATE);
  const path = `/${checkout.id}/complete`;
  const key = 'finished-abcdefghijklmnopqrst';
  const first = await before.send('POST', path, COMPLETE_REQUEST, key);
  await before.crash();

  const after = await startGateway();
  const retry = await after.send('POST', path, COMPLETE_REQUEST, key);

  expect(first.status).toBe(200);
  expect(first.body['order']).toMatchObject({ id: shop.orderIds()[0] });
  expect(retry).toEqual(first);
  expect(completions()).toHaveLength(1);
  expect(shop.orderIds()).toHaveLength(1);
}, 60_000);

it('never places an order twice when it dies before the merchant answers', async () => {
  const before = await startGateway();
  const { body: checkout } = await before.send('POST', '', CREATE);
  const path = `/${checkout.id}/complete`;
  const key = 'interrupted-abcdefghijklmnopq';
  // Hold the reply after the merchant creates the order so the gateway never sees it
  const placed = new Promise<void>((resolve) => {
    hold = (called) => {
      if (!called.endsWith('/complete')) return undefined;
      resolve();
      return new Promise(() => {});
    };
  });
  const lost = before.send('POST', path, COMPLETE_REQUEST, key).catch(() => 'connection lost');
  await placed;
  await before.crash();
  hold = undefined;

  const after = await startGateway();
  const retry = await after.send('POST', path, COMPLETE_REQUEST, key);
  const found = await after.send('GET', `/${checkout.id}`);

  expect(await lost).toBe('connection lost');
  expect([retry.status, retry.body['code']]).toEqual([500, 'outcome_unknown']);
  // Reading the checkout tells the platform which order the merchant created
  expect(found.body).toMatchObject({ status: 'completed', order: { id: shop.orderIds()[0] } });
  expect(completions()).toHaveLength(1);
  expect(shop.orderIds()).toHaveLength(1);
}, 60_000);
