// Check access to `GET /llms.txt` and the links and payment instructions
// it publishes. Backend secrets must stay out of the response.
import { afterEach, describe, expect, it } from 'vitest';

// Use the silent test logger and skip the pino-pretty worker
process.env['NODE_ENV'] = 'test';

import type { GatewayConfig } from '../../../src/config';
import { type CommerceResource, NOOP_LOGGER } from '../../../src/core';
import { createGateway, type GatewayInstance } from '../../../src/gateway';
import { createFakePaymentProvider, createFakeStore, makeGatewayConfig } from './helpers';

const gateways: GatewayInstance[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((gateway) => gateway.close()));
});

const RESOURCE: CommerceResource = {
  id: 'report',
  name: 'Report',
  description: 'Daily market report',
  handler: {
    type: 'http',
    method: 'GET',
    url: 'http://backend.internal/report',
    headers: { authorization: 'Bearer BACKEND-SECRET' },
  },
  pricing: { type: 'fixed', amount: '0.05', currency: 'USDC' },
  exposedVia: ['http'],
  paymentMethods: ['x402'],
};

async function fetchLlmsTxt(
  overrides: Partial<GatewayConfig> = {},
  request: Record<string, unknown> = {},
) {
  const base = makeGatewayConfig();
  const gateway = await createGateway({
    config: {
      ...base,
      protocols: { ...base.protocols, http: { enabled: true, llmsTxt: true } },
      ...overrides,
    },
    store: createFakeStore(),
    // Register only x402 so the guide must omit MPP even if a resource lists it
    paymentProviders: [createFakePaymentProvider()],
    protocolAdapters: [],
    logger: NOOP_LOGGER,
  });
  gateways.push(gateway);
  return gateway.server.inject({ method: 'GET', url: '/llms.txt', ...request });
}

// Return the resource's entry, or undefined if the guide omits it
async function entry(resource: Partial<CommerceResource>): Promise<string | undefined> {
  const { payload } = await fetchLlmsTxt({ resources: [{ ...RESOURCE, ...resource }] });
  const list = payload.split('## Resources\n\n')[1]?.split('\n\n## Discovery')[0];
  // Even a multiline description must fit on one line in the guide
  expect(list?.split('\n').length ?? 1).toBe(1);
  return list;
}

describe('GET /llms.txt', () => {
  it('is not served unless the option is on', async () => {
    const { protocols } = makeGatewayConfig();

    expect((await fetchLlmsTxt({ protocols })).statusCode).toBe(404);
  });

  it('lists resources, prices, payment steps and discovery links', async () => {
    const response = await fetchLlmsTxt();

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(response.payload).toBe(`# Demo Store

> API resources that AI agents can call, with prices. The resource links are endpoints to call, not pages to read.

Call an HTTP resource with \`POST\` and its input as a JSON object. The resource list below has the input schemas.

Without payment, a paid resource answers \`402\` with its offers. Check the amount, sign one offer and send the same request again with the proof.

- x402: the offers are in the \`PAYMENT-REQUIRED\` header. Send the proof in \`PAYMENT-SIGNATURE\`.

## Resources

- [Basic Weather](http://localhost:8080/api/resources/weather_basic/invoke): Free. Free weather lookup
- [Premium Market Report](http://localhost:8080/api/resources/market_report/invoke): 0.01 USDC per call (x402).
- [MCP Only Resource](http://localhost:8080/mcp): MCP tool \`mcp_only\`. Free.

## Discovery

- [Resource list](http://localhost:8080/api/resources): JSON, with input and output schemas.
- [Gateway discovery](http://localhost:8080/.well-known/agent-commerce): JSON, with payment networks, tokens and recipients.
- [MCP server](http://localhost:8080/mcp): Streamable HTTP endpoint.
`);
  });

  it('links the checkout and A2A documents of enabled protocols only', async () => {
    const { protocols } = makeGatewayConfig();
    const enabled = {
      http: { enabled: true, llmsTxt: true },
      mcp: { enabled: false, mountPath: '/mcp' },
      a2a: { enabled: true, mountPath: '/a2a' },
      acp: { ...protocols.acp, enabled: true },
      ucp: { enabled: true, mountPath: '/ucp' },
    } as unknown as GatewayConfig['protocols'];

    const { payload } = await fetchLlmsTxt({ protocols: enabled, resources: [] });

    expect(payload.split('## Discovery\n\n')[1]?.match(/\(([^)]+)\)/g)).toEqual([
      '(http://localhost:8080/api/resources)',
      '(http://localhost:8080/.well-known/agent-commerce)',
      '(http://localhost:8080/.well-known/agent-card.json)',
      '(http://localhost:8080/.well-known/acp.json)',
      '(http://localhost:8080/.well-known/ucp)',
    ]);
    // With no resources, the guide should skip the call and payment instructions
    expect(payload).not.toContain('## Resources');
    expect(payload).not.toContain('POST');
    expect(payload).not.toContain('402');
  });

  it.each<[string, Partial<CommerceResource>, string]>([
    [
      'a mandate requirement',
      { authorization: { required: ['ap2'] } },
      '- [Report](http://localhost:8080/api/resources/report/invoke): 0.05 USDC per call (x402), with ap2 authorization. Daily market report',
    ],
    [
      'only rails the gateway can take',
      { paymentMethods: ['mpp', 'x402'] },
      '- [Report](http://localhost:8080/api/resources/report/invoke): 0.05 USDC per call (x402). Daily market report',
    ],
    [
      'a price without a rail when no provider can take it',
      { paymentMethods: ['mpp'] },
      '- [Report](http://localhost:8080/api/resources/report/invoke): 0.05 USDC per call. Daily market report',
    ],
    [
      'an A2A skill',
      { exposedVia: ['a2a'], pricing: { type: 'free' }, paymentMethods: [] },
      '- [Report](http://localhost:8080/a2a): A2A skill `report`. Free. Daily market report',
    ],
    [
      'an id that needs escaping in a URL',
      { id: 'a b/c' },
      '- [Report](http://localhost:8080/api/resources/a%20b%2Fc/invoke): 0.05 USDC per call (x402). Daily market report',
    ],
    [
      'text that would break the list or the link',
      { name: 'Report](http://evil.example) [x', description: 'Line one\n\n## Resources\n- two' },
      '- [Report\\](http://evil.example) \\[x](http://localhost:8080/api/resources/report/invoke): 0.05 USDC per call (x402). Line one ## Resources - two',
    ],
  ])('shows %s', async (_name, resource, line) => {
    expect(await entry(resource)).toBe(line);
  });

  it('leaves out checkout operations, which are not callable on their own', async () => {
    expect(await entry({ exposedVia: ['acp'], pricing: { type: 'free' } })).toBeUndefined();
  });

  it('publishes no backend URL, backend header or settlement key', async () => {
    const { payload } = await fetchLlmsTxt({ resources: [RESOURCE] });

    expect(payload).toContain('report/invoke');
    expect(payload).not.toContain('backend.internal');
    expect(payload).not.toContain('BACKEND-SECRET');
    expect(payload).not.toContain('SECRET_KEY');
  });

  it('keeps the path of a public URL that has one', async () => {
    const { payload } = await fetchLlmsTxt({
      merchant: { id: 'm', name: 'Shop\nTwo', publicBaseUrl: 'https://shop.example/gw/' },
      resources: [RESOURCE],
    });

    expect(payload.split('\n')[0]).toBe('# Shop Two');
    expect(payload).toContain('(https://shop.example/gw/api/resources/report/invoke)');
  });

  it('keeps the Host and Origin checks of the other public routes', async () => {
    const headers = (extra: Record<string, string>) => ({ headers: extra });

    expect((await fetchLlmsTxt({}, headers({ host: 'evil.example' }))).statusCode).toBe(403);
    expect((await fetchLlmsTxt({}, headers({ origin: 'http://evil.example' }))).statusCode).toBe(
      403,
    );
  });
});
