/**
 * An adapter failure leaves the rest of the gateway running. Reject invalid
 * UCP settings at config load so the gateway can't start without UCP by mistake.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseConfig } from '../../../src/config/schema';
import { type CommerceError, isCommerceError } from '../../../src/core';
import { EC_KEY } from '../protocols-ucp/fixtures';
import { validRawConfig } from './fixtures';

type Raw = Record<string, unknown>;

const API_KEY = 'agent-key-1';
const OPERATIONS = {
  createCheckout: 'ucp_checkout_create',
  getCheckout: 'ucp_checkout_get',
  updateCheckout: 'ucp_checkout_update',
  completeCheckout: 'ucp_checkout_complete',
  cancelCheckout: 'ucp_checkout_cancel',
};
const PLATFORM = {
  id: 'example-agent',
  apiKey: API_KEY,
  profiles: ['https://agent.example.com/.well-known/ucp'],
};
const HANDLERS = { 'com.example.pay': [{ id: 'example_pay', version: '2026-01-11' }] };

const SCHEMAS: Raw = {
  path: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  body: { type: 'object', additionalProperties: true },
};

// A free resource whose input schema and backend bindings use the same keys
function resource(keys: readonly string[], overrides: Raw = {}): Raw {
  return {
    name: 'UCP operation',
    input: {
      type: 'object',
      properties: Object.fromEntries(keys.map((key) => [key, SCHEMAS[key]])),
      required: [...keys],
    },
    backend: {
      type: 'http',
      method: 'POST',
      url: 'http://localhost:3000/checkout',
      inputBindings: Object.fromEntries(keys.map((key) => [key, key])),
    },
    pricing: { type: 'free' },
    expose: ['ucp'],
    ...overrides,
  };
}

// Override UCP settings and resources in a valid config. Set a UCP option to `undefined` to omit it
function withUcp(ucp: Raw = {}, resources: Raw = {}): Raw {
  const raw = validRawConfig();
  const block = {
    enabled: true,
    platforms: [PLATFORM],
    operations: OPERATIONS,
    paymentHandlers: HANDLERS,
    ...ucp,
  };
  (raw['protocols'] as Raw)['ucp'] = Object.fromEntries(
    Object.entries(block).filter(([, value]) => value !== undefined),
  );
  Object.assign(raw['resources'] as Raw, {
    ucp_checkout_create: resource(['body']),
    ucp_checkout_get: resource(['path']),
    ucp_checkout_update: resource(['path', 'body']),
    ucp_checkout_complete: resource(['path', 'body']),
    ucp_checkout_cancel: resource(['path']),
    ucp_order_get: resource(['path']),
    ...resources,
  });
  return raw;
}

const WITH_ORDERS = {
  operations: { ...OPERATIONS, getOrder: 'ucp_order_get' },
  signingKeys: [EC_KEY],
};

const load = (raw: Raw, env: NodeJS.ProcessEnv = {}) => parseConfig(raw, env).protocols.ucp;

function refusal(raw: Raw): CommerceError {
  try {
    parseConfig(raw, {});
  } catch (error) {
    if (isCommerceError(error) && error.code === 'CONFIG_INVALID') return error;
    throw error;
  }
  return expect.unreachable('the config was accepted');
}
const refusedPath = (error: CommerceError) => {
  const issues = error.details?.['issues'] as { path: string }[] | undefined;
  return issues?.[0]?.path ?? error.details?.['path'];
};

describe('protocols.ucp', () => {
  it('fills in the mount and the 48-hour retention, and leaves unset options out', () => {
    expect(load(withUcp())).toEqual({
      enabled: true,
      mountPath: '/ucp',
      platforms: [PLATFORM],
      operations: OPERATIONS,
      paymentHandlers: HANDLERS,
      idempotency: { retentionHours: 48 },
    });
  });

  it('accepts the block in docs/configuration.md, with its variables from the environment', () => {
    const docs = readFileSync('docs/configuration.md', 'utf8');
    const block = /## `protocols\.ucp`[\s\S]*?```yaml\n([\s\S]*?)```/.exec(docs)?.[1] ?? '';
    const { protocols } = parse(block) as { protocols: { ucp: Raw } };

    expect(
      load(withUcp(protocols.ucp), {
        UCP_EXAMPLE_AGENT_API_KEY: API_KEY,
        UCP_ORDER_KEY_X: EC_KEY.x,
        UCP_ORDER_KEY_Y: EC_KEY.y,
      }),
    ).toEqual({
      enabled: true,
      mountPath: '/ucp',
      platforms: [PLATFORM],
      operations: { ...OPERATIONS, getOrder: 'ucp_order_get' },
      paymentHandlers: HANDLERS,
      signingKeys: [{ kid: 'orders-1', kty: 'EC', crv: 'P-256', x: EC_KEY.x, y: EC_KEY.y }],
      discount: true,
      fulfillment: true,
      idempotency: { retentionHours: 48 },
    });
  });

  it('reads switches and numbers that environment variables turned into strings', () => {
    const raw = withUcp({
      enabled: '${ON}',
      mountPath: '/agents/ucp',
      discount: '${OFF}',
      fulfillment: '${ON}',
      idempotency: { retentionHours: '${HOURS}' },
    });
    expect(load(raw, { ON: 'true', OFF: 'false', HOURS: '24' })).toMatchObject({
      enabled: true,
      mountPath: '/agents/ucp',
      discount: false,
      fulfillment: true,
      idempotency: { retentionHours: 24 },
    });
  });

  it('keeps a fulfillment config object as written', () => {
    const fulfillment = { allows_multi_destination: { shipping: true } };
    expect(load(withUcp({ fulfillment }))?.fulfillment).toEqual(fulfillment);
  });

  it.each([
    ['absent', undefined],
    ['disabled', { enabled: false, mountPath: '/mcp', platforms: [] }],
  ])('leaves the config without a ucp key when the block is %s', (_label, ucp) => {
    const raw = validRawConfig();
    if (ucp !== undefined) (raw['protocols'] as Raw)['ucp'] = ucp;
    expect(Object.keys(parseConfig(raw, {}).protocols)).toEqual(['http', 'mcp', 'a2a', 'acp']);
  });

  it('refuses a resource exposed via ucp while UCP is off', () => {
    const raw = validRawConfig();
    (raw['resources'] as { weather_basic: Raw }).weather_basic['expose'] = ['http', 'ucp'];
    const error = refusal(raw);
    expect(refusedPath(error)).toBe('resources.weather_basic.expose');
    expect(error.message).toContain('protocols.ucp.enabled is false');
  });

  const { getCheckout: _get, ...withoutGet } = OPERATIONS;
  it.each<[string, Raw, string]>([
    ['no platforms', { platforms: undefined }, 'protocols.ucp.platforms'],
    ['an empty platform list', { platforms: [] }, 'protocols.ucp.platforms'],
    ['no payment handlers', { paymentHandlers: undefined }, 'protocols.ucp.paymentHandlers'],
    ['no operations', { operations: undefined }, 'protocols.ucp.operations.createCheckout'],
    ['an unmapped operation', { operations: withoutGet }, 'protocols.ucp.operations.getCheckout'],
    [
      'an unknown operation',
      { operations: { ...OPERATIONS, refund: 'ucp_order_get' } },
      'protocols.ucp.operations.refund',
    ],
    [
      'one resource for two operations',
      { operations: { ...OPERATIONS, cancelCheckout: 'ucp_checkout_get' } },
      'protocols.ucp.operations.cancelCheckout',
    ],
    ['an unknown key', { webhooks: true }, 'protocols.ucp'],
    [
      'an unknown platform key',
      { platforms: [{ ...PLATFORM, url: 'x' }] },
      'protocols.ucp.platforms.0',
    ],
    [
      'a retention below 24 hours',
      { idempotency: { retentionHours: 23 } },
      'protocols.ucp.idempotency.retentionHours',
    ],
    ['a mount on the UCP profile', { mountPath: '/.well-known/ucp' }, 'protocols.ucp.mountPath'],
    ['a mount inside the MCP one', { mountPath: '/mcp/ucp' }, 'protocols.mcp.mountPath'],
  ])('refuses %s', (_label, ucp, path) => {
    expect(refusedPath(refusal(withUcp(ucp)))).toBe(path);
  });

  // Report adapter validation failures against the corresponding config path
  it.each<[string, Raw, string]>([
    [
      'orders without a signing key',
      { operations: WITH_ORDERS.operations },
      'protocols.ucp.signingKeys',
    ],
    ['a signing key without orders', { signingKeys: [EC_KEY] }, 'protocols.ucp.signingKeys'],
    [
      'a private signing key',
      { ...WITH_ORDERS, signingKeys: [{ ...EC_KEY, d: 'private-half' }] },
      'protocols.ucp.signingKeys[0]',
    ],
    [
      'two platforms with one API key',
      { platforms: [PLATFORM, { ...PLATFORM, id: 'b', profiles: ['https://b.example/ucp'] }] },
      'protocols.ucp.platforms[1].apiKey',
    ],
    [
      'a plain HTTP profile away from loopback',
      { platforms: [{ ...PLATFORM, profiles: ['http://agent.example.com/ucp'] }] },
      'protocols.ucp.platforms[0].profiles[0]',
    ],
    [
      'a handler schema on a foreign domain',
      {
        paymentHandlers: {
          'com.example.pay': [
            { id: 'a', version: '2026-01-11', schema: 'https://other.example/schema.json' },
          ],
        },
      },
      'protocols.ucp.paymentHandlers["com.example.pay"]',
    ],
    [
      'a handler that is not valid UCP',
      { paymentHandlers: { 'com.example.pay': [{ id: 'a', version: 'v1' }] } },
      'protocols.ucp',
    ],
    [
      'a fulfillment object that is not valid UCP',
      { fulfillment: { allows_multi_destination: 1 } },
      'protocols.ucp.fulfillment',
    ],
  ])('refuses %s, without printing a key', (_label, ucp, path) => {
    const error = refusal(withUcp(ucp));
    expect(refusedPath(error)).toBe(path);
    expect(error.message).toContain(`${path}: UCP `);
    const printed = error.message + JSON.stringify(error.details);
    expect(printed).not.toContain(API_KEY);
    expect(printed).not.toContain('private-half');
  });

  it('refuses a public URL without HTTPS away from loopback', () => {
    const raw = withUcp();
    (raw['merchant'] as Raw)['publicBaseUrl'] = 'http://shop.example.com';
    expect(refusedPath(refusal(raw))).toBe('merchant.publicBaseUrl');
  });

  it.each<[string, Raw | undefined, string]>([
    ['does not exist', undefined, 'not defined under "resources"'],
    ['is not exposed via ucp', { expose: ['http'] }, 'does not list "ucp" in its expose'],
    [
      'has a price',
      {
        pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
        payments: ['x402'],
      },
      'must use pricing.type "free"',
    ],
    [
      'accepts no id',
      { input: { type: 'object', properties: { ...SCHEMAS, path: { type: 'object' } } } },
      'without declaring "id"',
    ],
    [
      'accepts no body',
      { input: { type: 'object', properties: { path: SCHEMAS['path'] } } },
      'without declaring "body"',
    ],
    [
      'requires a key the operation does not send',
      {
        input: {
          type: 'object',
          properties: { ...SCHEMAS, query: { type: 'object' } },
          required: ['query'],
        },
      },
      'requires "query"',
    ],
  ])('refuses a mapped resource that %s', (_label, overrides, message) => {
    const update = overrides && {
      ...resource(['path', 'body']),
      backend: { type: 'http', method: 'PUT', url: 'http://localhost:3000/checkout' },
      ...overrides,
    };
    const raw = withUcp({}, { ucp_checkout_update: update });
    if (update === undefined) delete (raw['resources'] as Raw)['ucp_checkout_update'];
    const error = refusal(raw);
    expect(refusedPath(error)).toBe('protocols.ucp.operations.updateCheckout');
    expect(error.message).toContain(message);
  });

  it.each(['ucp-AGENT', 'agent-PLATFORM-profile'])(
    'refuses a mapped resource that sets %s, whatever its case',
    (name) => {
      const { backend, ...rest } = resource(['path']) as { backend: Raw };
      const headers = { [name]: 'https://fixed.example/ucp' };
      const error = refusal(
        withUcp(WITH_ORDERS, { ucp_order_get: { ...rest, backend: { ...backend, headers } } }),
      );
      expect(refusedPath(error)).toBe('resources.ucp_order_get.backend.headers');
    },
  );
});
