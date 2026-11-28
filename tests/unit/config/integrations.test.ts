/**
 * Check that config loading omits disabled Sharp Labs settings, fills in
 * defaults when enabled, and rejects invalid settings before provider setup
 */
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config/schema';
import { isCommerceError } from '../../../src/core';
import { validRawConfig } from './fixtures';

const KEY = 'sk_test_config_fixture_not_a_real_key';
const MERCHANT = '0x1111111111111111111111111111111111111111';
const REMOTE = { mode: 'remote', url: 'https://facilitator.example', auth: { type: 'none' } };

type Raw = Record<string, unknown>;

// The base fixture uses a local EIP-3009 offer with a 120-second payment timeout
function withSharp(sharpLabs: Raw, x402?: Raw): Raw {
  const raw = validRawConfig();
  const payments = raw['payments'] as Raw;
  return {
    ...raw,
    payments: x402 === undefined ? payments : { ...payments, x402 },
    integrations: { sharpLabs },
  };
}

const enabled = (fields: Raw = {}) => ({ enabled: true, apiKey: KEY, ...fields });

const baseSepolia = (fields: Raw = {}): Raw => ({
  enabled: true,
  network: 'eip155:84532',
  rpcUrl: 'https://base-sepolia.example',
  payTo: MERCHANT,
  maxTimeoutSeconds: 120,
  facilitator: REMOTE,
  ...fields,
});

function refusal(raw: Raw): { code: string; message: string; path: unknown } {
  try {
    parseConfig(raw, {});
  } catch (error) {
    if (!isCommerceError(error)) throw error;
    return { code: error.code, message: error.message, path: error.details?.['path'] };
  }
  return expect.unreachable('expected a refusal') as never;
}

describe('integrations.sharpLabs', () => {
  it.each([
    ['enabled: false', { enabled: false, apiKey: KEY }],
    ['enabled: "false"', { enabled: 'false' }],
    [
      'enabled: false with settings start would refuse',
      { enabled: false, url: 'ftp://x', timeoutMs: 0 },
    ],
  ])(
    'normalizes to nothing when %s, leaving the config as without the block',
    (_label, sharpLabs) => {
      const without = parseConfig(validRawConfig(), {});
      const config = parseConfig(withSharp(sharpLabs), {});

      expect(config.integrations).toBeUndefined();
      expect(JSON.stringify(config)).toBe(JSON.stringify(without));
    },
  );

  it("fills Sharp's API and the 500 ms timeout when enabled without them", () => {
    expect(parseConfig(withSharp(enabled()), {}).integrations).toEqual({
      sharpLabs: { apiKey: KEY, timeoutMs: 500, url: 'https://api.trust.sharp-labs.com' },
    });
  });

  it('reads string values, a timeout just below maxTimeoutSeconds, and a private host off mainnet', () => {
    const config = parseConfig(
      withSharp({
        enabled: 'true',
        apiKey: KEY,
        timeoutMs: '119999',
        url: 'http://10.0.0.5:8443/sharp',
      }),
      {},
    );

    expect(config.integrations?.sharpLabs).toEqual({
      apiKey: KEY,
      timeoutMs: 119_999,
      url: 'http://10.0.0.5:8443/sharp',
    });
  });

  it('accepts a resource with its own EIP-3009 offer when the rail has none', () => {
    const raw = withSharp(enabled(), baseSepolia({ assetTransferMethod: 'permit2' }));
    const resources = raw['resources'] as Record<string, Raw>;
    const report = resources['market_report'] as Raw;
    report['x402'] = { accepts: [{ network: 'eip155:84532', payTo: MERCHANT }] };

    expect(parseConfig(raw, {}).integrations?.sharpLabs?.timeoutMs).toBe(500);
  });

  it.each([
    ['no apiKey', { enabled: true }, undefined, 'integrations.sharpLabs.apiKey'],
    ['a blank apiKey', enabled({ apiKey: '   ' }), undefined, 'integrations.sharpLabs.apiKey'],
    [
      'an apiKey with a CRLF line ending',
      enabled({ apiKey: `${KEY}\r` }),
      undefined,
      'integrations.sharpLabs.apiKey',
    ],
    ['a timeout of 0', enabled({ timeoutMs: 0 }), undefined, 'integrations.sharpLabs.timeoutMs'],
    [
      'a timeout at maxTimeoutSeconds',
      enabled({ timeoutMs: 120_000 }),
      undefined,
      'integrations.sharpLabs.timeoutMs',
    ],
    [
      'a fractional timeout',
      enabled({ timeoutMs: '1.5' }),
      undefined,
      'integrations.sharpLabs.timeoutMs',
    ],
    [
      'plain HTTP to a public host',
      enabled({ url: 'http://sharp.example.com/tenant-secret' }),
      undefined,
      'integrations.sharpLabs.url',
    ],
    [
      'a query string',
      enabled({ url: 'https://proxy.example/tenant-secret?token=abc' }),
      undefined,
      'integrations.sharpLabs.url',
    ],
    [
      'plain HTTP to a private host on mainnet',
      enabled({ url: 'http://10.0.0.5/tenant-secret' }),
      {
        enabled: true,
        network: 'eip155:8453',
        rpcUrl: 'https://base-mainnet.example',
        payTo: MERCHANT,
        maxTimeoutSeconds: 120,
        facilitator: REMOTE,
        allowMainnet: true,
        allowUnauthenticatedFacilitator: true,
      },
      'integrations.sharpLabs.url',
    ],
    [
      'a mainnet rail',
      enabled(),
      baseSepolia({
        network: 'eip155:8453',
        rpcUrl: 'https://base-mainnet.example',
        allowMainnet: true,
        allowUnauthenticatedFacilitator: true,
      }),
      'integrations.sharpLabs',
    ],
    ['x402 disabled', enabled(), baseSepolia({ enabled: false }), 'integrations.sharpLabs.enabled'],
    [
      'only Permit2 offers',
      enabled(),
      baseSepolia({ assetTransferMethod: 'permit2' }),
      'integrations.sharpLabs',
    ],
    [
      'only a Solana offer',
      enabled(),
      baseSepolia({
        network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
        rpcUrl: 'https://solana-devnet.example',
        payTo: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
      }),
      'integrations.sharpLabs',
    ],
  ] satisfies [string, Raw, Raw | undefined, string][])(
    'refuses %s with CONFIG_INVALID, without the key or URL path',
    (_label, sharpLabs, x402, path) => {
      const error = refusal(withSharp(sharpLabs, x402));

      expect(error.code).toBe('CONFIG_INVALID');
      expect(error.path).toBe(path);
      expect(error.message).not.toContain(KEY);
      expect(error.message).not.toContain('tenant-secret');
    },
  );

  it('refuses an enabled block without payments.x402', () => {
    const raw = withSharp(enabled());
    raw['payments'] = {};
    for (const resource of Object.values(raw['resources'] as Record<string, Raw>)) {
      if (resource['payments'] !== undefined) resource['pricing'] = { type: 'free' };
      delete resource['payments'];
    }

    expect(refusal(raw)).toMatchObject({
      code: 'CONFIG_INVALID',
      path: 'integrations.sharpLabs.enabled',
    });
  });

  it.each([
    [
      'an unknown key in sharpLabs',
      { sharpLabs: enabled({ retries: 3 }) },
      'Configuration invalid at "integrations.sharpLabs": Unrecognized key: "retries"',
    ],
    [
      'an unknown integration',
      { fraudScore: { enabled: true } },
      'Configuration invalid at "integrations": Unrecognized key: "fraudScore"',
    ],
  ])('refuses %s', (_label, integrations, message) => {
    expect(refusal({ ...validRawConfig(), integrations })).toMatchObject({
      code: 'CONFIG_INVALID',
      message,
    });
  });
});
