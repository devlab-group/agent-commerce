import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../../src/config/schema';
import {
  type CommerceError,
  type CommerceResource,
  isCommerceError,
  PAYMENT_METHOD_NAMES,
  RESERVED_INPUT_FIELDS,
} from '../../../src/core';
import { compileJsonSchema, validateBackendRequestShape } from '../../../src/core/execution';
import { validRawConfig } from './fixtures';

const ARBITRUM_SEPOLIA = {
  network: 'eip155:421614',
  asset: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
  assetName: 'USD Coin',
};

// Asserts CONFIG_INVALID at `path`: `details.path` for a business rule, the
// first issue's path for a shape error. A bare "it threw" also passes when an
// unrelated defect earlier in the fixture fails first.
function expectConfigInvalid(
  fn: () => unknown,
  path: string,
  message?: string | RegExp,
): CommerceError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  if (!isCommerceError(thrown)) {
    return expect.unreachable(`expected CONFIG_INVALID, got ${String(thrown)}`);
  }
  expect(thrown.code).toBe('CONFIG_INVALID');
  const issues = thrown.details?.['issues'];
  const actual = Array.isArray(issues)
    ? (issues[0] as { path?: unknown } | undefined)?.path
    : thrown.details?.['path'];
  expect(actual, thrown.message).toBe(path);
  if (message !== undefined) expect(thrown.message).toMatch(message);
  return thrown;
}

describe('parseConfig', () => {
  it('accepts a valid config and normalizes resources to a canonical array', () => {
    const config = parseConfig(validRawConfig(), {});
    expect(config.version).toBe(1);
    expect(config.merchant.id).toBe('demo-store');
    expect(config.resources).toHaveLength(2);

    const weather = config.resources.find((r) => r.id === 'weather_basic');
    expect(weather).toBeDefined();
    expect(weather?.pricing).toEqual({ type: 'free' });
    expect(weather?.exposedVia).toEqual(['http', 'mcp']);
    expect(weather?.handler.url).toBe('http://localhost:3000/api/weather/{city}');

    const report = config.resources.find((r) => r.id === 'market_report');
    expect(report?.pricing).toEqual({ type: 'fixed', amount: '0.01', currency: 'USDC' });
    expect(report?.paymentMethods).toEqual(['x402']);

    expect(config.payments.x402?.enabled).toBe(true);
    expect(config.payments.x402?.facilitator).toEqual({
      mode: 'local',
      signerPrivateKey: '0xFACILITATOR_KEY',
    });
  });

  it('rejects an unknown top-level key with a clear path', () => {
    const raw = { ...validRawConfig(), unknownTopLevelField: true };
    expectConfigInvalid(() => parseConfig(raw, {}), '$', /unknownTopLevelField/);
  });

  // A misspelled optional key would otherwise load as if absent: `authorisation:`
  // on a resource would drop its mandate requirement without a word
  it.each([
    'merchant',
    'server',
    'storage.receipts',
    'protocols.mcp',
    'resources.market_report',
    'resources.market_report.backend',
    'resources.market_report.pricing',
    'payments',
    'payments.x402',
    'payments.x402.facilitator',
  ])('rejects an unknown key under %s, naming the block', (where) => {
    const raw = validRawConfig();
    let node: unknown = raw;
    for (const key of where.split('.')) node = (node as Record<string, unknown>)[key];
    (node as Record<string, unknown>)['unexpectedKey'] = true;
    expectConfigInvalid(() => parseConfig(raw, {}), where, /unexpectedKey/);
  });

  it('rejects a config missing a required field', () => {
    const raw = validRawConfig();
    delete (raw['merchant'] as Record<string, unknown>)['id'];
    expectConfigInvalid(() => parseConfig(raw, {}), 'merchant.id');
  });

  it('rejects an unsupported config version with a clear message', () => {
    const raw = { ...validRawConfig(), version: 2 };
    expectConfigInvalid(() => parseConfig(raw, {}), 'version', /Unsupported config version "2"/);
  });

  it('rejects a quoted version "1" with the version message, not a generic zod one', () => {
    const raw = { ...validRawConfig(), version: '1' };
    expect(() => parseConfig(raw, {})).toThrowError(
      /Unsupported config version "1".*written as a number without quotes/,
    );
  });

  it('rejects a backend header that fetch would refuse, naming the key but not the value', () => {
    for (const headers of [{ 'x-api-key': 'secret\ntoken' }, { 'bad name': 'x' }]) {
      const raw = validRawConfig();
      const resources = raw['resources'] as Record<string, Record<string, unknown>>;
      const [resource] = Object.values(resources);
      (resource?.['backend'] as Record<string, unknown>)['headers'] = headers;
      const [key] = Object.keys(headers);
      const error = expectConfigInvalid(
        () => parseConfig(raw, {}),
        `resources.weather_basic.backend.headers.${key}`,
        `backend header "${key}"`,
      );
      expect(JSON.stringify(error.toInfo())).not.toContain('secret');
    }
  });

  it('accepts a backend header value with trailing whitespace, which fetch trims', () => {
    const raw = validRawConfig();
    const [resource] = Object.values(raw['resources'] as Record<string, Record<string, unknown>>);
    (resource?.['backend'] as Record<string, unknown>)['headers'] = { 'x-api-key': 'token\n' };
    expect(() => parseConfig(raw, {})).not.toThrow();
  });

  it('rejects a config missing the version field entirely', () => {
    const raw = validRawConfig();
    delete raw['version'];
    expectConfigInvalid(() => parseConfig(raw, {}), 'version', /missing required field "version"/);
  });

  it('rejects pricing.type "dynamic" with an explicit not-supported message', () => {
    const raw = validRawConfig();
    (raw['resources'] as Record<string, unknown>)['dynamic_res'] = {
      name: 'Dynamic',
      backend: { type: 'http', method: 'GET', url: 'http://localhost:3000/x' },
      pricing: { type: 'dynamic', resolver: 'some-resolver' },
      expose: ['http'],
    };
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.dynamic_res.pricing.type',
      'not supported in this release',
    );
  });

  it.each(['0,01', '$0.01', '1e-2', '-1'])(
    'rejects the malformed pricing.amount %s, which a bare string schema passes and every purchase fails',
    (amount) => {
      const raw = validRawConfig();
      (
        raw['resources'] as { market_report: { pricing: Record<string, unknown> } }
      ).market_report.pricing['amount'] = amount;
      expectConfigInvalid(
        () => parseConfig(raw, {}),
        'resources.market_report.pricing.amount',
        'plain positive decimal',
      );
    },
  );

  it('rejects pricing.amount "0" explicitly, pointing at pricing: { type: free }', () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { market_report: { pricing: Record<string, unknown> } }
    ).market_report.pricing['amount'] = '0';
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.market_report.pricing.amount',
      /cannot cost zero.*type: free/,
    );
  });

  it('rejects pricing.amount with more fractional digits than the asset can represent', () => {
    const raw = validRawConfig();
    // assetDecimals in validRawConfig() is 6
    (
      raw['resources'] as { market_report: { pricing: Record<string, unknown> } }
    ).market_report.pricing['amount'] = '0.0000001';
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.market_report.pricing.amount',
      'more precision',
    );
  });

  it("accepts a pricing.amount using exactly the asset's decimal precision (control)", () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { market_report: { pricing: Record<string, unknown> } }
    ).market_report.pricing['amount'] = '0.000001';
    const config = parseConfig(raw, {});
    expect(config.resources.find((r) => r.id === 'market_report')?.pricing).toEqual({
      type: 'fixed',
      amount: '0.000001',
      currency: 'USDC',
    });
  });

  describe('backend.url templating', () => {
    function withBackendUrl(url: string): Record<string, unknown> {
      const raw = validRawConfig();
      const resources = raw['resources'] as Record<string, Record<string, unknown>>;
      resources['templated'] = {
        name: 'Templated',
        input: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] },
        backend: { type: 'http', method: 'GET', url },
        pricing: { type: 'free' },
        expose: ['http'],
      };
      return raw;
    }

    // A parameter in the host would let caller input choose which host the
    // gateway calls (see validatePathParametersDeclared). In a host suffix the
    // text before the brace still parses as an origin, so only the check that
    // the prefix ends in `origin/` refuses it.
    it.each([
      ['the whole host', 'http://{host}/api'],
      ['a host prefix', 'http://{tenant}.api.internal/v1'],
      ['host and port', 'http://{host}:8080/api'],
      ['a host suffix', 'http://api{host}.internal/v1'],
    ])('refuses a parameter that spans %s', (_label, url) => {
      expectConfigInvalid(
        () => parseConfig(withBackendUrl(url), {}),
        'resources.templated.backend.url',
        'before the end of the host',
      );
    });

    it('refuses a parameter in the scheme, via the absolute-URL check', () => {
      // Refused before the host check: `{scheme}://...` does not parse as a
      // URL at all. Asserted separately so a change to either check is
      // visible.
      expectConfigInvalid(
        () => parseConfig(withBackendUrl('{scheme}://backend.local/api'), {}),
        'resources.templated.backend.url',
        'must be an absolute http:// or https:// URL',
      );
    });

    it.each([
      ['a path segment', 'http://backend.local/user/{host}'],
      ['a query value', 'http://backend.local/search?q={host}'],
      ['the whole path', 'http://backend.local/{host}'],
    ])('still accepts a parameter in %s', (_label, url) => {
      expect(() => parseConfig(withBackendUrl(url), {})).not.toThrow();
    });

    // A key substituted into the URL must not reach validate, doctor or
    // startup output, so a refused URL is never quoted
    it.each([
      [
        'a parameter in the host',
        'http://{host}.api.internal/v1?key=${BACKEND_KEY}',
        'before the end of the host',
      ],
      ['no scheme', 'backend.internal/v1?key=${BACKEND_KEY}', 'invalid backend.url'],
    ])('never quotes a refused backend.url with %s', (_label, url, message) => {
      const error = expectConfigInvalid(
        () => parseConfig(withBackendUrl(url), { BACKEND_KEY: 'BACKEND-KEY-IN-URL' }),
        'resources.templated.backend.url',
        message,
      );
      expect(JSON.stringify(error.toInfo())).not.toContain('BACKEND-KEY-IN-URL');
    });

    it('control: the key is substituted into a backend.url that loads', () => {
      const config = parseConfig(withBackendUrl('http://backend.local/{host}?key=${BACKEND_KEY}'), {
        BACKEND_KEY: 'BACKEND-KEY-IN-URL',
      });
      expect(config.resources.find((r) => r.id === 'templated')?.handler).toMatchObject({
        url: 'http://backend.local/{host}?key=BACKEND-KEY-IN-URL',
      });
    });
  });

  describe('closed-schema stamping', () => {
    // The validator applies an `additionalProperties` subschema recursively,
    // so config must close the nodes beneath it too
    it('closes objects nested under an additionalProperties subschema', () => {
      const raw = validRawConfig();
      const resources = raw['resources'] as Record<string, Record<string, unknown>>;
      resources['mapped'] = {
        name: 'Mapped',
        input: {
          type: 'object',
          properties: {
            meta: {
              type: 'object',
              additionalProperties: {
                type: 'object',
                properties: { name: { type: 'string' } },
              },
            },
          },
        },
        backend: { type: 'http', method: 'GET', url: 'http://localhost:3000/x' },
        pricing: { type: 'free' },
        expose: ['http'],
      };
      const config = parseConfig(raw, {});
      const schema = config.resources.find((r) => r.id === 'mapped')?.inputSchema as Record<
        string,
        unknown
      >;
      const meta = (schema['properties'] as Record<string, Record<string, unknown>>)['meta'];
      const valueSchema = meta?.['additionalProperties'] as Record<string, unknown>;
      expect(valueSchema['additionalProperties']).toBe(false);

      const validate = compileJsonSchema(schema);
      expect(validate({ meta: { any: { name: 'ok', SMUGGLED: 'x' } } }).valid).toBe(false);
      expect(validate({ meta: { any: { name: 'ok' } } }).valid).toBe(true);
    });
  });

  describe('x402 deployment guardrails', () => {
    const MERCHANT = '0x1111111111111111111111111111111111111111';
    const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
    // Base Sepolia's default USDC
    const BASE_SEPOLIA = {
      network: 'eip155:84532',
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      assetName: 'USDC',
    };

    function withX402(overrides: Record<string, unknown>): Record<string, unknown> {
      const raw = validRawConfig();
      const payments = raw['payments'] as { x402: Record<string, unknown> };
      payments.x402 = { ...payments.x402, ...overrides };
      return raw;
    }

    function messageFor(raw: Record<string, unknown>): string {
      try {
        parseConfig(raw, {});
      } catch (error) {
        if (isCommerceError(error) && error.code === 'CONFIG_INVALID') return error.message;
        throw error;
      }
      throw new Error('expected parseConfig to reject this configuration');
    }

    // A mainnet config that loads; tests that spread it change one field
    const MAINNET = {
      network: 'eip155:8453',
      asset: BASE_USDC,
      assetName: 'USD Coin',
      assetVersion: '2',
      payTo: MERCHANT,
      allowMainnet: true,
      facilitator: {
        mode: 'remote',
        url: 'https://facilitator.example.com',
        auth: { type: 'bearer', token: 'secret-token' },
      },
    };

    it('accepts a remote facilitator on a testnet', () => {
      const config = parseConfig(
        withX402({
          ...BASE_SEPOLIA,
          payTo: MERCHANT,
          facilitator: { mode: 'remote', url: 'https://facilitator.example.com' },
        }),
        {},
      );
      // Absent auth is normalized to an explicit "no credential", so nothing
      // downstream has to decide what `undefined` meant
      expect(config.payments.x402?.facilitator).toEqual({
        mode: 'remote',
        url: 'https://facilitator.example.com',
        auth: { type: 'none' },
      });
    });

    it('accepts a fully-specified mainnet configuration', () => {
      const config = parseConfig(
        withX402({
          network: 'eip155:8453',
          asset: BASE_USDC,
          assetName: 'USD Coin',
          payTo: MERCHANT,
          allowMainnet: true,
          facilitator: {
            mode: 'remote',
            url: 'https://facilitator.example.com',
            auth: { type: 'bearer', token: 'secret-token' },
          },
        }),
        {},
      );
      expect(config.payments.x402?.allowMainnet).toBe(true);
    });

    it('rejects an unknown CAIP-2 network', () => {
      expect(messageFor(withX402({ network: 'eip155:10' }))).toContain('not a known network');
      expect(messageFor(withX402({ network: 'solana:mainnet' }))).toContain('not a known network');
    });

    it('rejects a mainnet served by the in-process facilitator', () => {
      // The local facilitator signs with a key this process holds: a hot
      // wallet inside the resource server
      const message = messageFor(
        withX402({
          network: 'eip155:8453',
          asset: BASE_USDC,
          assetName: 'USD Coin',
          payTo: MERCHANT,
          allowMainnet: true,
        }),
      );
      expect(message).toContain('mainnet');
      expect(message).toContain('remote facilitator');
    });

    it('rejects a mainnet without an explicit opt-in', () => {
      const message = messageFor(
        withX402({
          network: 'eip155:8453',
          asset: BASE_USDC,
          assetName: 'USD Coin',
          payTo: MERCHANT,
          facilitator: {
            mode: 'remote',
            url: 'https://facilitator.example.com',
            auth: { type: 'bearer', token: 'secret-token' },
          },
        }),
      );
      expect(message).toContain('allowMainnet');
    });

    it('rejects an unauthenticated mainnet facilitator until it is accepted by name', () => {
      const unauthenticated = {
        network: 'eip155:8453',
        asset: BASE_USDC,
        assetName: 'USD Coin',
        payTo: MERCHANT,
        allowMainnet: true,
        facilitator: { mode: 'remote', url: 'https://facilitator.example.com/v2/x402' },
      };
      const message = messageFor(withX402(unauthenticated));
      expect(message).toContain('allowUnauthenticatedFacilitator');
      // The origin names the counterparty; the path is withheld because it can
      // carry a tenant or a key
      expect(message).toContain('https://facilitator.example.com');
      expect(message).not.toContain('/v2/x402');

      // Accepting it explicitly is allowed
      const config = parseConfig(
        withX402({ ...unauthenticated, allowUnauthenticatedFacilitator: true }),
        {},
      );
      expect(config.payments.x402?.allowUnauthenticatedFacilitator).toBe(true);
    });

    it('does not let allowUnauthenticatedFacilitator stand in for allowMainnet', () => {
      // Two separate decisions: "I meant to use real money" and "I accept this
      // counterparty". Neither implies the other.
      const message = messageFor(
        withX402({
          network: 'eip155:8453',
          asset: BASE_USDC,
          assetName: 'USD Coin',
          payTo: MERCHANT,
          allowUnauthenticatedFacilitator: true,
          facilitator: { mode: 'remote', url: 'https://facilitator.example.com' },
        }),
      );
      expect(message).toContain('allowMainnet');
    });

    it('needs no acknowledgment for an unauthenticated facilitator below mainnet', () => {
      // The public testnet facilitator takes no credential
      expect(() =>
        parseConfig(
          withX402({
            payTo: MERCHANT,
            facilitator: { mode: 'remote', url: 'https://x402.org/facilitator' },
          }),
          {},
        ),
      ).not.toThrow();
    });

    it('rejects a plain-HTTP facilitator on a public host', () => {
      const message = messageFor(
        withX402({
          payTo: MERCHANT,
          facilitator: { mode: 'remote', url: 'http://facilitator.example.com' },
        }),
      );
      expect(message).toContain('plain HTTP');
    });

    it('allows a plain-HTTP facilitator on a private host below mainnet', () => {
      // A dot-free host is a compose or k8s service name whose traffic stays
      // inside the deployment, so TLS is not required below mainnet
      expect(() =>
        parseConfig(
          withX402({
            payTo: MERCHANT,
            facilitator: { mode: 'remote', url: 'http://facilitator:4020' },
          }),
          {},
        ),
      ).not.toThrow();
    });

    it('rejects a well-known development payTo on a non-local deployment', () => {
      // The fixture's payTo is Anvil account #1, whose private key is public
      const message = messageFor(
        withX402({
          ...BASE_SEPOLIA,
          facilitator: { mode: 'remote', url: 'https://facilitator.example.com' },
        }),
      );
      expect(message).toContain('well-known Anvil development address');
    });

    it('rejects a mainnet assetName that is not the EIP-712 domain the token reports', () => {
      // Base mainnet USDC reports "USD Coin"; Base Sepolia's reports "USDC".
      // The name is part of the signed EIP-712 domain, so a wrong one would get
      // every payment refused after the buyer signed. Refused at load instead.
      const message = messageFor(
        withX402({
          network: 'eip155:8453',
          asset: BASE_USDC,
          assetName: 'USDC',
          payTo: MERCHANT,
          allowMainnet: true,
          facilitator: {
            mode: 'remote',
            url: 'https://facilitator.example.com',
            auth: { type: 'bearer', token: 'secret-token' },
          },
        }),
      );
      expect(message).toContain('EIP-712 domain name');
      expect(message).toContain('USD Coin');
    });

    it('accepts the EIP-712 domain the mainnet token actually reports', () => {
      expect(parseConfig(withX402(MAINNET), {}).payments.x402).toMatchObject({
        assetName: 'USD Coin',
        assetVersion: '2',
      });
    });

    it.each([
      [
        'an assetVersion the token does not report',
        { assetVersion: '1' },
        'payments.x402.assetVersion',
      ],
      [
        'a well-known Anvil payTo',
        { payTo: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' },
        'payments.x402.payTo',
      ],
    ])('rejects a mainnet config with %s', (_label, change, path) => {
      expectConfigInvalid(() => parseConfig(withX402({ ...MAINNET, ...change }), {}), path);
    });

    it('reads a templated allowMainnet as a boolean, so "false" is no opt-in', () => {
      const raw = withX402({ ...MAINNET, allowMainnet: '${ALLOW_X402_MAINNET}' });
      expectConfigInvalid(
        () => parseConfig(raw, { ALLOW_X402_MAINNET: 'false' }),
        'payments.x402.allowMainnet',
      );
      expect(parseConfig(raw, { ALLOW_X402_MAINNET: 'true' }).payments.x402?.allowMainnet).toBe(
        true,
      );
    });

    it('rejects a facilitator URL that is neither http nor https', () => {
      expect(
        messageFor(
          withX402({ payTo: MERCHANT, facilitator: { mode: 'remote', url: 'ftp://x402.invalid' } }),
        ),
      ).toContain('must be reached over https');
      expect(
        messageFor(
          withX402({ payTo: MERCHANT, facilitator: { mode: 'remote', url: 'not a url' } }),
        ),
      ).toContain('not a valid URL');
    });

    it('rejects plain HTTP on a mainnet even to a private host', () => {
      // The private-host exception applies below mainnet only
      const message = messageFor(
        withX402({
          network: 'eip155:8453',
          asset: BASE_USDC,
          assetName: 'USD Coin',
          payTo: MERCHANT,
          allowMainnet: true,
          facilitator: {
            mode: 'remote',
            url: 'http://facilitator:4020',
            auth: { type: 'bearer', token: 'secret-token' },
          },
        }),
      );
      expect(message).toContain('plain HTTP');
    });

    it('accepts a mainnet facilitator authenticated with CDP credentials', () => {
      const config = parseConfig(
        withX402({
          network: 'eip155:8453',
          asset: BASE_USDC,
          assetName: 'USD Coin',
          payTo: MERCHANT,
          allowMainnet: true,
          facilitator: {
            mode: 'remote',
            url: 'https://api.cdp.coinbase.com/platform/v2/x402',
            auth: { type: 'cdp', apiKeyId: 'key-id', apiKeySecret: 'key-secret' },
          },
        }),
        {},
      );
      expect(config.payments.x402?.facilitator).toMatchObject({
        mode: 'remote',
        auth: { type: 'cdp', apiKeyId: 'key-id', apiKeySecret: 'key-secret' },
      });
    });

    it('rejects an empty CDP credential rather than sending it', () => {
      const message = messageFor(
        withX402({
          payTo: MERCHANT,
          facilitator: {
            mode: 'remote',
            url: 'https://api.cdp.coinbase.com/platform/v2/x402',
            auth: { type: 'cdp', apiKeyId: 'key-id', apiKeySecret: '${CDP_SECRET:- }' },
          },
        }),
      );
      expect(message).toContain('apiKeySecret is empty');
    });

    // The SDK appends `/verify` to the URL string, so a query or fragment
    // would swallow the route
    it.each([
      ['a query string', 'https://facilitator.example.com/api?api_key=abc', 'none'],
      ['an empty query', 'https://facilitator.example.com/api?', 'none'],
      ['a fragment', 'https://facilitator.example.com/api#abc', 'none'],
      ['a query on the CDP URL', 'https://api.cdp.coinbase.com/platform/v2/x402?tenant=abc', 'cdp'],
      ['a fragment on the CDP URL', 'https://api.cdp.coinbase.com/platform/v2/x402#abc', 'cdp'],
    ])('rejects a facilitator url with %s', (_label, url, type) => {
      const auth =
        type === 'cdp' ? { type, apiKeyId: 'key-id', apiKeySecret: 'key-secret' } : { type };
      const message = messageFor(
        withX402({ payTo: MERCHANT, facilitator: { mode: 'remote', url, auth } }),
      );
      expect(message).toContain('query string or fragment');
      expect(message).not.toContain('abc');
    });

    // The CDP JWT names CDP's host and route whatever URL is set
    it.each([
      ['another host', 'https://facilitator.example.com'],
      ['another CDP route', 'https://api.cdp.coinbase.com/platform/v1/x402'],
    ])('rejects CDP auth against %s', (_label, url) => {
      const message = messageFor(
        withX402({
          payTo: MERCHANT,
          facilitator: {
            mode: 'remote',
            url,
            auth: { type: 'cdp', apiKeyId: 'key-id', apiKeySecret: 'key-secret' },
          },
        }),
      );
      expect(message).toContain(
        'signs requests for https://api.cdp.coinbase.com/platform/v2/x402 only',
      );
    });

    it('accepts CDP auth with a trailing slash on its URL', () => {
      const config = parseConfig(
        withX402({
          payTo: MERCHANT,
          facilitator: {
            mode: 'remote',
            url: 'https://api.cdp.coinbase.com/platform/v2/x402/',
            auth: { type: 'cdp', apiKeyId: 'key-id', apiKeySecret: 'key-secret' },
          },
        }),
        {},
      );
      expect(config.payments.x402?.facilitator).toMatchObject({ mode: 'remote' });
    });

    it('rejects an auth type nobody implements, rather than sending nothing', () => {
      const raw = withX402({
        payTo: MERCHANT,
        facilitator: {
          mode: 'remote',
          url: 'https://facilitator.example.com',
          auth: { type: 'hmac', secret: 's' },
        },
      });
      expectConfigInvalid(
        () => parseConfig(raw, {}),
        'payments.x402.facilitator.auth.type',
        /'none' \| 'bearer' \| 'cdp'/,
      );
    });

    it('rejects an empty bearer token rather than sending it', () => {
      const raw = withX402({
        payTo: MERCHANT,
        facilitator: {
          mode: 'remote',
          url: 'https://facilitator.example.com',
          auth: { type: 'bearer', token: '${FACILITATOR_TOKEN:- }' },
        },
      });
      expect(messageFor(raw)).toContain('token is empty');
    });
  });

  it.each(RESERVED_INPUT_FIELDS)(
    'rejects a resource whose input.properties declares the reserved "%s" field',
    (reserved) => {
      const raw = validRawConfig();
      (
        raw['resources'] as { weather_basic: { input: { properties: Record<string, unknown> } } }
      ).weather_basic.input.properties[reserved] = { type: 'string' };
      expectConfigInvalid(
        () => parseConfig(raw, {}),
        `resources.weather_basic.input.properties.${reserved}`,
        `input property "${reserved}", which is reserved`,
      );
    },
  );

  it('rejects a paid resource declaring no payment methods', () => {
    const raw = validRawConfig();
    (raw['resources'] as Record<string, unknown>)['broken'] = {
      name: 'Broken',
      backend: { type: 'http', method: 'GET', url: 'http://localhost:3000/x' },
      pricing: { type: 'fixed', amount: '1.00', currency: 'USDC' },
      expose: ['http'],
    };
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.broken.payments',
      'declares no "payments"',
    );
  });

  it('rejects an mcp-exposed resource whose id is not a legal MCP tool name', () => {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, unknown>;
    resources['weather/basic bad id'] = resources['weather_basic'];
    delete resources['weather_basic'];
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather/basic bad id',
      'legal MCP tool name',
    );
  });

  it('accepts an mcp-exposed resource id using only the allowed tool-name characters', () => {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, unknown>;
    resources['weather.basic-v2_1'] = resources['weather_basic'];
    delete resources['weather_basic'];
    const config = parseConfig(raw, {});
    expect(config.resources.some((r) => r.id === 'weather.basic-v2_1')).toBe(true);
  });

  it('rejects a non-http(s) backend.url', () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { weather_basic: { backend: Record<string, unknown> } }
    ).weather_basic.backend['url'] = 'ftp://backend.local/x';
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather_basic.backend.url',
      'scheme "ftp:"',
    );
  });

  it('rejects a malformed backend.url', () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { weather_basic: { backend: Record<string, unknown> } }
    ).weather_basic.backend['url'] = 'not a url at all';
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather_basic.backend.url',
      'invalid backend.url',
    );
  });

  it('rejects a paid, {param}-templated resource whose input: is missing entirely - the caller could never supply it, so every call would be refused', () => {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, Record<string, unknown>>;
    const weather = resources['weather_basic'] as Record<string, unknown>;
    delete weather['input'];
    weather['pricing'] = { type: 'fixed', amount: '0.01', currency: 'USDC' };
    weather['payments'] = ['x402'];
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather_basic.backend.url',
      '"{city}" which is not declared',
    );
  });

  it('rejects the same resource when {city} is declared but not required - a call that omits it would be refused', () => {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, Record<string, unknown>>;
    const weather = resources['weather_basic'] as Record<string, unknown>;
    weather['input'] = {
      type: 'object',
      properties: { city: { type: 'string' } },
      additionalProperties: false,
      // Declared but not required, so a caller can omit it
    };
    weather['pricing'] = { type: 'fixed', amount: '0.01', currency: 'USDC' };
    weather['payments'] = ['x402'];
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather_basic.backend.url',
      /"\{city\}" declared .* not listed in its "required"/,
    );
  });

  it.each([
    ['a wildcard', '*', 'wildcard'],
    ['a trailing slash', 'http://localhost:5173/', 'must not end with "/"'],
  ])(
    'rejects an allowedOrigins entry with %s - it is matched literally and would never match',
    (_label, origin, message) => {
      // A silent lockout, which an operator might "fix" by disabling the check
      const raw = validRawConfig();
      (raw['server'] as Record<string, unknown>)['allowedOrigins'] = [origin];
      expectConfigInvalid(() => parseConfig(raw, {}), 'server.allowedOrigins.0', message);
    },
  );

  it('control: a well-formed origin, and an empty list, are accepted', () => {
    for (const origins of [['http://localhost:5173'], []]) {
      const raw = validRawConfig();
      (raw['server'] as Record<string, unknown>)['allowedOrigins'] = origins;
      expect(() => parseConfig(raw, {})).not.toThrow();
    }
  });

  it.each([
    ['an empty string', ''],
    ['whitespace only', '   '],
    ['hex notation', '0x50'],
    ['exponent notation', '1e3'],
  ])('rejects server.port given as %s - Number() would coerce it silently', (_label, port) => {
    // `Number('')` is 0, a valid port ("let the OS pick"), so an empty
    // `${PORT:-}` would bind a random port
    const raw = validRawConfig();
    (raw['server'] as Record<string, unknown>)['port'] = port;
    expectConfigInvalid(() => parseConfig(raw, {}), 'server.port', 'decimal digits');
  });

  it('control: decimal digits, as a string or a number, still work - including 0 meaning "let the OS pick"', () => {
    for (const port of ['8080', 8080, '0', 0]) {
      const raw = validRawConfig();
      (raw['server'] as Record<string, unknown>)['port'] = port;
      expect(parseConfig(raw, {}).server.port).toBe(Number(port));
    }
  });

  it('stamps additionalProperties:false on a node that declares only "required" - core treats it as an object, so config must too', () => {
    // Config and the validator share isObjectSchemaNode, so a `required`-only
    // node is closed rather than forwarding unknown keys to the backend
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, Record<string, unknown>>;
    const weather = resources['weather_basic'] as Record<string, unknown>;
    (weather['backend'] as Record<string, unknown>)['url'] = 'http://localhost:3000/api/weather';
    weather['input'] = { properties: { q: { type: 'string' } }, required: ['q'] };
    const config = parseConfig(raw, {});
    const resource = config.resources.find((r) => r.id === 'weather_basic');
    expect(resource).toBeDefined();
    const schema = resource?.inputSchema as Record<string, unknown>;
    expect(schema['additionalProperties']).toBe(false);

    const validate = compileJsonSchema(schema as never);
    expect(validate({ q: 'ok' }).valid).toBe(true);
    expect(validate({ q: 'ok', evil: 'extra-key' }).valid).toBe(false);
  });

  it('rejects a "required" name that "properties" never declares - closing it makes the schema unsatisfiable by any input', () => {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, Record<string, unknown>>;
    const weather = resources['weather_basic'] as Record<string, unknown>;
    (weather['backend'] as Record<string, unknown>)['url'] = 'http://localhost:3000/api/weather';
    weather['input'] = { required: ['q'] };
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather_basic.input',
      /"q" in "required".*no input can ever satisfy/,
    );
  });

  it('control: a required name may go undeclared when additionalProperties:true leaves it reachable', () => {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, Record<string, unknown>>;
    const weather = resources['weather_basic'] as Record<string, unknown>;
    (weather['backend'] as Record<string, unknown>)['url'] = 'http://localhost:3000/api/weather';
    weather['input'] = { required: ['q'], additionalProperties: true };
    const config = parseConfig(raw, {});
    const resource = config.resources.find((r) => r.id === 'weather_basic');
    expect(resource).toBeDefined();
    expect(
      (resource?.inputSchema as Record<string, unknown> | undefined)?.['additionalProperties'],
    ).toBe(true);
  });

  it('rejects a paid resource whose kebab {param} is not declared in its input', () => {
    // `{report-id}` is ordinary REST. If the grammar missed it, the check would
    // see no parameter and the backend would receive `/report/%7Breport-id%7D`
    // after every payment.
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, Record<string, unknown>>;
    const report = resources['market_report'] as Record<string, unknown>;
    (report['backend'] as Record<string, unknown>)['url'] =
      'http://localhost:3000/api/report/{report-id}';
    delete report['input'];
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.market_report.backend.url',
      '"{report-id}" which is not declared',
    );
  });

  it.each([
    ['a space', 'http://localhost:3000/api/report/{report id}'],
    ['a slash', 'http://localhost:3000/api/report/{a/b}'],
    ['nothing at all', 'http://localhost:3000/api/report/{}'],
    ['an unbalanced brace', 'http://localhost:3000/api/report/{oops'],
  ])(
    'rejects a brace token containing %s - widening the grammar cannot cover every spelling, so anything brace-shaped that is not a parameter is refused',
    (_label, url) => {
      const raw = validRawConfig();
      const resources = raw['resources'] as Record<string, Record<string, unknown>>;
      const report = resources['market_report'] as Record<string, unknown>;
      (report['backend'] as Record<string, unknown>)['url'] = url;
      expectConfigInvalid(
        () => parseConfig(raw, {}),
        'resources.market_report.backend.url',
        'not a valid path parameter',
      );
    },
  );

  it('control: a kebab {param} that IS declared and required loads and stays servable - the fix must not reject ordinary REST', () => {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, Record<string, unknown>>;
    const report = resources['market_report'] as Record<string, unknown>;
    (report['backend'] as Record<string, unknown>)['url'] =
      'http://localhost:3000/api/report/{report-id}';
    report['input'] = {
      type: 'object',
      properties: { 'report-id': { type: 'string' } },
      required: ['report-id'],
    };
    const config = parseConfig(raw, {});
    const resource = config.resources.find((r) => r.id === 'market_report');
    expect(resource?.handler.url).toBe('http://localhost:3000/api/report/{report-id}');
    expect(() =>
      validateBackendRequestShape(
        resource?.handler as never,
        { 'report-id': 'abc' },
        { requestId: 'r', resourceId: 'market_report' },
      ),
    ).not.toThrow();
  });

  it('control: a URL with no braces at all is untouched', () => {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, Record<string, unknown>>;
    const report = resources['market_report'] as Record<string, unknown>;
    (report['backend'] as Record<string, unknown>)['url'] = 'http://localhost:3000/api/report';
    expect(() => parseConfig(raw, {})).not.toThrow();
  });

  it('control: a paid, {param}-templated resource with city correctly required still loads - do not over-reject', () => {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, Record<string, unknown>>;
    const weather = resources['weather_basic'] as Record<string, unknown>;
    // fixtures.ts's weather_basic already declares `required: [city]`; only
    // make it paid
    weather['pricing'] = { type: 'fixed', amount: '0.01', currency: 'USDC' };
    weather['payments'] = ['x402'];
    const config = parseConfig(raw, {});
    expect(config.resources.some((r) => r.id === 'weather_basic')).toBe(true);
  });

  it('accepts a resource declaring both rails, in its own order', () => {
    const raw = validRawConfig();
    (raw['resources'] as { market_report: { payments: string[] } }).market_report.payments = [
      'x402',
      'mpp',
    ];
    const config = parseConfig(raw, {});
    const report = config.resources.find((r) => r.id === 'market_report');
    expect(report?.paymentMethods).toEqual(['x402', 'mpp']);
  });

  it('rejects a paid resource whose only named rail has no provider behind it', () => {
    const raw = validRawConfig();
    (raw['resources'] as { market_report: { payments: string[] } }).market_report.payments = [
      'mpp',
    ];
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.market_report.payments',
      'none of which is configured and enabled',
    );
  });

  it('accepts a resource naming a rail with no provider as long as one named rail is enabled', () => {
    const raw = validRawConfig();
    (raw['resources'] as { market_report: { payments: string[] } }).market_report.payments = [
      'mpp',
      'x402',
    ];
    const config = parseConfig(raw, {});
    expect(config.resources.find((r) => r.id === 'market_report')?.paymentMethods).toEqual([
      'mpp',
      'x402',
    ]);
  });

  it('rejects an unsupported payment method, naming it and every supported rail', () => {
    const raw = validRawConfig();
    (raw['resources'] as { market_report: { payments: string[] } }).market_report.payments = [
      'stripe',
    ];
    const error = expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.market_report.payments',
      'unsupported payment method "stripe"',
    );
    for (const name of PAYMENT_METHOD_NAMES) expect(error.message).toContain(name);
  });

  it('rejects a value below the minimum bound (maxTimeoutSeconds)', () => {
    const raw = validRawConfig();
    (raw['payments'] as { x402: Record<string, unknown> }).x402['maxTimeoutSeconds'] = 0;
    expectConfigInvalid(() => parseConfig(raw, {}), 'payments.x402.maxTimeoutSeconds', '>= 1');
  });

  it('rejects a value above the maximum bound (assetDecimals)', () => {
    const raw = validRawConfig();
    (raw['payments'] as { x402: Record<string, unknown> }).x402['assetDecimals'] = 100;
    expectConfigInvalid(() => parseConfig(raw, {}), 'payments.x402.assetDecimals', '<= 36');
  });

  it('rejects a paid resource when payments.x402.enabled is false', () => {
    const raw = validRawConfig();
    (raw['payments'] as { x402: Record<string, unknown> }).x402['enabled'] = false;
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.market_report.payments',
      '"x402", none of which is configured and enabled',
    );
  });

  it('rejects an unknown expose value and lists the supported ones', () => {
    const raw = validRawConfig();
    (raw['resources'] as { weather_basic: { expose: string[] } }).weather_basic.expose = [
      'http',
      'grpc',
    ];
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather_basic.expose',
      'unsupported protocol "grpc". Supported: http, mcp, a2a, acp, ucp.',
    );
  });

  it.each(['mcp', 'http'])(
    'rejects an expose:[%s] resource when that protocol is disabled',
    (protocol) => {
      const raw = validRawConfig();
      ((raw['protocols'] as Record<string, unknown>)[protocol] as Record<string, unknown>)[
        'enabled'
      ] = false;
      expectConfigInvalid(
        () => parseConfig(raw, {}),
        'resources.weather_basic.expose',
        `protocols.${protocol}.enabled is false`,
      );
    },
  );

  it.each([
    ['payTo', 'not-an-address', 'not a plausible address'],
    ['payTo', '0x0000000000000000000000000000000000000000', 'zero address'],
    ['asset', '0xshort', 'not a plausible address'],
    // The guardrails repeat the payTo check but not this one
    ['asset', '0x0000000000000000000000000000000000000000', 'must not be the zero address'],
  ])('rejects payments.x402.%s set to %s', (field, value, message) => {
    const raw = validRawConfig();
    (raw['payments'] as { x402: Record<string, unknown> }).x402[field] = value;
    expectConfigInvalid(() => parseConfig(raw, {}), `payments.x402.${field}`, message);
  });

  it('accepts a lowercase or uppercase address (checksum-insensitive)', () => {
    for (const payTo of [`0x${'a'.repeat(40)}`, `0x${'A'.repeat(40)}`]) {
      const raw = validRawConfig();
      (raw['payments'] as { x402: Record<string, unknown> }).x402['payTo'] = payTo;
      expect(parseConfig(raw, {}).payments.x402?.payTo).toBe(payTo);
    }
  });

  // Preserve 2.x compatibility by warning about an invalid URL
  it.each([
    ['https//shop.example', 1],
    ['shop.example', 1],
    ['ftp://shop.example', 1],
    ['https://shop.example', 0],
    ['http://localhost:8080', 0],
  ])('merchant.publicBaseUrl %s warns %i time(s)', (publicBaseUrl, warnings) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const raw = validRawConfig();
      (raw['merchant'] as Record<string, unknown>)['publicBaseUrl'] = publicBaseUrl;

      expect(parseConfig(raw, {}).merchant.publicBaseUrl).toBe(publicBaseUrl);
      const calls = warn.mock.calls.filter(([message]) =>
        String(message).includes('merchant.publicBaseUrl'),
      );
      expect(calls).toHaveLength(warnings);
    } finally {
      warn.mockRestore();
    }
  });

  describe('unsupported schema keyword warning', () => {
    let warnSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      warnSpy.mockRestore();
    });

    it('warns when a resource schema uses an unsupported keyword like pattern', () => {
      const raw = validRawConfig();
      (
        raw['resources'] as { market_report: { input: Record<string, unknown> } }
      ).market_report.input = {
        type: 'object',
        properties: { city: { type: 'string', pattern: '^[a-z]+$' } },
        additionalProperties: false,
      };
      parseConfig(raw, {});
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('pattern');
      expect(warnSpy.mock.calls[0]?.[0]).toContain('market_report');
    });

    it('warns on tuple-form items (an array of schemas), which the validator does not enforce', () => {
      const raw = validRawConfig();
      (
        raw['resources'] as { market_report: { input: Record<string, unknown> } }
      ).market_report.input = {
        type: 'object',
        properties: {
          pair: { type: 'array', items: [{ type: 'string' }, { type: 'number' }] },
        },
        additionalProperties: false,
      };
      parseConfig(raw, {});
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('tuple');
      expect(warnSpy.mock.calls[0]?.[0]).toContain('market_report');
    });

    it('does not warn for a schema using only the supported subset', () => {
      parseConfig(validRawConfig(), {});
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each(['minProperties', 'prefixItems', 'nullable', '$schema'])(
      'warns about %s, which the validator does not read',
      (keyword) => {
        const raw = validRawConfig();
        (
          raw['resources'] as { market_report: { input: Record<string, unknown> } }
        ).market_report.input = {
          type: 'object',
          properties: {},
          additionalProperties: false,
          [keyword]: 1,
        };
        parseConfig(raw, {});
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0]?.[0]).toContain(
          `resource "market_report" input uses JSON Schema keyword "${keyword}"`,
        );
      },
    );

    it('does not warn about annotations, the singular example of an imported schema included', () => {
      const raw = validRawConfig();
      (
        raw['resources'] as { market_report: { input: Record<string, unknown> } }
      ).market_report.input = {
        type: 'object',
        title: 'Query',
        description: 'A query',
        properties: {
          city: { type: 'string', example: 'Oslo', examples: ['Oslo'], default: 'Oslo' },
          old: { type: 'string', deprecated: true, readOnly: false, writeOnly: false },
        },
        $comment: 'internal',
        additionalProperties: false,
      };
      parseConfig(raw, {});
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  it('rejects a schema declaring properties/required whose type excludes "object" - the validator would never enforce either', () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { market_report: { input: Record<string, unknown> } }
    ).market_report.input = {
      type: 'string', // copy-paste-stale: properties/required imply object
      properties: { city: { type: 'string' } },
      required: ['city'],
    };
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.market_report.input',
      'does not include "object"',
    );
  });

  it('control: properties/required with NO type at all still loads - the validator treats that as an object schema', () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { market_report: { input: Record<string, unknown> } }
    ).market_report.input = {
      properties: { note: { type: 'string' } },
    };
    const config = parseConfig(raw, {});
    expect(config.resources.some((r) => r.id === 'market_report')).toBe(true);
  });

  it('defaults a missing additionalProperties to false on an object input schema', () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { market_report: { input: Record<string, unknown> } }
    ).market_report.input = {
      type: 'object',
      properties: { city: { type: 'string' } },
    };
    const config = parseConfig(raw, {});
    const resource = config.resources.find((r) => r.id === 'market_report');
    expect(resource?.inputSchema?.['additionalProperties']).toBe(false);
  });

  it('respects an explicit additionalProperties: true rather than overriding it', () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { market_report: { input: Record<string, unknown> } }
    ).market_report.input = {
      type: 'object',
      properties: { city: { type: 'string' } },
      additionalProperties: true,
    };
    const config = parseConfig(raw, {});
    const resource = config.resources.find((r) => r.id === 'market_report');
    expect(resource?.inputSchema?.['additionalProperties']).toBe(true);
  });

  it('closes an object schema declared with a `type` array, e.g. ["object","null"]', () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { market_report: { input: Record<string, unknown> } }
    ).market_report.input = {
      type: ['object', 'null'],
      properties: { city: { type: 'string' } },
    };
    const config = parseConfig(raw, {});
    const resource = config.resources.find((r) => r.id === 'market_report');
    expect(resource?.inputSchema?.['additionalProperties']).toBe(false);
  });

  it('closes a NESTED object schema too, not just the root', () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { market_report: { input: Record<string, unknown> } }
    ).market_report.input = {
      type: 'object',
      properties: {
        filter: {
          type: 'object',
          properties: { anything: { type: 'string' } },
          // No additionalProperties: config must close this level as well as
          // the root
        },
      },
      additionalProperties: false,
    };
    const config = parseConfig(raw, {});
    const resource = config.resources.find((r) => r.id === 'market_report');
    const properties = resource?.inputSchema?.['properties'] as
      | Record<string, Record<string, unknown>>
      | undefined;
    expect(properties?.['filter']?.['additionalProperties']).toBe(false);
  });

  it('closes an object schema nested under `items` too', () => {
    const raw = validRawConfig();
    (
      raw['resources'] as { market_report: { input: Record<string, unknown> } }
    ).market_report.input = {
      type: 'object',
      properties: {
        rows: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' } } },
        },
      },
      additionalProperties: false,
    };
    const config = parseConfig(raw, {});
    const resource = config.resources.find((r) => r.id === 'market_report');
    const rows = (
      resource?.inputSchema?.['properties'] as Record<string, Record<string, unknown>>
    )?.['rows'];
    const items = rows?.['items'] as Record<string, unknown> | undefined;
    expect(items?.['additionalProperties']).toBe(false);
  });

  it('a resource that declares no input: at all still gets a closed (empty-object) schema, not an always-valid one', () => {
    const raw = validRawConfig();
    delete (raw['resources'] as { market_report: { input?: unknown } }).market_report.input;
    const config = parseConfig(raw, {});
    const resource = config.resources.find((r) => r.id === 'market_report');
    expect(resource?.inputSchema).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
  });

  it('defaults server.allowedOrigins to [] and leaves adminToken unset', () => {
    const config = parseConfig(validRawConfig(), {});
    expect(config.server.allowedOrigins).toEqual([]);
    expect(config.server.adminToken).toBeUndefined();
  });

  it('accepts server.adminToken and server.allowedOrigins', () => {
    const raw = validRawConfig();
    (raw['server'] as Record<string, unknown>)['adminToken'] = 'shh-secret';
    (raw['server'] as Record<string, unknown>)['allowedOrigins'] = ['http://localhost:5173'];
    const config = parseConfig(raw, {});
    expect(config.server.adminToken).toBe('shh-secret');
    expect(config.server.allowedOrigins).toEqual(['http://localhost:5173']);
  });

  it('coerces boolean fields supplied as strings', () => {
    const raw = validRawConfig();
    (raw['protocols'] as { http: Record<string, unknown> }).http['enabled'] = 'true';
    const config = parseConfig(raw, {});
    expect(config.protocols.http.enabled).toBe(true);
  });

  it('turns llms.txt on only when asked, and leaves the key out otherwise', () => {
    const withLlmsTxt = (llmsTxt?: unknown) => {
      const raw = validRawConfig();
      if (llmsTxt !== undefined) {
        (raw['protocols'] as { http: Record<string, unknown> }).http['llmsTxt'] = llmsTxt;
      }
      return raw;
    };
    const http = (llmsTxt?: unknown) => parseConfig(withLlmsTxt(llmsTxt), {}).protocols.http;

    expect(http()).toEqual({ enabled: true });
    expect(http(false)).toEqual({ enabled: true });
    expect(http('false')).toEqual({ enabled: true });
    expect(http(true)).toEqual({ enabled: true, llmsTxt: true });
    expect(http('true')).toEqual({ enabled: true, llmsTxt: true });
    expectConfigInvalid(
      () => parseConfig(withLlmsTxt('yes'), {}),
      'protocols.http.llmsTxt',
      'must be a boolean',
    );
  });

  it('rejects a non-integer port', () => {
    const raw = validRawConfig();
    (raw['server'] as Record<string, unknown>)['port'] = 8080.5;
    expectConfigInvalid(() => parseConfig(raw, {}), 'server.port', 'must be an integer');
  });

  it('rejects a port out of range', () => {
    const raw = validRawConfig();
    (raw['server'] as Record<string, unknown>)['port'] = 70000;
    expectConfigInvalid(() => parseConfig(raw, {}), 'server.port', '<= 65535');
  });

  it('rejects a garbage boolean string', () => {
    const raw = validRawConfig();
    (raw['protocols'] as { http: Record<string, unknown> }).http['enabled'] = 'maybe';
    expectConfigInvalid(() => parseConfig(raw, {}), 'protocols.http.enabled', 'must be a boolean');
  });

  it.each([
    ['a string', 'not-an-object'],
    ['null', null],
    ['an array', [1, 2, 3]],
  ])('rejects %s as the config root', (_label, root) => {
    expectConfigInvalid(() => parseConfig(root, {}), '$', 'root must be a mapping');
  });

  it('resolves ${VAR} placeholders from the provided env', () => {
    const raw = validRawConfig();
    (raw['merchant'] as Record<string, unknown>)['publicBaseUrl'] = '${GATEWAY_PUBLIC_BASE_URL}';
    const config = parseConfig(raw, { GATEWAY_PUBLIC_BASE_URL: 'http://example.test' });
    expect(config.merchant.publicBaseUrl).toBe('http://example.test');
  });

  it('throws CONFIG_INVALID naming the variable when ${VAR} is unresolved', () => {
    const raw = validRawConfig();
    (raw['merchant'] as Record<string, unknown>)['publicBaseUrl'] = '${GATEWAY_PUBLIC_BASE_URL}';
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      '$.merchant.publicBaseUrl',
      'Unresolved environment variable "${GATEWAY_PUBLIC_BASE_URL}"',
    );
  });

  it('never prints a resolved secret in the error for an unrelated failure', () => {
    const secret = 'super-secret-facilitator-key-0xDEADBEEF';
    const raw = validRawConfig();
    const x402 = (raw['payments'] as { x402: Record<string, unknown> }).x402;
    x402['facilitator'] = { mode: 'local', signerPrivateKey: '${SIGNER_KEY}' };
    const env = { SIGNER_KEY: secret };
    // Control: the secret resolves into the loaded config
    const facilitator = parseConfig(raw, env).payments.x402?.facilitator;
    expect(facilitator?.mode === 'local' && facilitator.signerPrivateKey).toBe(secret);

    x402['payTo'] = 'not-an-address';
    const error = expectConfigInvalid(() => parseConfig(raw, env), 'payments.x402.payTo');
    expect(JSON.stringify(error.toInfo())).not.toContain(secret);
  });
});

describe('protocols.mcp.mountPath', () => {
  function withMountPath(mountPath: unknown): Record<string, unknown> {
    const raw = validRawConfig();
    (raw['protocols'] as { mcp: Record<string, unknown> }).mcp['mountPath'] = mountPath;
    return raw;
  }

  // Fastify would fail these at server.ready(), taking the whole gateway down
  // with an opaque FST_ERR_*. They must be CONFIG_INVALID at load.
  it.each([
    ['no leading slash', 'mcp', 'must start with "/"'],
    ['a Fastify parameter', '/mcp/:id', 'must not contain'],
    ['a Fastify wildcard', '/mcp/*', 'must not contain'],
    ['a query marker', '/mcp?x=1', 'must not contain'],
    ['whitespace', '/mcp path', 'must not contain'],
    ['a trailing newline', '/mcp\n', 'must not contain'],
    ['a route the gateway serves', '/health', 'must not collide'],
    ['another route the gateway serves', '/api/receipts', 'must not collide'],
    ['the payment attempts operator route', '/api/payment-attempts', 'must not collide'],
    ['the transactions operator route', '/api/transactions', 'must not collide'],
    ['the llms.txt route', '/llms.txt', 'must not collide'],
    ['a prefix of a gateway route', '/api', 'must not collide'],
    ['the root path, which is a prefix of everything', '/', 'must not collide'],
  ])('rejects %s', (_label, mountPath, message) => {
    expectConfigInvalid(
      () => parseConfig(withMountPath(mountPath), {}),
      'protocols.mcp.mountPath',
      message,
    );
  });

  it('names the offending field in the error message', () => {
    expect(() => parseConfig(withMountPath('/health'), {})).toThrowError(
      'Configuration invalid at "protocols.mcp.mountPath"',
    );
  });

  it('control: an ordinary mount path still validates', () => {
    const config = parseConfig(withMountPath('/mcp'), {});
    expect(config.protocols.mcp.mountPath).toBe('/mcp');
  });

  it('control: a nested mount path outside the reserved prefixes still validates', () => {
    const config = parseConfig(withMountPath('/agents/mcp'), {});
    expect(config.protocols.mcp.mountPath).toBe('/agents/mcp');
  });
});

describe('protocols.a2a', () => {
  // Give enabled adapters a resource so tests reach their intended config rule
  function withA2a(a2a: unknown): Record<string, unknown> {
    const raw = validRawConfig();
    if (a2a === undefined) delete (raw['protocols'] as Record<string, unknown>)['a2a'];
    else (raw['protocols'] as Record<string, unknown>)['a2a'] = a2a;
    if ((a2a as { enabled?: unknown } | undefined)?.enabled === true) {
      (raw['resources'] as { weather_basic: { expose: string[] } }).weather_basic.expose.push(
        'a2a',
      );
    }
    return raw;
  }

  it('is disabled on the default mount when the block is absent', () => {
    const config = parseConfig(withA2a(undefined), {});
    expect(config.protocols.a2a).toEqual({ enabled: false, mountPath: '/a2a' });
  });

  it('applies the default mount when the block names no mountPath', () => {
    const config = parseConfig(withA2a({ enabled: true }), {});
    expect(config.protocols.a2a).toEqual({ enabled: true, mountPath: '/a2a' });
  });

  it('accepts a custom mount', () => {
    const config = parseConfig(withA2a({ enabled: true, mountPath: '/agents/a2a' }), {});
    expect(config.protocols.a2a.mountPath).toBe('/agents/a2a');
  });

  it.each([
    ['no leading slash', 'a2a', 'must start with "/"'],
    ['a Fastify parameter', '/a2a/:id', 'must not contain'],
    ['whitespace', '/a2a path', 'must not contain'],
    ['a route the gateway serves', '/health', 'must not collide'],
  ])('rejects a malformed mount: %s', (_label, mountPath, message) => {
    expectConfigInvalid(
      () => parseConfig(withA2a({ enabled: true, mountPath }), {}),
      'protocols.a2a.mountPath',
      message,
    );
  });

  // The card path is fixed by the A2A spec and served by the adapter itself
  it.each([
    ['the agent card path itself', '/.well-known/agent-card.json'],
    ['a prefix of it', '/.well-known'],
  ])('rejects %s as a configurable mount', (_label, mountPath) => {
    expectConfigInvalid(
      () => parseConfig(withA2a({ enabled: true, mountPath }), {}),
      'protocols.a2a.mountPath',
      'must not collide',
    );
    const raw = validRawConfig();
    (raw['protocols'] as { mcp: Record<string, unknown> }).mcp['mountPath'] = mountPath;
    expectConfigInvalid(() => parseConfig(raw, {}), 'protocols.mcp.mountPath', 'must not collide');
  });

  it('rejects an unknown key inside the block', () => {
    expectConfigInvalid(
      () => parseConfig(withA2a({ enabled: true, streaming: true }), {}),
      'protocols.a2a',
      /streaming/,
    );
  });

  it('accepts expose: [a2a] when enabled', () => {
    const raw = withA2a({ enabled: true });
    (raw['resources'] as { weather_basic: { expose: string[] } }).weather_basic.expose = [
      'http',
      'a2a',
    ];
    const config = parseConfig(raw, {});
    expect(config.resources.find((r) => r.id === 'weather_basic')?.exposedVia).toEqual([
      'http',
      'a2a',
    ]);
  });

  it('rejects enabled A2A when no resource would appear as a card skill', () => {
    const raw = withA2a({ enabled: true });
    (raw['resources'] as { weather_basic: { expose: string[] } }).weather_basic.expose = ['http'];
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'protocols.a2a.enabled',
      'no resource lists "a2a"',
    );
  });

  it('rejects expose: [a2a] when protocols.a2a.enabled is false', () => {
    const raw = withA2a({ enabled: false });
    (raw['resources'] as { weather_basic: { expose: string[] } }).weather_basic.expose = ['a2a'];
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather_basic.expose',
      'protocols.a2a.enabled is false',
    );
  });

  // Each mount registers a `${mountPath}/*` wildcard, so an overlap means one
  // adapter answers for the other. The mcp mount moves under `/agents` so that
  // a prefix of it is not also a prefix of a reserved gateway route.
  it.each([
    ['an identical mount', '/agents/mcp'],
    ['a mount nested under the mcp one', '/agents/mcp/a2a'],
    ['a mount the mcp one nests under', '/agents'],
  ])('rejects %s while mcp is enabled', (_label, mountPath) => {
    const raw = withA2a({ enabled: true, mountPath });
    (raw['protocols'] as { mcp: Record<string, unknown> }).mcp['mountPath'] = '/agents/mcp';
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'protocols.mcp.mountPath',
      'collides with protocols.a2a.mountPath',
    );
  });

  it('allows a colliding mount while a2a is disabled, since nothing is mounted', () => {
    const config = parseConfig(withA2a({ enabled: false, mountPath: '/mcp' }), {});
    expect(config.protocols.a2a.enabled).toBe(false);
  });

  describe('tasks', () => {
    it('keeps the task limits it sets, including env-substituted strings', () => {
      const config = parseConfig(
        withA2a({
          enabled: true,
          tasks: { retentionHours: '${A2A_RETENTION}', maxRetained: 5000 },
        }),
        { A2A_RETENTION: '48' },
      );
      expect(config.protocols.a2a).toEqual({
        enabled: true,
        mountPath: '/a2a',
        tasks: { retentionHours: 48, maxRetained: 5000 },
      });
    });

    it('leaves an unset limit absent for the adapter default', () => {
      const config = parseConfig(withA2a({ enabled: true, tasks: { maxRetained: 1 } }), {});
      expect(config.protocols.a2a.tasks).toEqual({ maxRetained: 1 });
    });

    it.each([
      ['retentionHours', 1],
      ['retentionHours', 8760],
      ['maxRetained', 1],
      ['maxRetained', 1_000_000],
    ])('accepts %s at its bound %s', (key, value) => {
      const config = parseConfig(withA2a({ enabled: true, tasks: { [key]: value } }), {});
      expect(config.protocols.a2a.tasks).toEqual({ [key]: value });
    });

    it.each([
      ['retentionHours', 0, '>= 1'],
      ['retentionHours', 8761, '<= 8760'],
      ['retentionHours', '8761', '<= 8760'],
      ['retentionHours', 1.5, 'must be an integer'],
      ['retentionHours', 'soon', 'decimal digits'],
      ['maxRetained', 0, '>= 1'],
      ['maxRetained', 1_000_001, '<= 1000000'],
      ['maxRetained', -1, '>= 1'],
    ])('refuses %s %s', (key, value, message) => {
      expectConfigInvalid(
        () => parseConfig(withA2a({ enabled: true, tasks: { [key]: value } }), {}),
        `protocols.a2a.tasks.${key}`,
        message,
      );
    });

    it('rejects an unknown key inside the tasks block', () => {
      expectConfigInvalid(
        () => parseConfig(withA2a({ enabled: true, tasks: { history: true } }), {}),
        'protocols.a2a.tasks',
        /history/,
      );
    });
  });
});

describe('protocols.acp', () => {
  const OPERATIONS = {
    createCheckoutSession: 'acp_checkout_create',
    updateCheckoutSession: 'acp_checkout_update',
    getCheckoutSession: 'acp_checkout_get',
    completeCheckoutSession: 'acp_checkout_complete',
    cancelCheckoutSession: 'acp_checkout_cancel',
  } as const;

  // A resource shaped like the canonical envelope the adapter sends. `optional`
  // keys are declared but not required, as a cancel's `body` must be.
  const ENVELOPE_SCHEMAS = {
    path: {
      type: 'object',
      properties: { checkout_session_id: { type: 'string' } },
      required: ['checkout_session_id'],
    },
    body: { type: 'object', additionalProperties: true },
  } as const;

  function checkoutResource(
    keys: readonly ('path' | 'body')[],
    optional: readonly 'body'[] = [],
  ): Record<string, unknown> {
    const declared = [...keys, ...optional];
    return {
      name: 'ACP checkout operation',
      input: {
        type: 'object',
        properties: Object.fromEntries(declared.map((key) => [key, ENVELOPE_SCHEMAS[key]])),
        required: [...keys],
        additionalProperties: false,
      },
      backend: {
        type: 'http',
        method: 'POST',
        url: 'http://localhost:3000/checkout',
        inputBindings: Object.fromEntries(declared.map((key) => [key, key])),
      },
      pricing: { type: 'free' },
      expose: ['acp'],
    };
  }

  // `validRawConfig` plus the five mapped ACP resources and an enabled block
  function withAcp(
    acp: Record<string, unknown> | undefined,
    resourceOverrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const raw = validRawConfig();
    const protocols = raw['protocols'] as Record<string, unknown>;
    if (acp === undefined) delete protocols['acp'];
    else protocols['acp'] = acp;

    Object.assign(raw['resources'] as Record<string, unknown>, {
      acp_checkout_create: checkoutResource(['body']),
      acp_checkout_update: checkoutResource(['path', 'body']),
      acp_checkout_get: checkoutResource(['path']),
      acp_checkout_complete: checkoutResource(['path', 'body']),
      acp_checkout_cancel: checkoutResource(['path'], ['body']),
      ...resourceOverrides,
    });
    return raw;
  }

  function enabledAcp(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      enabled: true,
      auth: { type: 'bearer', token: 'secret-token' },
      idempotency: { path: './acp-idempotency.sqlite' },
      checkout: { operations: { ...OPERATIONS } },
      ...overrides,
    };
  }

  it('is disabled on the default mount when the block is absent', () => {
    const raw = validRawConfig();
    delete (raw['protocols'] as Record<string, unknown>)['acp'];
    expect(parseConfig(raw, {}).protocols.acp).toEqual({ enabled: false, mountPath: '/acp' });
  });

  it('normalizes an enabled block, defaulting the mount and the retention window', () => {
    const config = parseConfig(withAcp(enabledAcp()), {});
    expect(config.protocols.acp).toEqual({
      enabled: true,
      mountPath: '/acp',
      auth: { type: 'bearer', token: 'secret-token' },
      idempotency: {
        path: './acp-idempotency.sqlite',
        retentionHours: 24,
        merchantIdempotent: false,
      },
      checkout: { operations: OPERATIONS },
    });
  });

  it('accepts a custom mount', () => {
    const config = parseConfig(withAcp(enabledAcp({ mountPath: '/agents/acp' })), {});
    expect(config.protocols.acp.mountPath).toBe('/agents/acp');
  });

  it.each([
    ['an identical mount', '/mcp', 'protocols.mcp.mountPath', 'collides with protocols.acp'],
    ['a mount nested under the mcp one', '/mcp/acp', 'protocols.mcp.mountPath', 'collides with'],
    [
      'the acp well-known path',
      '/.well-known/acp.json',
      'protocols.acp.mountPath',
      'must not collide',
    ],
    [
      'a prefix of the acp well-known path',
      '/.well-known',
      'protocols.acp.mountPath',
      'must not collide',
    ],
  ])('rejects %s', (_label, mountPath, path, message) => {
    expectConfigInvalid(() => parseConfig(withAcp(enabledAcp({ mountPath })), {}), path, message);
  });

  it('allows a colliding mount while acp is disabled, since nothing is mounted', () => {
    const raw = validRawConfig();
    (raw['protocols'] as Record<string, unknown>)['acp'] = { enabled: false, mountPath: '/mcp' };
    expect(parseConfig(raw, {}).protocols.acp).toEqual({ enabled: false, mountPath: '/mcp' });
  });

  it.each([
    ['no auth block', { auth: undefined }, 'protocols.acp.auth'],
    ['a scheme other than bearer', { auth: { type: 'none' } }, 'protocols.acp.auth.type'],
    ['an empty token', { auth: { type: 'bearer', token: '' } }, 'protocols.acp.auth.token'],
    ['an empty idempotency path', { idempotency: { path: '' } }, 'protocols.acp.idempotency.path'],
  ])('rejects an enabled block with %s', (_label, overrides, path) => {
    const acp = enabledAcp();
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete acp[key];
      else acp[key] = value;
    }
    expectConfigInvalid(() => parseConfig(withAcp(acp), {}), path);
  });

  // The receipt store holds claims from 2.6.0, so the block only tunes them
  it('accepts an enabled block with no idempotency block, with the defaults', () => {
    const config = parseConfig(withAcp(enabledAcp({ idempotency: undefined })), {});
    if (!config.protocols.acp.enabled) return expect.unreachable();
    expect(config.protocols.acp.idempotency).toEqual({
      retentionHours: 24,
      merchantIdempotent: false,
    });
  });

  it('warns that an idempotency path is deprecated, and keeps it for the import', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const config = parseConfig(withAcp(enabledAcp()), {});
      if (!config.protocols.acp.enabled) return expect.unreachable();
      expect(config.protocols.acp.idempotency.path).toBe('./acp-idempotency.sqlite');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('protocols.acp.idempotency.path is deprecated'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects an idempotency path shared with the receipt store', () => {
    const raw = withAcp(enabledAcp());
    const receipts = (raw['storage'] as { receipts: { path: string } }).receipts.path;
    const acp = (raw['protocols'] as { acp: { idempotency: { path: string } } }).acp;
    acp.idempotency.path = receipts;
    expectConfigInvalid(() => parseConfig(raw, {}), 'protocols.acp.idempotency.path');
  });

  // 24 hours is ACP's retry window (see ACP_RETENTION_HOURS)
  it('rejects a retention window below 24 hours', () => {
    const acp = enabledAcp({ idempotency: { path: './acp.sqlite', retentionHours: 23 } });
    expectConfigInvalid(
      () => parseConfig(withAcp(acp), {}),
      'protocols.acp.idempotency.retentionHours',
      '>= 24',
    );
  });

  it('accepts a longer retention window, including as an env-substituted string', () => {
    const acp = enabledAcp({
      idempotency: { path: './acp.sqlite', retentionHours: '${ACP_RETENTION}' },
    });
    const config = parseConfig(withAcp(acp), { ACP_RETENTION: '72' });
    expect(config.protocols.acp.enabled && config.protocols.acp.idempotency.retentionHours).toBe(
      72,
    );
  });

  it('rejects an unknown key inside the block', () => {
    expectConfigInvalid(
      () => parseConfig(withAcp(enabledAcp({ webhooks: true })), {}),
      'protocols.acp',
      /webhooks/,
    );
  });

  it('rejects a partially mapped checkout lifecycle', () => {
    const operations: Record<string, string> = { ...OPERATIONS };
    delete operations['cancelCheckoutSession'];
    const acp = enabledAcp({ checkout: { operations } });
    expectConfigInvalid(
      () => parseConfig(withAcp(acp), {}),
      'protocols.acp.checkout.operations.cancelCheckoutSession',
      'all five checkout operations must be mapped',
    );
  });

  it('rejects an unknown operation id', () => {
    const acp = enabledAcp({
      checkout: { operations: { ...OPERATIONS, refundCheckoutSession: 'acp_checkout_create' } },
    });
    expectConfigInvalid(
      () => parseConfig(withAcp(acp), {}),
      'protocols.acp.checkout.operations.refundCheckoutSession',
      'unknown ACP checkout operation',
    );
  });

  it('rejects one resource mapped to two operations', () => {
    const acp = enabledAcp({
      checkout: { operations: { ...OPERATIONS, getCheckoutSession: 'acp_checkout_create' } },
    });
    expectConfigInvalid(
      () => parseConfig(withAcp(acp), {}),
      'protocols.acp.checkout.operations.getCheckoutSession',
      'already mapped to "createCheckoutSession"',
    );
  });

  it('rejects a mapping naming a resource that does not exist', () => {
    const acp = enabledAcp({
      checkout: { operations: { ...OPERATIONS, getCheckoutSession: 'nope' } },
    });
    expectConfigInvalid(
      () => parseConfig(withAcp(acp), {}),
      'protocols.acp.checkout.operations.getCheckoutSession',
      'not defined under "resources"',
    );
  });

  it('rejects a mapped resource that does not expose acp', () => {
    const resource = checkoutResource(['path']);
    resource['expose'] = ['http'];
    expectConfigInvalid(
      () => parseConfig(withAcp(enabledAcp(), { acp_checkout_get: resource }), {}),
      'protocols.acp.checkout.operations.getCheckoutSession',
      'does not list "acp" in its expose',
    );
  });

  // ACP checkout carries its own purchase payment, so the invocation is free
  it.each([
    ['priced', { type: 'fixed', amount: '0.01', currency: 'USDC' }],
    ['free but naming a rail', { type: 'free' }],
  ])('rejects a mapped resource that is %s', (_label, pricing) => {
    const resource = checkoutResource(['path']);
    resource['pricing'] = pricing;
    resource['payments'] = ['x402'];
    expectConfigInvalid(
      () => parseConfig(withAcp(enabledAcp(), { acp_checkout_get: resource }), {}),
      'protocols.acp.checkout.operations.getCheckoutSession',
      'must use pricing.type "free" with no "payments"',
    );
  });

  it('rejects a mapped resource whose input schema forbids a key ACP always sends', () => {
    // No bindings: a binding to the undeclared `path` would be refused first
    const resource = checkoutResource([]);
    delete (resource['backend'] as Record<string, unknown>)['inputBindings'];
    expectConfigInvalid(
      () => parseConfig(withAcp(enabledAcp(), { acp_checkout_get: resource }), {}),
      'protocols.acp.checkout.operations.getCheckoutSession',
      'additionalProperties: false without declaring "path"',
    );
  });

  it('rejects a mapped resource requiring input the operation does not always send', () => {
    // A bare cancel sends no body: the pinned ACP schema does not require one
    const resource = checkoutResource(['path', 'body']);
    expectConfigInvalid(
      () => parseConfig(withAcp(enabledAcp(), { acp_checkout_cancel: resource }), {}),
      'protocols.acp.checkout.operations.cancelCheckoutSession',
      'requires "body"',
    );
  });

  it('rejects a closed cancel schema that does not declare the optional body', () => {
    // It would pass a bare cancel and refuse every cancel carrying `intent_trace`
    const resource = checkoutResource(['path']);
    expectConfigInvalid(
      () => parseConfig(withAcp(enabledAcp(), { acp_checkout_cancel: resource }), {}),
      'protocols.acp.checkout.operations.cancelCheckoutSession',
      'without declaring "body"',
    );
  });

  it('accepts a cancel schema that leaves the body open or declares it optional', () => {
    const open = checkoutResource(['path']);
    (open['input'] as { additionalProperties: boolean }).additionalProperties = true;
    expect(() =>
      parseConfig(withAcp(enabledAcp(), { acp_checkout_cancel: open }), {}),
    ).not.toThrow();
    expect(() =>
      parseConfig(
        withAcp(enabledAcp(), { acp_checkout_cancel: checkoutResource(['path'], ['body']) }),
        {},
      ),
    ).not.toThrow();
  });

  // Load closes an object node that omits additionalProperties, so this body
  // would accept no key and refuse every ACP document with INPUT_INVALID
  it('rejects a bare body: { type: object }, which load closes', () => {
    const resource = checkoutResource(['body']);
    (resource['input'] as { properties: Record<string, unknown> }).properties['body'] = {
      type: 'object',
    };
    expectConfigInvalid(
      () => parseConfig(withAcp(enabledAcp(), { acp_checkout_create: resource }), {}),
      'protocols.acp.checkout.operations.createCheckoutSession',
      'its "body" schema accepts no keys',
    );
  });

  it('accepts a closed body that declares the document fields', () => {
    const resource = checkoutResource(['body']);
    (resource['input'] as { properties: Record<string, unknown> }).properties['body'] = {
      type: 'object',
      properties: {
        line_items: { type: 'array' },
        currency: { type: 'string' },
        capabilities: { type: 'object', additionalProperties: true },
      },
      additionalProperties: false,
    };
    expect(() =>
      parseConfig(withAcp(enabledAcp(), { acp_checkout_create: resource }), {}),
    ).not.toThrow();
  });

  it('rejects a closed path schema that does not declare checkout_session_id', () => {
    // The backend URL is not templated, so the path-binding rule does not fire
    const resource = checkoutResource(['path']);
    (resource['input'] as { properties: Record<string, unknown> }).properties['path'] = {
      type: 'object',
    };
    expectConfigInvalid(
      () => parseConfig(withAcp(enabledAcp(), { acp_checkout_get: resource }), {}),
      'protocols.acp.checkout.operations.getCheckoutSession',
      'its "path" schema sets additionalProperties: false without declaring "checkout_session_id"',
    );
  });

  it('rejects an input schema with no properties at all, which load closes', () => {
    const resource = checkoutResource(['body']);
    resource['input'] = { type: 'object' };
    delete (resource['backend'] as Record<string, unknown>)['inputBindings'];
    expectConfigInvalid(
      () => parseConfig(withAcp(enabledAcp(), { acp_checkout_create: resource }), {}),
      'protocols.acp.checkout.operations.createCheckoutSession',
      'without declaring "body"',
    );
  });

  it('rejects expose: [acp] when protocols.acp.enabled is false', () => {
    const raw = validRawConfig();
    (raw['resources'] as { weather_basic: { expose: string[] } }).weather_basic.expose = ['acp'];
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather_basic.expose',
      'protocols.acp.enabled is false',
    );
  });

  it('keeps optional discovery metadata only when configured', () => {
    const plain = parseConfig(withAcp(enabledAcp()), {});
    expect(plain.protocols.acp.enabled && plain.protocols.acp.discovery).toBeUndefined();

    const described = parseConfig(
      withAcp(
        enabledAcp({
          discovery: { supportedCurrencies: ['usd'], documentationUrl: 'https://example.com/acp' },
        }),
      ),
      {},
    );
    expect(described.protocols.acp.enabled && described.protocols.acp.discovery).toEqual({
      documentationUrl: 'https://example.com/acp',
      supportedCurrencies: ['usd'],
    });
  });
});

describe('parseConfig backend.inputBindings', () => {
  // A config whose one resource is an OpenAPI-shaped path + query + body POST
  function bindingConfig(
    overrides: {
      readonly bindings?: unknown;
      readonly method?: string;
      readonly url?: string;
      readonly input?: unknown;
    } = {},
  ): Record<string, unknown> {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, unknown>;
    raw['resources'] = {
      create_order: {
        name: 'Create Order',
        input: overrides.input ?? {
          type: 'object',
          properties: {
            path: {
              type: 'object',
              properties: { userId: { type: 'string' } },
              required: ['userId'],
            },
            query: { type: 'object', properties: { notify: { type: 'boolean' } } },
            body: { type: 'object', properties: { productId: { type: 'string' } } },
          },
          required: ['path'],
          additionalProperties: false,
        },
        backend: {
          type: 'http',
          method: overrides.method ?? 'POST',
          url: overrides.url ?? 'http://localhost:3000/users/{userId}/orders',
          ...(overrides.bindings !== undefined ? { inputBindings: overrides.bindings } : {}),
        },
        pricing: { type: 'free' },
        expose: ['http'],
      },
      market_report: resources['market_report'],
    };
    return raw;
  }

  const bindings = { path: 'path', query: 'query', body: 'body' };

  it('parses the block and normalizes it onto the canonical handler', () => {
    const config = parseConfig(bindingConfig({ bindings }), {});
    const resource = config.resources.find((r) => r.id === 'create_order');
    expect(resource?.handler.inputBindings).toEqual(bindings);
  });

  it('leaves the handler unbound when the block is absent (existing configs)', () => {
    const config = parseConfig(validRawConfig(), {});
    for (const resource of config.resources) {
      expect(resource.handler.inputBindings).toBeUndefined();
    }
  });

  it('omits absent binding keys rather than setting them undefined', () => {
    const config = parseConfig(bindingConfig({ bindings: { path: 'path' } }), {});
    const resource = config.resources.find((r) => r.id === 'create_order');
    expect(Object.keys(resource?.handler.inputBindings ?? {})).toEqual(['path']);
  });

  const BINDINGS_PATH = 'resources.create_order.backend.inputBindings';

  it('rejects an unknown binding location (typo)', () => {
    expectConfigInvalid(
      () => parseConfig(bindingConfig({ bindings: { ...bindings, bodyy: 'body' } }), {}),
      BINDINGS_PATH,
      /bodyy/,
    );
  });

  it('rejects an empty binding block', () => {
    expectConfigInvalid(
      () => parseConfig(bindingConfig({ bindings: {} }), {}),
      BINDINGS_PATH,
      'empty backend.inputBindings',
    );
  });

  it('rejects a binding to a property the input schema never declares', () => {
    expectConfigInvalid(
      () => parseConfig(bindingConfig({ bindings: { ...bindings, query: 'filters' } }), {}),
      BINDINGS_PATH,
      'input property "filters", which the input schema does not declare',
    );
  });

  it('rejects a path or query binding pointing at a non-object schema', () => {
    expectConfigInvalid(
      () =>
        parseConfig(
          bindingConfig({
            bindings,
            input: {
              type: 'object',
              properties: {
                path: {
                  type: 'object',
                  properties: { userId: { type: 'string' } },
                  required: ['userId'],
                },
                query: { type: 'string' },
                body: { type: 'object' },
              },
              required: ['path'],
            },
          }),
          {},
        ),
      BINDINGS_PATH,
      'input property "query", which is not an object schema',
    );
  });

  it('rejects two locations bound to the same input property', () => {
    expectConfigInvalid(
      () => parseConfig(bindingConfig({ bindings: { path: 'path', query: 'path' } }), {}),
      BINDINGS_PATH,
      'binds both "path" and "query"',
    );
  });

  it.each(RESERVED_INPUT_FIELDS)('rejects a binding to the reserved "%s" input field', (field) => {
    expectConfigInvalid(
      () => parseConfig(bindingConfig({ bindings: { ...bindings, body: field } }), {}),
      BINDINGS_PATH,
      `"${field}", which is reserved`,
    );
  });

  it('rejects a body binding on a method that sends no body', () => {
    expectConfigInvalid(
      () =>
        parseConfig(
          bindingConfig({
            bindings,
            method: 'GET',
            url: 'http://localhost:3000/users/{userId}',
          }),
          {},
        ),
      BINDINGS_PATH,
      'binds a request body on a GET',
    );
  });

  it('rejects explicit bindings that omit "path" while backend.url is templated', () => {
    expectConfigInvalid(
      () => parseConfig(bindingConfig({ bindings: { query: 'query', body: 'body' } }), {}),
      BINDINGS_PATH,
      'no "path" binding',
    );
  });

  it('rejects a path group that is not itself required', () => {
    expectConfigInvalid(
      () =>
        parseConfig(
          bindingConfig({
            bindings,
            input: {
              type: 'object',
              properties: {
                path: {
                  type: 'object',
                  properties: { userId: { type: 'string' } },
                  required: ['userId'],
                },
                query: { type: 'object' },
                body: { type: 'object' },
              },
              required: [],
            },
          }),
          {},
        ),
      BINDINGS_PATH,
      'binds path parameters to input property "path" without listing it',
    );
  });

  it('rejects a {param} that is not declared inside the bound path group', () => {
    expectConfigInvalid(
      () =>
        parseConfig(
          bindingConfig({
            bindings,
            // userId at the top level; with bindings, path parameters are read
            // only from the path group
            input: {
              type: 'object',
              properties: {
                userId: { type: 'string' },
                path: { type: 'object', properties: {}, required: [] },
                query: { type: 'object' },
                body: { type: 'object' },
              },
              required: ['path', 'userId'],
            },
          }),
          {},
        ),
      'resources.create_order.backend.url',
      '"{userId}" which is not declared in input.properties.path',
    );
  });

  it('rejects a nested {param} that is declared but not required', () => {
    expectConfigInvalid(
      () =>
        parseConfig(
          bindingConfig({
            bindings,
            input: {
              type: 'object',
              properties: {
                path: { type: 'object', properties: { userId: { type: 'string' } }, required: [] },
                query: { type: 'object' },
                body: { type: 'object' },
              },
              required: ['path'],
            },
          }),
          {},
        ),
      'resources.create_order.backend.url',
      '"{userId}" declared in input.properties.path but not listed in its "required"',
    );
  });

  it('accepts the normalized handler as input to the pre-payment shape check', () => {
    const config = parseConfig(bindingConfig({ bindings }), {});
    const resource = config.resources.find((r) => r.id === 'create_order');
    expect(resource).toBeDefined();
    if (!resource) return;
    expect(() =>
      validateBackendRequestShape(
        resource.handler,
        { path: { userId: 'u-1' }, query: { notify: true }, body: { productId: 'abc' } },
        { requestId: 'r', resourceId: resource.id },
      ),
    ).not.toThrow();
  });
});

describe('payments.mpp', () => {
  const SECRET = 'mpp-challenge-secret-'.padEnd(32, 'x');

  // MPP-only config with no x402 block
  function mppConfig(mpp: Record<string, unknown> = {}): Record<string, unknown> {
    const raw = validRawConfig();
    raw['payments'] = {
      mpp: {
        enabled: true,
        rpcUrl: 'https://sepolia.example/v2/key',
        asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        assetName: 'USDC',
        assetVersion: '2',
        recipient: '0x1111111111111111111111111111111111111111',
        realm: 'api.example.com',
        challengeSecret: SECRET,
        facilitator: { mode: 'remote', url: 'https://facilitator.example' },
        ...mpp,
      },
    };
    (raw['resources'] as { market_report: { payments: string[] } }).market_report.payments = [
      'mpp',
    ];
    return raw;
  }

  it('rejects a mimeType on a resource paid only through MPP, whose challenge has none', () => {
    const raw = mppConfig();
    (raw['resources'] as { market_report: Record<string, unknown> }).market_report['mimeType'] =
      'text/html';
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.market_report.mimeType',
      'requires fixed pricing and "x402" in payments',
    );
  });

  it('loads an MPP-only deployment without any x402 block', () => {
    const config = parseConfig(mppConfig({ challengeTtlSeconds: '120' }), {});
    expect(config.payments.x402).toBeUndefined();
    expect(config.payments.mpp).toMatchObject({
      enabled: true,
      challengeTtlSeconds: 120,
      facilitator: { mode: 'remote', auth: { type: 'none' } },
    });
    expect(config.resources.find((r) => r.id === 'market_report')?.paymentMethods).toEqual(['mpp']);
  });

  it('refuses a resource whose only rail is a disabled MPP block', () => {
    expectConfigInvalid(
      () => parseConfig(mppConfig({ enabled: false }), {}),
      'resources.market_report.payments',
    );
  });

  it('refuses a challenge secret with length below 32 without echoing it', () => {
    const error = expectConfigInvalid(
      () => parseConfig(mppConfig({ challengeSecret: 'short-secret' }), {}),
      'payments.mpp.challengeSecret',
    );
    expect(JSON.stringify(error.toInfo())).not.toContain('short-secret');
  });

  it.each([
    ['a multi-line realm', { realm: 'api.example.com\nX-Evil: 1' }, 'payments.mpp.realm'],
    ['a realm with a control character', { realm: 'api.example.com\x7f' }, 'payments.mpp.realm'],
    [
      'a realm with a character above U+00FF',
      { realm: `api.example.com${String.fromCodePoint(0x2014)}` },
      'payments.mpp.realm',
    ],
    ['a recipient that is not an address', { recipient: '0x1234' }, 'payments.mpp.recipient'],
    ['a zero TTL', { challengeTtlSeconds: 0 }, 'payments.mpp.challengeTtlSeconds'],
    [
      'a well-known dev recipient on a public deployment',
      { recipient: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' },
      'payments.mpp.recipient',
    ],
    [
      'a plain-HTTP public facilitator',
      { facilitator: { mode: 'remote', url: 'http://facilitator.example' } },
      'payments.mpp.facilitator.url',
    ],
  ])('refuses %s, naming the MPP field', (_label, mpp, path) => {
    expectConfigInvalid(() => parseConfig(mppConfig(mpp), {}), path);
  });

  it('accepts a realm with a tab and Latin-1 text', () => {
    const realm = `caf${String.fromCodePoint(0xe9)}\tapi.example.com${String.fromCodePoint(0xff)}`;

    expect(parseConfig(mppConfig({ realm }), {}).payments.mpp).toMatchObject({ realm });
  });

  // MPP charges its own 6-decimal USDC, whatever token x402 offers
  it('checks an MPP-only resource against MPP decimals, not the x402 options', () => {
    const raw = mppConfig();
    const x402 = (validRawConfig()['payments'] as { x402: Record<string, unknown> }).x402;
    (raw['payments'] as Record<string, unknown>)['x402'] = {
      ...x402,
      asset: '0x2222222222222222222222222222222222222222',
      assetName: 'Coarse',
      assetVersion: '1',
      assetDecimals: 2,
    };
    const resources = raw['resources'] as Record<string, { pricing: Record<string, unknown> }>;
    (resources['market_report'] as { pricing: Record<string, unknown> }).pricing = {
      type: 'fixed',
      amount: '0.001',
      currency: 'USDC',
    };
    expect(() => parseConfig(raw, {})).not.toThrow();
  });

  it('refuses an unknown key in the MPP block', () => {
    expectConfigInvalid(
      () => parseConfig(mppConfig({ currency: 'EUR' }), {}),
      'payments.mpp',
      /currency/,
    );
  });

  it('refuses an unsupported MPP network', () => {
    expectConfigInvalid(
      () => parseConfig(mppConfig({ network: 'eip155:1' }), {}),
      'payments.mpp.network',
    );
  });

  describe('on Base mainnet', () => {
    const MAINNET = {
      network: 'eip155:8453',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      assetName: 'USD Coin',
      allowMainnet: true,
      facilitator: {
        mode: 'remote',
        url: 'https://facilitator.example',
        auth: { type: 'bearer', token: 'facilitator-token' },
      },
    };

    it('loads with an explicit opt-in, canonical USDC and an authenticated remote facilitator', () => {
      expect(parseConfig(mppConfig(MAINNET), {}).payments.mpp).toMatchObject({
        network: 'eip155:8453',
        allowMainnet: true,
      });
    });

    it.each([
      ['no allowMainnet', { allowMainnet: undefined }, 'payments.mpp.allowMainnet'],
      [
        'a local facilitator',
        { facilitator: { mode: 'local', signerPrivateKey: `0x${'1'.repeat(64)}` } },
        'payments.mpp.facilitator.mode',
      ],
      [
        'an asset other than canonical USDC',
        { asset: '0x2222222222222222222222222222222222222222' },
        'payments.mpp.asset',
      ],
      ["Base Sepolia's EIP-712 name", { assetName: 'USDC' }, 'payments.mpp.assetName'],
      [
        'a facilitator with no credential and no explicit acceptance',
        { facilitator: { mode: 'remote', url: 'https://facilitator.example' } },
        'payments.mpp.allowUnauthenticatedFacilitator',
      ],
    ])('refuses %s', (_label, change, path) => {
      const mpp = { ...MAINNET, ...change };
      if (mpp.allowMainnet === undefined) delete (mpp as Record<string, unknown>)['allowMainnet'];
      expectConfigInvalid(() => parseConfig(mppConfig(mpp), {}), path);
    });
  });

  describe('beside x402 on one resource', () => {
    const LOCAL = { network: 'eip155:31337' };
    const TESTNET = { network: 'eip155:84532' };
    const MAINNET = {
      network: 'eip155:8453',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      assetName: 'USD Coin',
      allowMainnet: true,
      allowUnauthenticatedFacilitator: true,
    };

    // Add x402 to the MPP fixture and list both rails on `market_report` by default
    function bothRails(
      x402: Record<string, unknown>,
      mpp: Record<string, unknown>,
      payments = ['x402', 'mpp'],
    ): Record<string, unknown> {
      const raw = mppConfig(mpp);
      (raw['payments'] as Record<string, unknown>)['x402'] = {
        enabled: true,
        rpcUrl: 'https://rpc.example/v2/key',
        asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        assetName: 'USDC',
        assetVersion: '2',
        assetDecimals: 6,
        payTo: '0x1111111111111111111111111111111111111111',
        maxTimeoutSeconds: 120,
        facilitator: { mode: 'remote', url: 'https://facilitator.example' },
        ...x402,
      };
      (raw['resources'] as { market_report: { payments: string[] } }).market_report.payments =
        payments;
      return raw;
    }
    const railsOf = (raw: Record<string, unknown>) =>
      parseConfig(raw, {}).resources.find(({ id }) => id === 'market_report')?.paymentMethods;

    it.each([
      ['x402 on a mainnet and MPP on its default network', MAINNET, {}, 'mainnet', 'testnet'],
      ['x402 on a testnet and MPP on a mainnet', TESTNET, MAINNET, 'testnet', 'mainnet'],
      ['x402 on the local chain and MPP on a testnet', LOCAL, TESTNET, 'local', 'testnet'],
    ])('refuses %s', (_label, x402, mpp, x402Kind, mppKind) => {
      const error = expectConfigInvalid(
        () => parseConfig(bothRails(x402, mpp), {}),
        'resources.market_report.payments',
      );
      expect(error.details).toMatchObject({ x402: x402Kind, mpp: mppKind });
    });

    it.each([
      ['the local chain', LOCAL, LOCAL],
      ['one testnet', TESTNET, TESTNET],
      ['two testnets', ARBITRUM_SEPOLIA, {}],
      ['a mainnet', MAINNET, MAINNET],
    ])('loads both rails on %s', (_label, x402, mpp) => {
      expect(railsOf(bothRails(x402, mpp))).toEqual(['x402', 'mpp']);
    });

    it.each([
      ['the resource lists x402 alone', {}, {}, ['x402']],
      ['the resource lists MPP alone', {}, {}, ['mpp']],
      ['x402 is disabled', { enabled: false }, {}, ['x402', 'mpp']],
      ['MPP is disabled', {}, { enabled: false }, ['x402', 'mpp']],
    ])('loads different kinds of network when %s', (_label, x402, mpp, payments) => {
      expect(railsOf(bothRails({ ...MAINNET, ...x402 }, mpp, payments))).toEqual(payments);
    });
  });

  it('refuses an MPP resource priced in anything but USDC', () => {
    const raw = mppConfig();
    const report = (raw['resources'] as Record<string, Record<string, unknown>>)['market_report'];
    (report as Record<string, unknown>)['pricing'] = {
      type: 'fixed',
      amount: '0.01',
      currency: 'EUR',
    };
    expectConfigInvalid(() => parseConfig(raw, {}), 'resources.market_report.pricing.currency');
  });

  it('refuses an MPP price with more precision than USDC has', () => {
    const raw = mppConfig();
    const report = (raw['resources'] as Record<string, Record<string, unknown>>)['market_report'];
    (report as Record<string, unknown>)['pricing'] = {
      type: 'fixed',
      amount: '0.0000001',
      currency: 'USDC',
    };
    expectConfigInvalid(() => parseConfig(raw, {}), 'resources.market_report.pricing.amount');
  });

  describe('paymentFlow', () => {
    it('defaults to upfront, unlike the x402 rail', () => {
      expect(parseConfig(mppConfig(), {}).payments.mpp?.paymentFlow).toBe('upfront');
    });

    it('accepts authorization for the rail', () => {
      const config = parseConfig(mppConfig({ paymentFlow: 'authorization' }), {});
      expect(config.payments.mpp?.paymentFlow).toBe('authorization');
      expect(config.payments.mpp?.resourcePaymentFlows).toBeUndefined();
    });

    it('rejects a flow the gateway does not run', () => {
      expectConfigInvalid(
        () => parseConfig(mppConfig({ paymentFlow: 'escrow' }), {}),
        'payments.mpp.paymentFlow',
      );
    });

    it('carries a per-resource override to the MPP rail without an x402 block', () => {
      const raw = mppConfig();
      (raw['resources'] as Record<string, Record<string, unknown>>)['market_report'] = {
        ...(raw['resources'] as Record<string, Record<string, unknown>>)['market_report'],
        paymentFlow: 'upfront',
      };
      expect(parseConfig(raw, {}).payments.mpp?.resourcePaymentFlows).toEqual({
        market_report: 'upfront',
      });
    });

    it('carries one override to both rails when the resource names both', () => {
      const raw = mppConfig({ network: 'eip155:31337' });
      const mpp = (raw['payments'] as Record<string, unknown>)['mpp'];
      raw['payments'] = { ...(validRawConfig()['payments'] as Record<string, unknown>), mpp };
      (raw['resources'] as Record<string, Record<string, unknown>>)['market_report'] = {
        ...(raw['resources'] as Record<string, Record<string, unknown>>)['market_report'],
        payments: ['x402', 'mpp'],
        paymentFlow: 'upfront',
      };
      const { payments } = parseConfig(raw, {});
      expect(payments.x402?.resourcePaymentFlows).toEqual({ market_report: 'upfront' });
      expect(payments.mpp?.resourcePaymentFlows).toEqual({ market_report: 'upfront' });
    });

    it('keeps an override off a rail the resource does not name', () => {
      const raw = mppConfig();
      const mpp = (raw['payments'] as Record<string, unknown>)['mpp'];
      raw['payments'] = { ...(validRawConfig()['payments'] as Record<string, unknown>), mpp };
      (raw['resources'] as Record<string, Record<string, unknown>>)['market_report'] = {
        ...(raw['resources'] as Record<string, Record<string, unknown>>)['market_report'],
        payments: ['x402'],
        paymentFlow: 'upfront',
      };
      const { payments } = parseConfig(raw, {});
      expect(payments.x402?.resourcePaymentFlows).toEqual({ market_report: 'upfront' });
      expect(payments.mpp).not.toHaveProperty('resourcePaymentFlows');
    });
  });
});

describe('x402 payment flow', () => {
  function resourceEntry(raw: Record<string, unknown>, id: string): Record<string, unknown> {
    return (raw['resources'] as Record<string, Record<string, unknown>>)[id] as Record<
      string,
      unknown
    >;
  }

  it('defaults to the x402 authorization flow', () => {
    expect(parseConfig(validRawConfig(), {}).payments.x402?.paymentFlow).toBe('authorization');
  });

  it('accepts upfront for the rail', () => {
    const raw = validRawConfig();
    (raw['payments'] as { x402: Record<string, unknown> }).x402['paymentFlow'] = 'upfront';
    expect(parseConfig(raw, {}).payments.x402?.paymentFlow).toBe('upfront');
  });

  it('rejects a flow the gateway does not run', () => {
    const raw = validRawConfig();
    (raw['payments'] as { x402: Record<string, unknown> }).x402['paymentFlow'] = 'escrow';
    expectConfigInvalid(() => parseConfig(raw, {}), 'payments.x402.paymentFlow');
  });

  it('carries a per-resource override to the x402 rail', () => {
    const raw = validRawConfig();
    resourceEntry(raw, 'market_report')['paymentFlow'] = 'upfront';
    expect(parseConfig(raw, {}).payments.x402?.resourcePaymentFlows).toEqual({
      market_report: 'upfront',
    });
  });

  it('rejects a payment-flow override on a free resource', () => {
    const raw = validRawConfig();
    resourceEntry(raw, 'weather_basic')['paymentFlow'] = 'upfront';
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather_basic.paymentFlow',
      'requires fixed pricing',
    );
  });
});

describe('resource mimeType', () => {
  function resourceEntry(raw: Record<string, unknown>, id: string): Record<string, unknown> {
    return (raw['resources'] as Record<string, Record<string, unknown>>)[id] as Record<
      string,
      unknown
    >;
  }

  it('gives the x402 rail no media types when no resource sets one', () => {
    expect(parseConfig(validRawConfig(), {}).payments.x402?.resourceMimeTypes).toBeUndefined();
  });

  it('carries a resource media type, parameters included, to the x402 rail', () => {
    const raw = validRawConfig();
    resourceEntry(raw, 'market_report')['mimeType'] = 'text/html; charset=utf-8';
    expect(parseConfig(raw, {}).payments.x402?.resourceMimeTypes).toEqual({
      market_report: 'text/html; charset=utf-8',
    });
  });

  it.each(['html', 'text/', '/html', 'text /html', '', 'text/html\n; a=b', 'text/html\r\n;a=b'])(
    'rejects %j as a media type',
    (value) => {
      const raw = validRawConfig();
      resourceEntry(raw, 'market_report')['mimeType'] = value;
      expectConfigInvalid(
        () => parseConfig(raw, {}),
        'resources.market_report.mimeType',
        'must be a media type',
      );
    },
  );

  it('rejects a media type on a free resource, whose response no challenge describes', () => {
    const raw = validRawConfig();
    resourceEntry(raw, 'weather_basic')['mimeType'] = 'text/html';
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'resources.weather_basic.mimeType',
      'requires fixed pricing and "x402" in payments',
    );
  });
});

describe('payments.x402.publicResourceUrl', () => {
  function withPublicUrl(value: unknown, edit: (raw: Record<string, unknown>) => void = () => {}) {
    const raw = validRawConfig();
    (raw['payments'] as { x402: Record<string, unknown> }).x402['publicResourceUrl'] = value;
    edit(raw);
    return raw;
  }

  it.each([
    ['absent', validRawConfig()],
    ['false', withPublicUrl(false)],
  ])('gives the x402 rail no resource URLs when %s', (_label, raw) => {
    expect(parseConfig(raw, {}).payments.x402?.resourceUrls).toBeUndefined();
  });

  it.each([true, 'true'])(
    'names the invoke route and MCP mount of each paid resource with %j',
    (value) => {
      // weather_basic is free and gets no URL
      expect(parseConfig(withPublicUrl(value), {}).payments.x402?.resourceUrls).toEqual({
        market_report: {
          http: 'http://localhost:8080/api/resources/market_report/invoke',
          mcp: 'http://localhost:8080/mcp',
        },
      });
    },
  );

  it('joins a base URL with a path and a trailing slash, and adds the A2A mount', () => {
    const raw = withPublicUrl(true, (r) => {
      (r['merchant'] as Record<string, unknown>)['publicBaseUrl'] = 'https://shop.example/gw/';
      (r['protocols'] as Record<string, unknown>)['a2a'] = { enabled: true, mountPath: '/agents' };
      (r['resources'] as { market_report: Record<string, unknown> }).market_report['expose'] = [
        'http',
        'a2a',
      ];
    });
    expect(parseConfig(raw, {}).payments.x402?.resourceUrls).toEqual({
      market_report: {
        http: 'https://shop.example/gw/api/resources/market_report/invoke',
        a2a: 'https://shop.example/gw/agents',
      },
    });
  });

  it('writes each URL in the URL parser form, as the MCP Registry listing does', () => {
    const raw = withPublicUrl(true, (r) => {
      (r['merchant'] as Record<string, unknown>)['publicBaseUrl'] = 'HTTPS://Shop.Example:443';
    });
    expect(parseConfig(raw, {}).payments.x402?.resourceUrls).toEqual({
      market_report: {
        http: 'https://shop.example/api/resources/market_report/invoke',
        mcp: 'https://shop.example/mcp',
      },
    });
  });

  it('refuses the opt-in when merchant.publicBaseUrl is not an http(s) URL', () => {
    const raw = withPublicUrl(true, (r) => {
      (r['merchant'] as Record<string, unknown>)['publicBaseUrl'] = 'localhost:8080';
    });
    expectConfigInvalid(
      () => parseConfig(raw, {}),
      'merchant.publicBaseUrl',
      'payments.x402.publicResourceUrl needs merchant.publicBaseUrl to be an http:// or https:// URL',
    );
  });

  it('still only warns about that base URL without the opt-in', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const raw = validRawConfig();
    (raw['merchant'] as Record<string, unknown>)['publicBaseUrl'] = 'localhost:8080';
    try {
      expect(parseConfig(raw, {}).merchant.publicBaseUrl).toBe('localhost:8080');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('is not an http:// or https:// URL'),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('payments.x402.bazaar', () => {
  // `null` leaves publicResourceUrl out
  function withBazaar(enabled: unknown, publicResourceUrl: boolean | null = true) {
    const raw = validRawConfig();
    const x402 = (raw['payments'] as { x402: Record<string, unknown> }).x402;
    x402['bazaar'] = { enabled };
    if (publicResourceUrl !== null) x402['publicResourceUrl'] = publicResourceUrl;
    return raw;
  }
  function marketReport(raw: Record<string, unknown>): Record<string, unknown> {
    return (raw['resources'] as { market_report: Record<string, unknown> }).market_report;
  }
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it.each([
    ['absent', validRawConfig()],
    ['false', withBazaar(false)],
  ])('gives the x402 rail no Bazaar metadata when %s', (_label, raw) => {
    expect(parseConfig(raw, {}).payments.x402?.resourceBazaar).toBeUndefined();
  });

  it.each([true, 'true'])(
    'builds the HTTP and MCP forms for each paid resource with %j',
    (enabled) => {
      const bazaar = parseConfig(withBazaar(enabled), {}).payments.x402?.resourceBazaar;
      // weather_basic is free; market_report is paid and exposed on both
      expect(Object.keys(bazaar ?? {})).toEqual(['market_report']);
      expect(bazaar?.['market_report']?.http?.info).toEqual({
        input: { type: 'http', method: 'POST', bodyType: 'json', body: {} },
      });
      expect(bazaar?.['market_report']?.mcp?.info['input']).toMatchObject({
        type: 'mcp',
        toolName: 'market_report',
      });
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['publicResourceUrl is absent', null],
    ['publicResourceUrl is false', false],
  ])('refuses the key when %s', (_label, publicResourceUrl) => {
    expectConfigInvalid(
      () => parseConfig(withBazaar(true, publicResourceUrl), {}),
      'payments.x402.bazaar.enabled',
      'payments.x402.bazaar.enabled requires payments.x402.publicResourceUrl: true',
    );
  });

  it('builds no form for a surface the resource is not exposed on', () => {
    const raw = withBazaar(true);
    marketReport(raw)['expose'] = ['http'];
    const bazaar = parseConfig(raw, {}).payments.x402?.resourceBazaar;
    expect(Object.keys(bazaar?.['market_report'] ?? {})).toEqual(['http']);
  });

  it('refuses a key it does not know', () => {
    const raw = validRawConfig();
    (raw['payments'] as { x402: Record<string, unknown> }).x402['bazaar'] = {
      enabled: true,
      routeTemplate: '/x',
    };
    expect(() => parseConfig(raw, {})).toThrow(/routeTemplate/);
  });

  it('leaves out a resource it cannot prove valid, names it in a warning, and keeps its payment', () => {
    const raw = withBazaar(true);
    marketReport(raw)['input'] = {
      type: 'object',
      properties: { ticker: { type: 'string', pattern: '^[A-Z]+$' } },
      required: ['ticker'],
      additionalProperties: false,
    };
    const config = parseConfig(raw, {});

    expect(config.payments.x402?.resourceBazaar).toEqual({});
    expect(config.resources.find((r) => r.id === 'market_report')?.paymentMethods).toEqual([
      'x402',
    ]);
    expect(warn).toHaveBeenCalledWith(
      '[agent-commerce] resource "market_report" gets no Bazaar metadata on http and mcp: its input schema cannot be published as is: input.properties.ticker uses "pattern", which the gateway does not enforce. Payment is unaffected.',
    );
  });

  const OUTPUT = {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
  };

  it('declares the JSON output example of a resource that names no media type', () => {
    const raw = withBazaar(true);
    marketReport(raw)['output'] = OUTPUT;
    const bazaar = parseConfig(raw, {}).payments.x402?.resourceBazaar;
    expect(bazaar?.['market_report']?.http?.info['output']).toEqual({
      type: 'json',
      example: { ok: false },
    });
  });

  it('declares no JSON output for a resource whose mimeType is text/html', () => {
    const raw = withBazaar(true);
    marketReport(raw)['output'] = OUTPUT;
    marketReport(raw)['mimeType'] = 'text/html';
    const config = parseConfig(raw, {});
    expect(config.payments.x402?.resourceMimeTypes).toEqual({ market_report: 'text/html' });
    expect(config.payments.x402?.resourceBazaar?.['market_report']?.http?.info).toEqual({
      input: { type: 'http', method: 'POST', bodyType: 'json', body: {} },
    });
  });

  // Enable both rails and list them on the resource in the requested order
  function withBothRails(payments: string[]) {
    const raw = withBazaar(true);
    (raw['payments'] as Record<string, unknown>)['mpp'] = {
      enabled: true,
      network: 'eip155:31337',
      rpcUrl: 'https://sepolia.example/v2/key',
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      assetName: 'USDC',
      assetVersion: '2',
      recipient: '0x1111111111111111111111111111111111111111',
      realm: 'api.example.com',
      challengeSecret: 'mpp-challenge-secret-'.padEnd(32, 'x'),
      facilitator: { mode: 'remote', url: 'https://facilitator.example' },
    };
    marketReport(raw)['payments'] = payments;
    return raw;
  }

  it.each([[['x402', 'mpp']], [['mpp', 'x402']]])(
    'builds URLs and metadata for a resource with payments %j, without a warning',
    (payments) => {
      const config = parseConfig(withBothRails(payments), {});

      expect(Object.keys(config.payments.x402?.resourceUrls ?? {})).toEqual(['market_report']);
      expect(Object.keys(config.payments.x402?.resourceBazaar?.['market_report'] ?? {})).toEqual([
        'http',
        'mcp',
      ]);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['only MPP listed', ['mpp'], true],
    ['x402 disabled', ['x402', 'mpp'], false],
  ])('builds neither with %s, without a warning', (_label, payments, x402Enabled) => {
    const raw = withBothRails(payments);
    (raw['payments'] as { x402: Record<string, unknown> }).x402['enabled'] = x402Enabled;
    const config = parseConfig(raw, {});

    expect(config.payments.x402?.resourceUrls).toEqual({});
    expect(config.payments.x402?.resourceBazaar).toEqual({});
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('protocols.mcp.registry', () => {
  const REGISTRY = {
    name: 'io.github.acme/weather',
    version: '1.0.0',
    description: 'Weather forecasts, paid per call',
  };
  // One code point, two UTF-16 units
  const ASTRAL = '\u{1D538}';

  function withRegistry(registry: unknown): Record<string, unknown> {
    const raw = validRawConfig();
    (raw['protocols'] as { mcp: Record<string, unknown> }).mcp['registry'] = registry;
    return raw;
  }

  it('leaves protocols.mcp as before when the block is absent', () => {
    expect(parseConfig(validRawConfig(), {}).protocols.mcp).toStrictEqual({
      enabled: true,
      mountPath: '/mcp',
    });
  });

  it('keeps the block as written', () => {
    expect(parseConfig(withRegistry(REGISTRY), {}).protocols.mcp.registry).toEqual(REGISTRY);
  });

  // The first rows are upstream's own cases in validators_test.go
  it.each([
    ['a dotted namespace', 'name', 'com.microsoft.azure.service/webapp-server'],
    ['".", "_" and "-" in the name', 'name', 'io.github.acme/my_server.v-2'],
    ['200 characters', 'name', `ab/${'c'.repeat(197)}`],
    ['a semver version', 'version', '1.2.3'],
    ['a prerelease', 'version', '1.2.3-alpha.1'],
    ['a date', 'version', '2021.03.15'],
    ['a word', 'version', 'snapshot'],
    ['a hyphen that joins no versions', 'version', 'snapshot - 2025.09'],
    ['a hyphen between no-break spaces, not a range in RE2', 'version', '1.0 - 2.0'],
    ['255 characters', 'version', `1.0.0-${'a'.repeat(249)}`],
    ['100 characters', 'description', 'd'.repeat(100)],
    ['100 code points outside the BMP', 'description', ASTRAL.repeat(100)],
  ])('accepts %s as %s', (_label, key, value) => {
    const registry = parseConfig(withRegistry({ ...REGISTRY, [key]: value }), {}).protocols.mcp
      .registry;
    expect(registry).toEqual({ ...REGISTRY, [key]: value });
  });

  it.each([
    ['no slash', 'name', 'io.github.acme'],
    ['two slashes', 'name', 'com.example/server/path'],
    ['a double slash', 'name', 'com.example//server'],
    ['an empty namespace', 'name', '/server-name'],
    ['an empty name', 'name', 'com.example/'],
    ['"_" in the namespace', 'name', 'io_github.acme/weather'],
    ['a one-character namespace', 'name', 'a/weather'],
    ['a one-character name', 'name', 'io.github.acme/w'],
    ['a name ending in "-"', 'name', 'io.github.acme/weather-'],
    ['201 characters', 'name', `ab/${'c'.repeat(198)}`],
    ['a number', 'name', 42],
    ['an empty version', 'version', ''],
    ['"latest"', 'version', 'latest'],
    ['a caret range', 'version', '^1.2.3'],
    ['a comparator and a space', 'version', '>= 1.2.3'],
    ['an x-range', 'version', '1.x'],
    ['a wildcard', 'version', '1.*'],
    ['a hyphen range', 'version', '1.2.3 - 2.0.0'],
    ['an OR range', 'version', '1.2 || 1.3'],
    ['a prerelease holding "x"', 'version', '1.0.0-next.1'],
    ['a range ending in U+0085, which Go trims', 'version', '1.x\u0085'],
    ['256 characters', 'version', `1.0.0-${'a'.repeat(250)}`],
    ['an empty description', 'description', ''],
    ['101 characters', 'description', 'd'.repeat(101)],
    ['101 code points outside the BMP', 'description', ASTRAL.repeat(101)],
  ])('refuses %s, naming protocols.mcp.registry.%s', (_label, key, value) => {
    expectConfigInvalid(
      () => parseConfig(withRegistry({ ...REGISTRY, [key]: value }), {}),
      `protocols.mcp.registry.${key}`,
    );
  });

  it.each(['name', 'version', 'description'])('requires %s', (key) => {
    const partial = Object.fromEntries(Object.entries(REGISTRY).filter(([k]) => k !== key));
    expectConfigInvalid(
      () => parseConfig(withRegistry(partial), {}),
      `protocols.mcp.registry.${key}`,
    );
  });

  it('refuses a key the block does not define', () => {
    expectConfigInvalid(
      () => parseConfig(withRegistry({ ...REGISTRY, title: 'Weather' }), {}),
      'protocols.mcp.registry',
    );
  });
});

describe('resource idempotency', () => {
  function withIdempotency(id: string, idempotency: unknown): Record<string, unknown> {
    const raw = validRawConfig();
    const resources = raw['resources'] as Record<string, Record<string, unknown>>;
    resources[id] = { ...resources[id], idempotency };
    return raw;
  }

  function resource(raw: Record<string, unknown>, id: string): CommerceResource | undefined {
    return parseConfig(raw, {}).resources.find((candidate) => candidate.id === id);
  }

  it.each([
    [true, true],
    [false, false],
    ['true', true],
    ['FALSE', false],
  ])('reads merchantKey %s on a fixed-price resource', (merchantKey, expected) => {
    const raw = withIdempotency('market_report', { merchantKey });

    expect(resource(raw, 'market_report')?.idempotency).toEqual({ merchantKey: expected });
  });

  it('leaves a resource without the block unchanged', () => {
    expect(resource(validRawConfig(), 'market_report')).not.toHaveProperty('idempotency');
  });

  it('refuses it on a free resource', () => {
    expectConfigInvalid(
      () => parseConfig(withIdempotency('weather_basic', { merchantKey: true }), {}),
      'resources.weather_basic.idempotency',
      'requires fixed pricing',
    );
  });

  it('refuses a merchantKey that is not a boolean', () => {
    expectConfigInvalid(
      () => parseConfig(withIdempotency('market_report', { merchantKey: 'maybe' }), {}),
      'resources.market_report.idempotency.merchantKey',
    );
  });

  it('refuses an empty block, which does nothing', () => {
    expectConfigInvalid(
      () => parseConfig(withIdempotency('market_report', {}), {}),
      'resources.market_report.idempotency',
      'merchantKey, redelivery or uniquePurchase',
    );
  });

  it('refuses a key it does not know', () => {
    expectConfigInvalid(
      () => parseConfig(withIdempotency('market_report', { merchantKeys: true }), {}),
      'resources.market_report.idempotency',
    );
  });

  describe('uniquePurchase', () => {
    const PURCHASE_PATH = 'resources.market_report.idempotency.uniquePurchase';
    const INPUT = {
      type: 'object',
      properties: {
        invoiceId: { type: 'string' },
        year: { type: 'integer' },
        amount: { type: 'number' },
        note: { type: 'string' },
        untyped: {},
        either: { type: ['string', 'integer'] },
        paid: { type: 'boolean' },
        path: {
          type: 'object',
          properties: { invoiceId: { type: 'string' }, note: { type: 'string' } },
          required: ['invoiceId'],
        },
        optional: {
          type: 'object',
          properties: { invoiceId: { type: 'string' } },
          required: ['invoiceId'],
        },
      },
      required: ['invoiceId', 'year', 'amount', 'untyped', 'either', 'paid', 'path'],
      additionalProperties: false,
    };

    function withPurchase(uniquePurchase: unknown) {
      const raw = withIdempotency('market_report', { uniquePurchase });
      const resources = raw['resources'] as Record<string, Record<string, unknown>>;
      resources['market_report'] = { ...resources['market_report'], input: INPUT };
      return raw;
    }

    it('reads the fields, nested ones too, and sets no window by default', () => {
      const uniquePurchase = { fields: ['invoiceId', 'year', 'amount', 'path.invoiceId'] };

      expect(resource(withPurchase(uniquePurchase), 'market_report')?.idempotency).toEqual({
        uniquePurchase,
      });
    });

    it.each([
      [1, 1],
      ['720', 720],
      [8760, 8760],
    ])('reads a window of %s hours', (windowHours, expected) => {
      const raw = withPurchase({ fields: ['invoiceId'], windowHours });

      expect(resource(raw, 'market_report')?.idempotency).toEqual({
        uniquePurchase: { fields: ['invoiceId'], windowHours: expected },
      });
    });

    it.each([[0], [-1], [1.5], [8761], ['a day'], ['']])(
      'refuses a window of %s hours',
      (windowHours) => {
        expectConfigInvalid(
          () => parseConfig(withPurchase({ fields: ['invoiceId'], windowHours }), {}),
          `${PURCHASE_PATH}.windowHours`,
        );
      },
    );

    it.each([
      ['an optional field', 'note'],
      ['an undeclared field', 'invoice'],
      ['a field without a type', 'untyped'],
      ['a field with several types', 'either'],
      ['a boolean', 'paid'],
      ['an object', 'path'],
      ['an optional nested field', 'path.note'],
      ['a field under an optional object', 'optional.invoiceId'],
      ['a path through a scalar', 'invoiceId.length'],
      ['an inherited property', 'constructor'],
    ])('refuses %s', (_name, field) => {
      expectConfigInvalid(
        () => parseConfig(withPurchase({ fields: ['invoiceId', field] }), {}),
        `${PURCHASE_PATH}.fields`,
        `uniquePurchase on "${field}"`,
      );
    });

    it.each([
      [
        'an input schema that requires the field without declaring it',
        { required: ['invoiceId'], additionalProperties: true },
      ],
      ['no input schema', undefined],
    ])('refuses %s', (_name, input) => {
      const raw = withPurchase({ fields: ['invoiceId'] });
      const resources = raw['resources'] as Record<string, Record<string, unknown>>;
      resources['market_report'] = { ...resources['market_report'], input };

      expectConfigInvalid(() => parseConfig(raw, {}), `${PURCHASE_PATH}.fields`);
    });

    it('refuses an empty field list', () => {
      expectConfigInvalid(
        () => parseConfig(withPurchase({ fields: [] }), {}),
        `${PURCHASE_PATH}.fields`,
      );
    });

    it.each([
      ['an empty field name', { fields: [''] }],
      ['an unknown key', { fields: ['invoiceId'], windowDays: 30 }],
      ['no fields', { windowHours: 24 }],
    ])('refuses %s', (_name, uniquePurchase) => {
      expect(() => parseConfig(withPurchase(uniquePurchase), {})).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    });
  });

  describe('redelivery', () => {
    const REDELIVERY_PATH = 'resources.market_report.idempotency.redelivery';

    it('defaults to 24 hours and not required', () => {
      const raw = withIdempotency('market_report', { redelivery: {} });

      expect(resource(raw, 'market_report')?.idempotency).toEqual({
        redelivery: { retentionHours: 24, required: false },
      });
    });

    it('reads its settings, from strings too', () => {
      const raw = withIdempotency('market_report', {
        merchantKey: true,
        redelivery: { retentionHours: '48', required: 'true' },
      });

      expect(resource(raw, 'market_report')?.idempotency).toEqual({
        merchantKey: true,
        redelivery: { retentionHours: 48, required: true },
      });
    });

    it('accepts one hour', () => {
      const raw = withIdempotency('market_report', { redelivery: { retentionHours: 1 } });

      expect(resource(raw, 'market_report')?.idempotency?.redelivery?.retentionHours).toBe(1);
    });

    it('accepts the longest retention, one year', () => {
      const raw = withIdempotency('market_report', { redelivery: { retentionHours: 8760 } });

      expect(resource(raw, 'market_report')?.idempotency?.redelivery?.retentionHours).toBe(8760);
    });

    it.each([[8761], ['8761'], [3_000_000_000]])(
      'refuses a retention of %s hours as too long',
      (retentionHours) => {
        expectConfigInvalid(
          () =>
            parseConfig(withIdempotency('market_report', { redelivery: { retentionHours } }), {}),
          `${REDELIVERY_PATH}.retentionHours`,
        );
      },
    );

    it.each([[0], [-1], [1.5], ['soon']])('refuses a retention of %s', (retentionHours) => {
      expectConfigInvalid(
        () => parseConfig(withIdempotency('market_report', { redelivery: { retentionHours } }), {}),
        `${REDELIVERY_PATH}.retentionHours`,
      );
    });

    it('refuses a required that is not a boolean', () => {
      expectConfigInvalid(
        () =>
          parseConfig(withIdempotency('market_report', { redelivery: { required: 'often' } }), {}),
        `${REDELIVERY_PATH}.required`,
      );
    });

    it('refuses a key it does not know', () => {
      expectConfigInvalid(
        () => parseConfig(withIdempotency('market_report', { redelivery: { hours: 1 } }), {}),
        REDELIVERY_PATH,
      );
    });

    it('refuses required on a resource without x402', () => {
      const raw = mppResource({ required: true });

      expectConfigInvalid(
        () => parseConfig(raw, {}),
        `${REDELIVERY_PATH}.required`,
        'requires "x402" in payments',
      );
    });

    it('accepts redelivery on an MPP resource, without a warning', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const idempotency = resource(mppResource({}), 'market_report')?.idempotency;

        expect(idempotency?.redelivery).toEqual({ retentionHours: 24, required: false });
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    // The flag requires a retry key on x402. Buyers can omit it on MPP.
    it.each([
      [['mpp', 'x402'], true, 1],
      [['x402', 'mpp'], true, 1],
      [['mpp', 'x402'], false, 0],
      [['x402'], true, 0],
    ])(
      'with payments %j and MPP enabled %s, warns %i time(s) that required does not bind MPP',
      (payments, mppEnabled, warnings) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const raw = mppResource({ required: true }, { keepX402: true });
          ((raw['payments'] as Record<string, unknown>)['mpp'] as Record<string, unknown>)[
            'enabled'
          ] = mppEnabled;
          const resources = raw['resources'] as Record<string, Record<string, unknown>>;
          (resources['market_report'] as Record<string, unknown>)['payments'] = payments;

          expect(resource(raw, 'market_report')?.idempotency?.redelivery?.required).toBe(true);
          expect(warn.mock.calls).toEqual(
            Array(warnings).fill([
              '[agent-commerce] Resource "market_report" sets idempotency.redelivery.required, which applies to x402 only. A buyer that pays with MPP can omit the retry key.',
            ]),
          );
        } finally {
          warn.mockRestore();
        }
      },
    );

    function mppResource(
      redelivery: unknown,
      { keepX402 = false }: { keepX402?: boolean } = {},
    ): Record<string, unknown> {
      const raw = validRawConfig();
      raw['payments'] = {
        ...(keepX402 ? (raw['payments'] as Record<string, unknown>) : {}),
        mpp: {
          enabled: true,
          network: 'eip155:31337',
          rpcUrl: 'https://sepolia.example/v2/key',
          asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
          assetName: 'USDC',
          assetVersion: '2',
          recipient: '0x1111111111111111111111111111111111111111',
          realm: 'api.example.com',
          challengeSecret: 'c'.repeat(32),
          facilitator: { mode: 'remote', url: 'https://facilitator.example' },
        },
      };
      const resources = raw['resources'] as Record<string, Record<string, unknown>>;
      resources['market_report'] = {
        ...resources['market_report'],
        payments: ['mpp'],
        idempotency: { redelivery },
      };
      return raw;
    }
  });
});
