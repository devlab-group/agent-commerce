/**
 * Exercise `GET /.well-known/ucp` and the adapter mount through Fastify.
 * Check the profile headers against "Hosting" in UCP's `overview.md`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { UcpProfile } from '../../../src/protocols/ucp/profile';
import { validateUcpDocument } from '../../../src/protocols/ucp/validation';
import { EC_KEY } from '../../unit/protocols-ucp/fixtures';
import {
  OPERATIONS,
  PAYMENT_HANDLERS,
  type StartUcpStackOptions,
  startUcpStack,
  type UcpStack,
} from './support/gateway';

let stack: UcpStack | undefined;

afterEach(async () => {
  await stack?.close();
  stack = undefined;
});

async function start(options: StartUcpStackOptions = {}): Promise<string> {
  stack = await startUcpStack({
    publicBaseUrl: 'https://shop.example',
    platforms: [{ id: 'google', apiKey: 'google-key', profiles: ['https://platform.example/ucp'] }],
    ...options,
  });
  return stack.url;
}

describe('the UCP profile', () => {
  it('is served to anyone, validates, and names the gateway and the public key', async () => {
    const response = await fetch(`${await start()}/.well-known/ucp`, { redirect: 'error' });
    const profile = (await response.json()) as UcpProfile;

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(validateUcpDocument('businessProfile', profile)).toBeUndefined();
    expect(profile).toMatchObject({
      ucp: {
        version: '2026-04-08',
        services: {
          'dev.ucp.shopping': [{ transport: 'rest', endpoint: 'https://shop.example/ucp' }],
        },
        payment_handlers: PAYMENT_HANDLERS,
      },
      signing_keys: [EC_KEY],
    });
    expect(Object.keys(profile.ucp.capabilities ?? {}).sort()).toEqual([
      'dev.ucp.shopping.checkout',
      'dev.ucp.shopping.discount',
      'dev.ucp.shopping.fulfillment',
      'dev.ucp.shopping.order',
    ]);
  });

  it('leaves orders and keys out when no order resource is configured', async () => {
    const { getOrder: _, ...operations } = OPERATIONS;
    const response = await fetch(`${await start({ operations, signingKeys: [] })}/.well-known/ucp`);
    const profile = (await response.json()) as UcpProfile;

    expect(profile.ucp.capabilities).not.toHaveProperty(['dev.ucp.shopping.order']);
    expect(profile).not.toHaveProperty('signing_keys');
  });

  it('may be cached by anyone for at least a minute', async () => {
    const response = await fetch(`${await start()}/.well-known/ucp`);
    const directives = (response.headers.get('cache-control') ?? '').split(/,\s*/);
    const maxAge = directives.find((directive) => directive.startsWith('max-age='));

    expect(directives).toContain('public');
    expect(Number(maxAge?.slice('max-age='.length))).toBeGreaterThanOrEqual(60);
    expect(directives).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/private|no-store|no-cache/)]),
    );
  });

  it('answers 503 once the adapter has stopped, there and on the operations', async () => {
    const url = await start();
    expect((await stack?.adapter.health())?.status).toBe('pass');
    await stack?.adapter.stop();
    const profile = await fetch(`${url}/.well-known/ucp`);
    const operation = await fetch(`${url}/ucp/checkout-sessions`, { method: 'POST' });

    expect((await stack?.adapter.health())?.status).toBe('fail');
    expect(profile.headers.get('cache-control')).toBeNull();
    for (const response of [profile, operation]) {
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('5');
      expect(await response.json()).toEqual({
        code: 'service_unavailable',
        content: 'The UCP adapter is not running.',
      });
    }
  });
});

// If UCP fails to start, the gateway still serves /health
describe('an invalid setup serves no UCP at all', () => {
  const withHeader = (name: string): StartUcpStackOptions => ({
    resources: (all) =>
      all.map((resource) =>
        resource.id === 'order'
          ? { ...resource, handler: { ...resource.handler, headers: { [name]: 'profile="x"' } } }
          : resource,
      ),
  });
  const cases: readonly (readonly [string, StartUcpStackOptions])[] = [
    ['an order resource without a signing key', { signingKeys: [] }],
    [
      'a signing key without an order resource',
      { operations: { ...OPERATIONS, getOrder: undefined } as never },
    ],
    ['an operation without a resource', { operations: { ...OPERATIONS, cancelCheckout: 'none' } }],
    [
      'an operation mapped to a resource that is not exposed via ucp',
      {
        resources: (all) =>
          all.map((resource) =>
            resource.id === 'get' ? { ...resource, exposedVia: ['http'] } : resource,
          ),
      },
    ],
    ['a resource that sets its own UCP-Agent', withHeader('UCP-Agent')],
    ['a resource that sets its own profile header', withHeader('Agent-Platform-Profile')],
    [
      'a repeated API key',
      {
        platforms: [
          { id: 'a', apiKey: 'same', profiles: ['https://a.example/ucp'] },
          { id: 'b', apiKey: 'same', profiles: ['https://b.example/ucp'] },
        ],
      },
    ],
    ['responses kept for less than 24 hours', { retentionHours: 23.9 }],
    ['a retention that is not a number', { retentionHours: Number.NaN }],
    [
      'a store without idempotency methods',
      { storeOverrides: () => ({ claimIdempotencyKey: undefined }) as never },
    ],
  ];

  it.each(cases)('%s', async (_label, options) => {
    const url = await start(options);

    expect((await fetch(`${url}/.well-known/ucp`)).status).toBe(404);
    expect((await fetch(`${url}/ucp/checkout-sessions`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${url}/health`)).status).toBe(200);
  });

  it('starts when a resource sets another header', async () => {
    const url = await start(withHeader('X-Merchant-Token'));

    expect((await fetch(`${url}/.well-known/ucp`)).status).toBe(200);
  });
});
