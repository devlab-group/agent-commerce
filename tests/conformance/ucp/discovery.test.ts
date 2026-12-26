/**
 * Exercise `GET /.well-known/ucp` and the adapter mount through Fastify.
 * Check the profile headers against "Hosting" in UCP's `overview.md`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createGateway, type GatewayInstance } from '../../../src/gateway';
import { createUcpAdapter } from '../../../src/protocols/ucp/adapter';
import { validateUcpDocument } from '../../../src/protocols/ucp/validation';
import { createFakeStore, makeGatewayConfig } from '../../unit/gateway/helpers';
import { EC_KEY } from '../../unit/protocols-ucp/fixtures';

// The gateway defaults to silent logging in tests unless LOG_LEVEL overrides it
process.env['NODE_ENV'] = 'test';

let gateway: GatewayInstance | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

const OPTIONS = {
  mountPath: '/ucp',
  paymentHandlers: { 'com.google.pay': [{ id: 'gpay_1234', version: '2026-01-11' }] },
  orders: true,
  signingKeys: [EC_KEY],
};

async function start(adapter = createUcpAdapter(OPTIONS)): Promise<string> {
  gateway = await createGateway({
    config: makeGatewayConfig({
      merchant: {
        id: 'demo-store',
        name: 'Demo Store',
        publicBaseUrl: 'https://shop.example',
      },
      resources: [],
      payments: {},
    }),
    store: createFakeStore(),
    paymentProviders: [],
    protocolAdapters: [adapter],
  });
  return (await gateway.listen()).url;
}

describe('the UCP profile', () => {
  it('is served to anyone, validates, and names the gateway and the public key', async () => {
    const response = await fetch(`${await start()}/.well-known/ucp`, { redirect: 'error' });
    const profile = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(validateUcpDocument('businessProfile', profile)).toBeUndefined();
    expect(profile).toMatchObject({
      ucp: {
        version: '2026-04-08',
        services: {
          'dev.ucp.shopping': [{ transport: 'rest', endpoint: 'https://shop.example/ucp' }],
        },
        payment_handlers: OPTIONS.paymentHandlers,
      },
      signing_keys: [EC_KEY],
    });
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

  it('answers 404 in JSON for a path under the mount that is no operation', async () => {
    const response = await fetch(`${await start()}/ucp/unknown`, { method: 'POST', body: '{}' });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      code: 'not_found',
      content: 'No UCP operation has this path.',
    });
  });

  it('is absent when the merchant configuration is invalid, and the gateway still runs', async () => {
    const url = await start(createUcpAdapter({ ...OPTIONS, signingKeys: [] }));

    expect((await fetch(`${url}/.well-known/ucp`)).status).toBe(404);
    expect((await fetch(`${url}/health`)).status).toBe(200);
  });

  it('answers 503 once the adapter has stopped', async () => {
    const adapter = createUcpAdapter(OPTIONS);
    const url = await start(adapter);
    expect((await adapter.health()).status).toBe('pass');
    await adapter.stop();
    const response = await fetch(`${url}/.well-known/ucp`);

    expect((await adapter.health()).status).toBe('fail');
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBeNull();
    expect(await response.json()).toEqual({
      code: 'service_unavailable',
      content: 'The UCP adapter is not running.',
    });
  });
});
