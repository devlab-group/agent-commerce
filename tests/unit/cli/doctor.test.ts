import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { calculateJwkThumbprint } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AP2_UNSUPPORTED } from '../../../src/authorization/ap2/descriptor';
import { printDoctorReport, runDoctor } from '../../../src/cli/commands/doctor';
import type { DoctorStore } from '../../../src/cli/commands/doctor/types';
import type { GatewayConfig } from '../../../src/config';
import { CommerceError, type CommerceResource } from '../../../src/core';
import { A2A_UNSUPPORTED } from '../../../src/protocols/a2a/descriptor';
import { ACP_UNSUPPORTED } from '../../../src/protocols/acp/descriptor';
import ucpRecord from '../../../src/support/ucp.json' with { type: 'json' };
import {
  createCapturingIo,
  createFakeFetch,
  jsonResponse,
  makeFakeReceiptStore,
  makeGatewayConfig,
  makeResource,
} from './fixtures';

const GATEWAY = 'http://127.0.0.1:8080';

function healthyFetch(overrides: Record<string, () => Response | Promise<Response>> = {}) {
  return createFakeFetch({
    [`${GATEWAY}/health`]: () => jsonResponse({ status: 'ok' }),
    [`${GATEWAY}/ready`]: () => jsonResponse({ status: 'ready' }),
    [`${GATEWAY}/.well-known/agent-commerce`]: () =>
      jsonResponse({ merchant: { id: 'demo-merchant' } }),
    'http://localhost:3000/api/weather/demo-check': () => jsonResponse({ city: 'demo-check' }),
    ...overrides,
  });
}

const X402_CONFIG = {
  enabled: true,
  network: 'eip155:31337',
  rpcUrl: 'http://127.0.0.1:8545',
  // Deliberately NOT the init placeholder (0x…dEaD): doctor WARNs on that,
  // which would mask every other assertion in this file
  asset: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
  assetName: 'MockUSDC',
  assetVersion: '2',
  assetDecimals: 6,
  payTo: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  maxTimeoutSeconds: 60,
  facilitator: { mode: 'local' as const, signerPrivateKey: '0xdeadbeef' },
};

// `/.well-known/agent-commerce` body reporting the gateway's *live* x402 settlement config
function wellKnownBody(
  x402Overrides: Partial<{ asset: string; network: string; payTo: string; enabled: boolean }> = {},
) {
  return {
    merchant: { id: 'demo-merchant' },
    payments: {
      x402: {
        enabled: true,
        network: X402_CONFIG.network,
        asset: X402_CONFIG.asset,
        payTo: X402_CONFIG.payTo,
        ...x402Overrides,
      },
    },
  };
}

describe('runDoctor: a healthy deployment', () => {
  it('reports PASS for every non-INFO check and exit code 0', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig({ payments: {} }),
        createStore: () => makeFakeReceiptStore(),
      },
    );

    expect(report.exitCode).toBe(0);
    const byName = Object.fromEntries(report.checks.map((c) => [c.name, c.status]));
    expect(byName['Config']).toBe('PASS');
    expect(byName['Gateway']).toBe('PASS');
    expect(byName['Backend']).toBe('PASS');
    expect(byName['Protocols']).toBe('PASS');
    expect(byName['Storage']).toBe('PASS');
    expect(byName['Protocol versions']).toBe('PASS');
    expect(report.score.passed).toBe(report.score.total);
  });
});

describe('runDoctor: degraded scenarios report the failure', () => {
  it('FAILs Gateway (and downstream Protocols) when the gateway is unreachable', async () => {
    const report = await runDoctor(
      { gatewayUrl: 'http://127.0.0.1:1' }, // nothing listens here
      {
        fetchImpl: createFakeFetch({}), // every URL "unreachable"
        loadConfig: async () => makeGatewayConfig(),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    expect(report.exitCode).toBe(1);
    const byName = Object.fromEntries(report.checks.map((c) => [c.name, c.status]));
    expect(byName['Gateway']).toBe('FAIL');
    expect(byName['Protocols']).toBe('FAIL');
    expect(byName['Protocol versions']).toBe('INFO');
  });

  it('WARNs Gateway when healthy but not ready', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/ready`]: () => jsonResponse({ error: 'starting up' }, 503),
        }),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const gateway = report.checks.find((c) => c.name === 'Gateway');
    expect(gateway?.status).toBe('WARN');
    // Config, Backend, Protocols, Storage and Protocol versions pass; INFO checks are not scored
    expect(report.score).toEqual({ passed: 5, total: 6 });
  });

  it('FAILs Gateway when /ready rejects the Host that /health accepts', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/ready`]: () =>
            jsonResponse({ status: 'error', code: 'FORBIDDEN', message: 'Host not allowed' }, 403),
        }),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const gateway = report.checks.find((c) => c.name === 'Gateway');
    expect(gateway?.status).toBe('FAIL');
    expect(gateway?.detail).toContain('rejects the Host');
    expect(report.exitCode).toBe(1);
  });

  it('FAILs Config and WARNs downstream config-dependent checks when the config is invalid', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => {
          throw new CommerceError('CONFIG_INVALID', 'missing merchant');
        },
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const byName = Object.fromEntries(report.checks.map((c) => [c.name, c.status]));
    expect(byName['Config']).toBe('FAIL');
    expect(byName['Backend']).toBe('WARN');
    expect(byName['Protocols']).toBe('WARN');
    expect(byName['Storage']).toBe('WARN');
    expect(report.exitCode).toBe(1);
  });

  it('falls back to http://localhost:8080 when config is invalid and no --gateway is given', async () => {
    let requestedUrl: string | undefined;
    const fetchImpl = createFakeFetch({
      'http://localhost:8080/health': () => {
        requestedUrl = 'http://localhost:8080/health';
        return jsonResponse({ status: 'ok' });
      },
      'http://localhost:8080/ready': () => jsonResponse({ status: 'ready' }),
    });
    await runDoctor(
      {},
      {
        fetchImpl,
        loadConfig: async () => {
          throw new Error('bad config');
        },
        createStore: () => makeFakeReceiptStore(),
      },
    );
    expect(requestedUrl).toBe('http://localhost:8080/health');
  });

  it('WARNs when the configured asset is still the init placeholder', async () => {
    // The live cross-check alone would pass the placeholder (see the
    // placeholder branch of the Payments check in doctor/payments.ts)
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () =>
          makeGatewayConfig({
            payments: {
              x402: { ...X402_CONFIG, asset: '0x000000000000000000000000000000000000dEaD' },
            },
          }),
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    expect(payments?.status).toBe('WARN');
    expect(payments?.detail).toContain('placeholder');
    expect(report.exitCode).toBe(0); // a warning, not a failure: nothing is unsafe
  });

  it('FAILs Payments when the gateway positively reports x402 disabled', async () => {
    // Gateway down and a malformed document cannot be judged, but the gateway
    // *saying* x402 is off was verified, and it disagrees: local config against
    // a stale gateway is the mismatch this cross-check exists for
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/.well-known/agent-commerce`]: () =>
            jsonResponse({
              merchant: { id: 'demo-merchant' },
              payments: { x402: { enabled: false } },
            }),
        }),
        loadConfig: async () => makeGatewayConfig({ payments: { x402: X402_CONFIG } }),
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    expect(payments?.status).toBe('FAIL');
    expect(payments?.detail).toContain('reports x402 disabled');
  });

  it('control: a genuinely unverifiable gateway is still INFO, not FAIL', async () => {
    // A doctor that fails on what it cannot check is as untrustworthy as one
    // that passes on what it never checked. Absent `enabled` is "cannot tell".
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/.well-known/agent-commerce`]: () =>
            jsonResponse({ merchant: { id: 'demo-merchant' }, payments: { x402: {} } }),
        }),
        loadConfig: async () => makeGatewayConfig({ payments: { x402: X402_CONFIG } }),
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    expect(payments?.status).toBe('INFO');
    expect(payments?.detail).toContain('could not be verified');
  });

  it('probes an illegal {param} at the URL the runtime builds, not the one the operator meant', async () => {
    // Doctor must leave `{report id}` literal, as the runtime does (see
    // substitutePathParams in doctor/index.ts)
    const probed: string[] = [];
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: createFakeFetch({
          [`${GATEWAY}/health`]: () => jsonResponse({ status: 'ok' }),
          [`${GATEWAY}/ready`]: () => jsonResponse({ status: 'ready' }),
          [`${GATEWAY}/.well-known/agent-commerce`]: () => jsonResponse({}),
          // The URL the operator *meant*. Registering it is the point: if
          // doctor still substituted an unrecognized token it would hit this
          // and PASS.
          'http://localhost:3000/api/report/demo-check': () => {
            probed.push('substituted');
            return jsonResponse({ ok: true });
          },
        }),
        loadConfig: async () =>
          makeGatewayConfig({
            resources: [
              makeResource({
                id: 'report',
                handler: {
                  type: 'http',
                  method: 'GET',
                  // Not a legal parameter under the canonical grammar
                  url: 'http://localhost:3000/api/report/{report id}',
                },
              }),
            ],
          }),
      },
    );
    expect(probed).toEqual([]);
    expect(report.checks.find((c) => c.name === 'Backend')?.status).not.toBe('PASS');
  });

  it('control: a legal kebab {param} IS substituted, so ordinary REST still probes cleanly', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: createFakeFetch({
          [`${GATEWAY}/health`]: () => jsonResponse({ status: 'ok' }),
          [`${GATEWAY}/ready`]: () => jsonResponse({ status: 'ready' }),
          [`${GATEWAY}/.well-known/agent-commerce`]: () => jsonResponse({}),
          'http://localhost:3000/api/report/demo-check': () => jsonResponse({ ok: true }),
        }),
        loadConfig: async () =>
          makeGatewayConfig({
            resources: [
              makeResource({
                id: 'report',
                handler: {
                  type: 'http',
                  method: 'GET',
                  url: 'http://localhost:3000/api/report/{report-id}',
                },
              }),
            ],
          }),
      },
    );
    expect(report.checks.find((c) => c.name === 'Backend')?.status).toBe('PASS');
  });

  it('WARNs Backend when only some resources are reachable', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: createFakeFetch({
          [`${GATEWAY}/health`]: () => jsonResponse({ status: 'ok' }),
          [`${GATEWAY}/ready`]: () => jsonResponse({ status: 'ready' }),
          [`${GATEWAY}/.well-known/agent-commerce`]: () => jsonResponse({}),
          // Any HTTP answer, an error status included, shows the host is reachable
          'http://localhost:3000/api/report': () => jsonResponse({ error: 'not found' }, 404),
          // weather's URL (.../weather/demo-check) is deliberately NOT registered
        }),
        loadConfig: async () =>
          makeGatewayConfig({
            resources: [
              makeResource({
                id: 'weather',
                handler: {
                  type: 'http',
                  method: 'GET',
                  url: 'http://localhost:3000/api/weather/{city}',
                },
              }),
              makeResource({
                id: 'report',
                handler: { type: 'http', method: 'GET', url: 'http://localhost:3000/api/report' },
              }),
            ],
          }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const backend = report.checks.find((c) => c.name === 'Backend');
    expect(backend?.status).toBe('WARN');
    expect(backend?.detail).toContain('1/2');
  });

  it('reports Backend as INFO when there are no resources configured', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig({ resources: [] }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const backend = report.checks.find((c) => c.name === 'Backend');
    expect(backend?.status).toBe('INFO');
  });

  it('reports Payments and Payments (MPP) as INFO when neither rail is configured', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig({ payments: {} }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    const mpp = report.checks.find((c) => c.name === 'Payments (MPP)');
    expect(payments?.status).toBe('INFO');
    expect(mpp).toMatchObject({ status: 'INFO', detail: 'MPP not configured' });
  });

  describe('Payments (MPP)', () => {
    const MPP_CONFIG = {
      enabled: true,
      network: 'eip155:84532' as const,
      rpcUrl: 'https://sepolia.example/v2/RPC-KEY',
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      assetName: 'USDC',
      assetVersion: '2',
      recipient: '0x1111111111111111111111111111111111111111',
      realm: 'api.example.com',
      challengeSecret: 'CHALLENGE-SECRET-'.padEnd(32, 'x'),
      facilitator: {
        mode: 'remote' as const,
        url: 'https://facilitator.example/tenant',
        auth: { type: 'bearer' as const, token: 'FACILITATOR-TOKEN' },
      },
    };
    const liveMpp = (overrides: Record<string, unknown> = {}) => ({
      merchant: { id: 'demo-merchant' },
      payments: {
        mpp: {
          enabled: true,
          network: 'eip155:84532',
          asset: MPP_CONFIG.asset,
          recipient: MPP_CONFIG.recipient,
          ...overrides,
        },
      },
    });
    const mppCheck = async (live: Record<string, unknown>) => {
      const report = await runDoctor(
        { gatewayUrl: GATEWAY },
        {
          fetchImpl: healthyFetch({
            [`${GATEWAY}/.well-known/agent-commerce`]: () => jsonResponse(live),
          }),
          loadConfig: async () => makeGatewayConfig({ payments: { mpp: MPP_CONFIG } }),
          createStore: () => makeFakeReceiptStore(),
        },
      );
      return report.checks.find((c) => c.name === 'Payments (MPP)');
    };

    it('passes on matching config while masking the recipient', async () => {
      const check = await mppCheck(liveMpp());
      expect(check?.status).toBe('PASS');
      expect(check?.detail).toMatch(/charge\/evm\/authorization/);
      expect(check?.detail).toContain('TESTNET on Base Sepolia (eip155:84532)');
      expect(check?.detail).toContain('facilitator=remote (auth=bearer)');
      expect(check?.detail).toMatch(/draft-httpauth-payment-01@806fdb8/);
      expect(check?.detail).toMatch(/mppx 0\.23\.5/);
      expect(check?.detail).not.toContain(MPP_CONFIG.recipient);
    });

    it('never prints a credential or an RPC URL of either rail, in text or JSON', async () => {
      const report = await runDoctor(
        { gatewayUrl: GATEWAY },
        {
          fetchImpl: healthyFetch(),
          loadConfig: async () =>
            makeGatewayConfig({
              server: {
                port: 8080,
                host: '0.0.0.0',
                allowedOrigins: [],
                adminToken: 'ADMIN-TOKEN-0123456789',
              },
              payments: {
                x402: {
                  ...X402_CONFIG,
                  rpcUrl: 'https://rpc.example/v2/X402-RPC-KEY',
                  payTo: MPP_CONFIG.recipient,
                  facilitator: {
                    mode: 'remote',
                    url: 'https://facilitator.example/x402-tenant',
                    auth: { type: 'bearer', token: 'X402-BEARER-TOKEN' },
                  },
                },
                mpp: MPP_CONFIG,
              },
            }),
          createStore: () => makeFakeReceiptStore(),
        },
      );
      const text = createCapturingIo();
      printDoctorReport(report, text, false);
      const json = createCapturingIo();
      printDoctorReport(report, json, true);
      const printed = [...text.out, ...json.out].join('\n');

      // Both rails were described, so their settings reached the output path
      expect(printed).toContain('x402 v2 (scheme=exact) enabled');
      expect(printed).toContain('MPP charge/evm/authorization enabled');
      // Neither rail sets a flow: x402 defaults to authorization, MPP to upfront
      expect(printed).toMatch(/x402 v2 \(scheme=exact\) enabled - [^\n]*paymentFlow=authorization/);
      expect(printed).toMatch(/MPP charge\/evm\/authorization enabled - [^\n]*paymentFlow=upfront/);
      for (const secret of [
        'ADMIN-TOKEN',
        'RPC-KEY',
        'tenant',
        'X402-BEARER-TOKEN',
        'FACILITATOR-TOKEN',
        'CHALLENGE-SECRET',
      ]) {
        expect(printed).not.toContain(secret);
      }
    });

    it('fails when the running gateway pays another recipient', async () => {
      const check = await mppCheck(
        liveMpp({ recipient: '0x2222222222222222222222222222222222222222' }),
      );
      expect(check?.status).toBe('FAIL');
      expect(check?.detail).toMatch(/^recipient: gateway is using 0x2222/);
    });

    it('fails when the running gateway reports MPP disabled', async () => {
      expect((await mppCheck(liveMpp({ enabled: false })))?.status).toBe('FAIL');
    });

    const railsCheck = async (
      enabled: { x402: boolean; mpp: boolean },
      resources: CommerceResource[],
    ) => {
      const report = await runDoctor(
        { gatewayUrl: GATEWAY },
        {
          fetchImpl: healthyFetch(),
          loadConfig: async () =>
            makeGatewayConfig({
              resources,
              payments: {
                x402: { ...X402_CONFIG, enabled: enabled.x402 },
                mpp: { ...MPP_CONFIG, enabled: enabled.mpp },
              },
            }),
          createStore: () => makeFakeReceiptStore(),
        },
      );
      return report.checks.find((c) => c.name === 'Payments (rails)');
    };
    const paid = (id: string, ...paymentMethods: CommerceResource['paymentMethods'][number][]) =>
      makeResource({
        id,
        pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
        paymentMethods,
      });

    it('names the paid resources that offer both rails, without scoring them', async () => {
      const check = await railsCheck({ x402: true, mpp: true }, [
        paid('both', 'x402', 'mpp'),
        paid('reversed', 'mpp', 'x402'),
        paid('x402_only', 'x402'),
        paid('mpp_only', 'mpp'),
        { ...paid('free', 'x402', 'mpp'), pricing: { type: 'free' } },
      ]);

      expect(check).toEqual({
        name: 'Payments (rails)',
        status: 'INFO',
        detail: 'the buyer chooses between x402 and MPP for 2 resource(s): both, reversed',
      });
    });

    it.each([
      ['MPP is disabled', { x402: true, mpp: false }, [paid('both', 'x402', 'mpp')]],
      ['x402 is disabled', { x402: false, mpp: true }, [paid('both', 'x402', 'mpp')]],
      [
        'no resource lists both',
        { x402: true, mpp: true },
        [paid('x402_only', 'x402'), paid('mpp_only', 'mpp')],
      ],
    ])('says nothing about a choice of rails when %s', async (_label, enabled, resources) => {
      expect(await railsCheck(enabled, resources)).toBeUndefined();
    });

    const mppFlowCheck = async (
      overrides: Partial<{
        paymentFlow: 'upfront' | 'authorization';
        resourcePaymentFlows: Record<string, 'upfront' | 'authorization'>;
      }> = {},
    ) => {
      const report = await runDoctor(
        { gatewayUrl: GATEWAY },
        {
          fetchImpl: healthyFetch({
            [`${GATEWAY}/.well-known/agent-commerce`]: () => jsonResponse(liveMpp()),
          }),
          loadConfig: async () =>
            makeGatewayConfig({
              payments: { mpp: { ...MPP_CONFIG, ...overrides } },
            }),
          createStore: () => makeFakeReceiptStore(),
        },
      );
      return report.checks.find((c) => c.name === 'Payments (MPP flow)');
    };

    it('emits no flow warning for default or explicit upfront paymentFlow', async () => {
      expect(await mppFlowCheck()).toBeUndefined();
      expect(
        await mppFlowCheck({
          paymentFlow: 'upfront',
          resourcePaymentFlows: { report: 'upfront' },
        }),
      ).toBeUndefined();
    });

    it('warns when payments.mpp.paymentFlow is authorization', async () => {
      const check = await mppFlowCheck({ paymentFlow: 'authorization' });
      expect(check).toEqual({
        name: 'Payments (MPP flow)',
        status: 'WARN',
        detail:
          "payments.mpp.paymentFlow=authorization runs the backend before settlement, which departs from the charge intent's atomicity rule (draft-payment-intent-charge-00). MPP conformance evidence covers paymentFlow=upfront.",
      });
    });

    it('warns and names affected resources when resourcePaymentFlows uses authorization', async () => {
      const check = await mppFlowCheck({
        paymentFlow: 'upfront',
        resourcePaymentFlows: {
          zebra_report: 'authorization',
          alpha_report: 'authorization',
          upfront_report: 'upfront',
        },
      });
      expect(check).toEqual({
        name: 'Payments (MPP flow)',
        status: 'WARN',
        detail:
          "payments.mpp.resourcePaymentFlows (alpha_report, zebra_report) runs the backend before settlement, which departs from the charge intent's atomicity rule (draft-payment-intent-charge-00). MPP conformance evidence covers paymentFlow=upfront.",
      });
    });

    it('warns naming both rail and resource settings when both specify authorization', async () => {
      const check = await mppFlowCheck({
        paymentFlow: 'authorization',
        resourcePaymentFlows: { custom_report: 'authorization' },
      });
      expect(check?.status).toBe('WARN');
      expect(check?.detail).toContain(
        'payments.mpp.paymentFlow=authorization and payments.mpp.resourcePaymentFlows (custom_report)',
      );
    });
  });

  describe('Deployment mode', () => {
    const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
    const MERCHANT = '0x1111111111111111111111111111111111111111';
    const remote = (auth: { type: 'none' } | { type: 'bearer'; token: string }) => ({
      mode: 'remote' as const,
      url: 'https://facilitator.example',
      auth,
    });
    const mainnetX402 = (auth: Parameters<typeof remote>[0]) => ({
      ...X402_CONFIG,
      network: 'eip155:8453',
      asset: USDC,
      assetName: 'USD Coin',
      payTo: MERCHANT,
      allowMainnet: true,
      facilitator: remote(auth),
    });
    const mainnetMpp = (auth: Parameters<typeof remote>[0]) => ({
      enabled: true,
      network: 'eip155:8453' as const,
      rpcUrl: 'https://base.example',
      asset: USDC,
      assetName: 'USD Coin',
      assetVersion: '2',
      recipient: MERCHANT,
      realm: 'api.example.com',
      challengeSecret: 'x'.repeat(32),
      allowMainnet: true,
      facilitator: remote(auth),
    });
    const checksFor = async (payments: Record<string, unknown>, prefix = 'Mainnet safety') => {
      const report = await runDoctor(
        { gatewayUrl: GATEWAY },
        {
          fetchImpl: healthyFetch(),
          loadConfig: async () => makeGatewayConfig({ payments } as Partial<GatewayConfig>),
          createStore: () => makeFakeReceiptStore(),
        },
      );
      return report.checks.filter((c) => c.name.startsWith(prefix));
    };
    const testnet = { network: 'eip155:84532', allowMainnet: false };

    // The network decides which environment the report names
    it.each([
      [
        'the local chain',
        X402_CONFIG,
        'LOCAL dev chain (eip155:31337), destination=0xf39F…2266, facilitator=local (in-process)',
      ],
      [
        'a remote facilitator on Base Sepolia',
        { ...mainnetX402({ type: 'bearer', token: 'T' }), ...testnet },
        'TESTNET on Base Sepolia (eip155:84532), destination=0x1111…1111, facilitator=remote (auth=bearer)',
      ],
      [
        'a remote facilitator on 8453',
        mainnetX402({ type: 'bearer', token: 'T' }),
        'LIVE MAINNET MODE - REAL FUNDS on Base (eip155:8453), destination=0x1111…1111, facilitator=remote (auth=bearer)',
      ],
    ])('names where x402 settles with %s', async (_label, x402, where) => {
      const [payments] = await checksFor({ x402 }, 'Payments');
      expect(payments?.detail).toContain(`x402 v2 (scheme=exact) enabled - ${where}`);
      expect(payments?.detail).toContain('paymentFlow=authorization');
    });

    it('names an upfront payment flow and counts resource overrides', async () => {
      const [payments] = await checksFor(
        {
          x402: {
            ...mainnetX402({ type: 'bearer', token: 'T' }),
            paymentFlow: 'upfront',
            resourcePaymentFlows: { report: 'authorization' },
          },
        },
        'Payments',
      );
      expect(payments?.detail).toContain('paymentFlow=upfront (1 resource override)');
    });

    const X402_MAINNET_ASSET_RULE =
      "each network's USDC, or another EVM token with its own metadata";

    it('reports x402 on mainnet, and WARNs for an unauthenticated facilitator', async () => {
      const [withCredential] = await checksFor({
        x402: mainnetX402({ type: 'bearer', token: 'T' }),
      });
      expect(withCredential).toMatchObject({ name: 'Mainnet safety', status: 'INFO' });
      expect(withCredential?.detail).toMatch(/non-development payTo/);
      const [anonymous] = await checksFor({ x402: mainnetX402({ type: 'none' }) });
      expect(anonymous).toMatchObject({ name: 'Mainnet safety', status: 'WARN' });
      expect(anonymous?.detail).toMatch(/anonymous-access limits apply/);
      // Do not report USDC-only when x402 config accepts other EVM tokens
      for (const check of [withCredential, anonymous]) {
        expect(check?.detail).toContain(X402_MAINNET_ASSET_RULE);
        expect(check?.detail).not.toMatch(/canonical asset/);
      }
    });

    it('reports MPP on mainnet the same way, naming its recipient', async () => {
      const [withCredential] = await checksFor({
        mpp: mainnetMpp({ type: 'bearer', token: 'T' }),
      });
      expect(withCredential).toMatchObject({ name: 'Mainnet safety (MPP)', status: 'INFO' });
      expect(withCredential?.detail).toMatch(/non-development recipient/);
      const [anonymous] = await checksFor({ mpp: mainnetMpp({ type: 'none' }) });
      expect(anonymous).toMatchObject({ name: 'Mainnet safety (MPP)', status: 'WARN' });
      for (const check of [withCredential, anonymous]) {
        expect(check?.detail).toContain('the canonical asset');
        expect(check?.detail).not.toContain(X402_MAINNET_ASSET_RULE);
      }
    });

    it('stays silent on the local chain and on a testnet', async () => {
      expect(await checksFor({ x402: X402_CONFIG })).toEqual([]);
      expect(
        await checksFor({
          x402: { ...mainnetX402({ type: 'none' }), ...testnet },
          mpp: { ...mainnetMpp({ type: 'none' }), ...testnet },
        }),
      ).toEqual([]);
    });
  });

  it('reports Payments as PASS with a masked destination when x402 is enabled and matches the gateway', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/.well-known/agent-commerce`]: () => jsonResponse(wellKnownBody()),
        }),
        loadConfig: async () => makeGatewayConfig({ payments: { x402: X402_CONFIG } }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    expect(payments?.status).toBe('PASS');
    expect(payments?.detail).toContain('0xf39F…2266');
    expect(JSON.stringify(report)).not.toContain(X402_CONFIG.facilitator.signerPrivateKey);
  });

  // Without this check doctor would pass while the gateway uses one MockUSDC
  // address and local config resolves to another
  it('FAILs Payments, naming both values, when the gateway is using a different asset than local config resolves to', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/.well-known/agent-commerce`]: () =>
            jsonResponse(wellKnownBody({ asset: '0x1111111111111111111111111111111111111111' })),
        }),
        loadConfig: async () => makeGatewayConfig({ payments: { x402: X402_CONFIG } }),
        createStore: () => makeFakeReceiptStore(),
        hasChainDeployScript: () => true,
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    expect(payments?.status).toBe('FAIL');
    expect(payments?.detail).toContain('0x1111111111111111111111111111111111111111');
    expect(payments?.detail).toContain(X402_CONFIG.asset);
    expect(payments?.detail).toContain('chain:deploy');
    expect(report.exitCode).toBe(1);
  });

  it('advises only a restart for that mismatch outside a repository clone', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/.well-known/agent-commerce`]: () =>
            jsonResponse(wellKnownBody({ asset: '0x1111111111111111111111111111111111111111' })),
        }),
        loadConfig: async () => makeGatewayConfig({ payments: { x402: X402_CONFIG } }),
        createStore: () => makeFakeReceiptStore(),
        hasChainDeployScript: () => false,
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    expect(payments?.status).toBe('FAIL');
    expect(payments?.detail).toMatch(/restart it$/);
  });

  it('FAILs Payments when the gateway is using a different network than local config resolves to', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/.well-known/agent-commerce`]: () =>
            jsonResponse(wellKnownBody({ network: 'base' })),
        }),
        loadConfig: async () => makeGatewayConfig({ payments: { x402: X402_CONFIG } }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    expect(payments?.status).toBe('FAIL');
    expect(payments?.detail).toContain('eip155:31337');
    expect(payments?.detail).toContain('"base"');
  });

  it('FAILs Payments when the gateway is using a different payTo than local config resolves to', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/.well-known/agent-commerce`]: () =>
            jsonResponse(wellKnownBody({ payTo: '0x2222222222222222222222222222222222222222' })),
        }),
        loadConfig: async () => makeGatewayConfig({ payments: { x402: X402_CONFIG } }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    expect(payments?.status).toBe('FAIL');
    expect(payments?.detail).toContain('0x2222222222222222222222222222222222222222');
  });

  it('does not FAIL on an address casing difference alone (checksum-insensitive)', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/.well-known/agent-commerce`]: () =>
            jsonResponse(
              wellKnownBody({ asset: X402_CONFIG.asset.toUpperCase().replace('0X', '0x') }),
            ),
        }),
        loadConfig: async () => makeGatewayConfig({ payments: { x402: X402_CONFIG } }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    expect(payments?.status).toBe('PASS');
  });

  it('reports Payments as INFO (not FAIL) when x402 is configured but the gateway is unreachable', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: createFakeFetch({}), // every URL rejects: gateway unreachable
        loadConfig: async () => makeGatewayConfig({ payments: { x402: X402_CONFIG } }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const payments = report.checks.find((c) => c.name === 'Payments');
    expect(payments?.status).toBe('INFO');
  });

  it('FAILs Storage when the receipt store reports a fail health status', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () =>
          makeFakeReceiptStore({
            health: async () => ({
              status: 'fail',
              detail: 'schema mismatch',
              checkedAt: '2026-01-01T00:00:00.000Z',
            }),
          }),
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.status).toBe('FAIL');
    expect(report.exitCode).toBe(1);
  });

  it('FAILs Storage when opening the store throws', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () => {
          throw new Error('disk full');
        },
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.status).toBe('FAIL');
    expect(storage?.detail).toContain('disk full');
  });
});

describe('runDoctor: several x402 options', () => {
  const OPTIONS = [
    {
      network: 'eip155:84532',
      rpcUrl: 'https://sepolia.example',
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      assetName: 'USDC',
      assetVersion: '2',
      assetDecimals: 6,
      payTo: '0x1111111111111111111111111111111111111111',
    },
    {
      network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
      rpcUrl: 'https://devnet.example',
      asset: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
      assetDecimals: 6,
      payTo: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
    },
    {
      network: 'near:testnet',
      rpcUrl: 'https://near.example',
      asset: '3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af',
      assetDecimals: 6,
      payTo: 'merchant.testnet',
    },
  ];
  const config = (x402: Record<string, unknown> = {}) =>
    makeGatewayConfig({
      payments: {
        x402: {
          ...X402_CONFIG,
          ...(OPTIONS[0] as (typeof OPTIONS)[0]),
          facilitator: {
            mode: 'remote',
            url: 'https://facilitator.example',
            auth: { type: 'none' },
          },
          paymentFlow: 'authorization',
          options: OPTIONS,
          ...x402,
        },
      },
    } as Partial<GatewayConfig>);
  // The live document as the gateway publishes it: the first offer, then all of them
  const live = (
    options: readonly Record<string, unknown>[],
    x402: Record<string, unknown> = {},
  ) => ({
    merchant: { id: 'demo-merchant' },
    payments: {
      x402: {
        enabled: true,
        ...(options[0] ?? {}),
        paymentFlow: 'authorization',
        options,
        ...x402,
      },
    },
  });
  const publicTerms = OPTIONS.map(({ rpcUrl: _rpcUrl, ...terms }) => terms);
  const paymentsCheck = async (body: unknown, gatewayConfig = config()) => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch({
          [`${GATEWAY}/.well-known/agent-commerce`]: () => jsonResponse(body),
        }),
        loadConfig: async () => gatewayConfig,
        createStore: () => makeFakeReceiptStore(),
      },
    );
    return report.checks.find((c) => c.name === 'Payments');
  };

  it('passes when every live option matches, naming each network', async () => {
    const check = await paymentsCheck(live(publicTerms));
    expect(check?.status).toBe('PASS');
    expect(check?.detail).toContain('3 options');
    expect(check?.detail).toContain('Base Sepolia (eip155:84532)');
    expect(check?.detail).toContain('Solana Devnet (solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1)');
    expect(check?.detail).toContain('NEAR Testnet (near:testnet)');
  });

  it('compares Solana addresses exactly, unlike EVM ones', async () => {
    const changed = publicTerms.map((terms, index) =>
      index === 1 ? { ...terms, payTo: terms.payTo.toLowerCase() } : terms,
    );
    const check = await paymentsCheck(live(changed));
    expect(check?.status).toBe('FAIL');
    expect(check?.detail).toMatch(/^option 1 payTo: gateway is using 9wzdx/);

    const evmCase = publicTerms.map((terms, index) =>
      index === 0 ? { ...terms, asset: terms.asset.toLowerCase() } : terms,
    );
    expect((await paymentsCheck(live(evmCase)))?.status).toBe('PASS');
  });

  it('fails when the gateway offers a different set of options', async () => {
    const check = await paymentsCheck(live(publicTerms.slice(0, 2)));
    expect(check?.status).toBe('FAIL');
    expect(check?.detail).toMatch(
      /^options: gateway is using 2 offer\(s\) but local config resolves to 3/,
    );
  });

  it('fails on a different payment flow or per-resource override', async () => {
    const flow = await paymentsCheck(live(publicTerms, { paymentFlow: 'upfront' }));
    expect(flow?.detail).toMatch(/^paymentFlow: gateway is using upfront/);

    const override = await paymentsCheck(
      live(publicTerms, { resourcePaymentFlows: { report: 'upfront' } }),
    );
    expect(override?.status).toBe('FAIL');
    expect(override?.detail).toMatch(
      /^resourcePaymentFlows: gateway is using report=upfront but local config resolves to none/,
    );
  });

  it('names every network in the mainnet safety check', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () =>
          config({
            network: 'eip155:8453',
            allowMainnet: true,
            options: [
              { ...OPTIONS[0], network: 'eip155:8453' },
              { ...OPTIONS[1], network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' },
            ],
          }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const safety = report.checks.find((c) => c.name === 'Mainnet safety');
    expect(safety?.detail).toContain('Base (eip155:8453)');
    expect(safety?.detail).toContain('Solana (solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp)');
  });

  // The report's own offers: the NEAR option alone
  const OWN = { report: [OPTIONS[2]] };
  const ownTerms = { report: [publicTerms[2]] };

  it("compares each resource's own offers, and names the resource in a mismatch", async () => {
    const withOwn = config({ resourceOptions: OWN });
    const matching = await paymentsCheck(live(publicTerms, { resourceOptions: ownTerms }), withOwn);
    expect(matching?.status).toBe('PASS');
    expect(matching?.detail).toContain('1 resource with its own offers');

    const missing = await paymentsCheck(live(publicTerms), withOwn);
    expect(missing?.status).toBe('FAIL');
    expect(missing?.detail).toMatch(
      /^resources\.report\.x402\.accepts: gateway is using 0 offer\(s\) but local config resolves to 1/,
    );

    const other = await paymentsCheck(
      live(publicTerms, { resourceOptions: { report: [publicTerms[1]] } }),
      withOwn,
    );
    expect(other?.detail).toMatch(/^resources\.report\.x402\.accepts\[0\] network/);
  });

  it('reports each published offer health, once per offer', async () => {
    const offersCheck = async (statuses: readonly (string | undefined)[]) => {
      const terms = publicTerms.map((t, index) =>
        statuses[index] !== undefined ? { ...t, status: statuses[index] } : t,
      );
      const report = await runDoctor(
        { gatewayUrl: GATEWAY },
        {
          fetchImpl: healthyFetch({
            [`${GATEWAY}/.well-known/agent-commerce`]: () =>
              jsonResponse(live(terms, { resourceOptions: { report: [terms[2]] } })),
          }),
          loadConfig: async () => config({ resourceOptions: OWN }),
          createStore: () => makeFakeReceiptStore(),
        },
      );
      return report.checks.find((c) => c.name === 'Payments (offers)');
    };

    expect(await offersCheck([undefined, undefined, undefined])).toBeUndefined();
    expect(await offersCheck(['pass', 'pass', 'pass'])).toMatchObject({
      status: 'PASS',
      detail: '3 offer(s) pass their health checks',
    });
    const failing = await offersCheck(['pass', 'fail', 'warn']);
    expect(failing?.status).toBe('FAIL');
    expect(failing?.detail).toMatch(
      /^failing: Solana Devnet \(solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1\) .+; degraded: NEAR Testnet \(near:testnet\) [^;]+\. The gateway logs/,
    );
  });
});

describe('runDoctor: ERC-8409 quotes', () => {
  // Test-only key, never funded; ISSUER was checked with Foundry's `cast wallet address`
  const QUOTE_KEY = `0x${'33'.repeat(32)}`;
  const ISSUER = '0x5CbDd86a2FA8Dc4bDdd8a8f69dBa48572EeC07FB';
  const QUOTE = {
    issuer: ISSUER,
    requestScheme: 'agent-commerce/request/v1',
    extension: 'erc-8409',
    status: 'experimental',
  };
  const withQuote = (quote: unknown) => {
    const body = wellKnownBody();
    return { ...body, payments: { x402: { ...body.payments.x402, quote } } };
  };
  const doctor = async (
    key: string | undefined,
    body?: unknown,
    loadViemAccounts?: () => Promise<never>,
  ) =>
    runDoctor(
      { gatewayUrl: GATEWAY },
      {
        // No body: the gateway is unreachable
        fetchImpl:
          body === undefined
            ? createFakeFetch({})
            : healthyFetch({ [`${GATEWAY}/.well-known/agent-commerce`]: () => jsonResponse(body) }),
        loadConfig: async () =>
          makeGatewayConfig({
            payments: {
              x402: {
                ...X402_CONFIG,
                ...(key !== undefined ? { quote: { signerPrivateKey: key } } : {}),
              },
            },
          }),
        createStore: () => makeFakeReceiptStore(),
        ...(loadViemAccounts !== undefined ? { loadViemAccounts } : {}),
      },
    );
  const quoteCheck = async (...args: Parameters<typeof doctor>) =>
    (await doctor(...args)).checks.find((c) => c.name === 'Payments (quotes)');

  it("passes when the gateway's issuer is the local key's address, naming it masked", async () => {
    const report = await doctor(QUOTE_KEY, withQuote(QUOTE));

    expect(report.checks.find((c) => c.name === 'Payments (quotes)')).toEqual({
      name: 'Payments (quotes)',
      status: 'PASS',
      detail:
        'ERC-8409 quotes (experimental) - issuer=0x5CbD…07FB, requestScheme=agent-commerce/request/v1, extension=erc-8409',
    });
    expect(JSON.stringify(report)).not.toContain(QUOTE_KEY.slice(2));
  });

  it('compares the issuers without regard to case', async () => {
    const check = await quoteCheck(
      QUOTE_KEY,
      withQuote({ ...QUOTE, issuer: ISSUER.toLowerCase() }),
    );
    expect(check?.status).toBe('PASS');
  });

  it('fails when the gateway signs with another key, as after a rotation without a restart', async () => {
    const other = '0x5555555555555555555555555555555555555555';
    const check = await quoteCheck(QUOTE_KEY, withQuote({ ...QUOTE, issuer: other }));
    expect(check?.status).toBe('FAIL');
    expect(check?.detail).toContain(
      'signs ERC-8409 quotes as 0x5555…5555, but quote.signerPrivateKey belongs to 0x5CbD…07FB',
    );
    expect(check?.detail).toContain('restart it');
  });

  it.each([
    ['the gateway is unreachable', undefined],
    ['the gateway publishes an issuer', withQuote(QUOTE)],
  ])('fails on a key start would refuse, without echoing it, when %s', async (_label, body) => {
    const key = '0xnot-a-private-key';
    const report = await doctor(key, body);
    expect(report.checks.find((c) => c.name === 'Payments (quotes)')).toEqual({
      name: 'Payments (quotes)',
      status: 'FAIL',
      detail:
        'quote.signerPrivateKey is not a valid private key (expected "0x" followed by 64 hex characters), so start refuses it',
    });
    expect(JSON.stringify(report)).not.toContain('not-a-private-key');
  });

  it("passes on the gateway's issuer alone, and says so, when viem cannot be loaded", async () => {
    const missing = async () => {
      throw new Error("Cannot find package 'viem'");
    };
    const check = await quoteCheck(QUOTE_KEY, withQuote(QUOTE), missing);
    expect(check).toEqual({
      name: 'Payments (quotes)',
      status: 'PASS',
      detail:
        'ERC-8409 quotes (experimental) - issuer=0x5CbD…07FB as the gateway publishes it (viem could not be loaded to check it against the local key), requestScheme=agent-commerce/request/v1, extension=erc-8409',
    });
  });

  it('fails when local config enables quotes and the gateway publishes no issuer', async () => {
    const check = await quoteCheck(QUOTE_KEY, wellKnownBody());
    expect(check?.status).toBe('FAIL');
    expect(check?.detail).toContain(`the gateway at ${GATEWAY} publishes no quote issuer`);
    expect(check?.detail).toContain('restart it');
  });

  it('fails when the gateway signs quotes that local config does not enable', async () => {
    const check = await quoteCheck(undefined, withQuote(QUOTE));
    expect(check?.status).toBe('FAIL');
    expect(check?.detail).toContain('signs ERC-8409 quotes as 0x5CbD…07FB');
  });

  it('adds no check while quotes are off on both sides', async () => {
    expect(await quoteCheck(undefined, wellKnownBody())).toBeUndefined();
    expect(await quoteCheck(undefined)).toBeUndefined();
  });

  // Only a gateway that gave no answer marks the result; a document that
  // answered without a readable issuer is a finding
  it.each([
    ['the gateway is unreachable', undefined, { undetermined: 'unreachable' }],
    ['the gateway reports x402 disabled', wellKnownBody({ enabled: false }), {}],
    ['the quote block is not an object', withQuote('erc-8409'), {}],
    ['the issuer is missing', withQuote({ ...QUOTE, issuer: undefined }), {}],
  ])("reports INFO with the local key's issuer when %s", async (_label, body, mark) => {
    expect(await quoteCheck(QUOTE_KEY, body)).toEqual({
      name: 'Payments (quotes)',
      status: 'INFO',
      detail:
        "ERC-8409 quotes enabled (experimental), issuer=0x5CbD…07FB from the local key; the gateway's issuer could not be read",
      ...mark,
    });
  });
});

describe('printDoctorReport', () => {
  it('emits machine-readable JSON with --json', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const io = createCapturingIo();
    printDoctorReport(report, io, true);
    expect(io.out).toHaveLength(1);
    const parsed = JSON.parse(io.out[0] ?? '{}');
    expect(parsed).toEqual(report);
  });

  it('prints one line per check with its status, name and detail, then the score', () => {
    const io = createCapturingIo();
    printDoctorReport(
      {
        checks: [
          { name: 'A', status: 'PASS', detail: 'ok' },
          { name: 'B', status: 'WARN', detail: 'meh' },
          { name: 'C', status: 'FAIL', detail: 'bad' },
          { name: 'D', status: 'INFO', detail: 'fyi' },
        ],
        score: { passed: 1, total: 3 },
        exitCode: 1,
      },
      io,
      false,
    );
    // Colors depend on the terminal, so compare the plain text
    expect(io.out.map((line) => stripVTControlCharacters(line))).toEqual([
      `PASS  ${'A'.padEnd(20)} ok`,
      `WARN  ${'B'.padEnd(20)} meh`,
      `FAIL  ${'C'.padEnd(20)} bad`,
      `INFO  ${'D'.padEnd(20)} fyi`,
      '',
      'Score: 1/3 checks passed',
    ]);
  });
});

describe('runDoctor: additional derivation and error-recovery branches', () => {
  // A wildcard bind address is probed on loopback, and an IPv6 host is bracketed
  it.each([
    ['0.0.0.0', 'http://127.0.0.1:9090'],
    ['::', 'http://[::1]:9090'],
    ['::1', 'http://[::1]:9090'],
    ['gateway.internal', 'http://gateway.internal:9090'],
  ])(
    'derives the gateway URL from config.server.host %s when no --gateway is given',
    async (host, base) => {
      const report = await runDoctor(
        {},
        {
          fetchImpl: createFakeFetch({
            [`${base}/health`]: () => jsonResponse({ status: 'ok' }),
            [`${base}/ready`]: () => jsonResponse({ status: 'ready' }),
          }),
          loadConfig: async () =>
            makeGatewayConfig({ server: { port: 9090, host, allowedOrigins: [] } }),
          createStore: () => makeFakeReceiptStore(),
        },
      );
      expect(report.checks.find((c) => c.name === 'Gateway')).toMatchObject({
        status: 'PASS',
        detail: `healthy and ready at ${base}`,
      });
    },
  );

  it('strips a trailing slash from an explicit --gateway URL', async () => {
    let requestedUrl: string | undefined;
    const fetchImpl = createFakeFetch({
      'http://example.test/health': () => {
        requestedUrl = 'http://example.test/health';
        return jsonResponse({ status: 'ok' });
      },
      'http://example.test/ready': () => jsonResponse({ status: 'ready' }),
    });
    await runDoctor(
      { gatewayUrl: 'http://example.test/' },
      {
        fetchImpl,
        loadConfig: async () => makeGatewayConfig(),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    expect(requestedUrl).toBe('http://example.test/health');
  });

  it('FAILs Config with a stringified detail when a non-Error value is thrown', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => {
          throw 'a plain string failure';
        },
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const config = report.checks.find((c) => c.name === 'Config');
    expect(config?.status).toBe('FAIL');
    expect(config?.detail).toBe('a plain string failure');
  });

  it('FAILs Gateway with an HTTP-status detail (not a network error) when /health responds non-2xx', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: createFakeFetch({
          [`${GATEWAY}/health`]: () => jsonResponse({ error: 'internal' }, 500),
        }),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const gateway = report.checks.find((c) => c.name === 'Gateway');
    expect(gateway?.status).toBe('FAIL');
    expect(gateway?.detail).toContain('HTTP 500');
  });

  it('reports Protocols detail with mcp "off" and no mount path when mcp is disabled', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () =>
          makeGatewayConfig({
            protocols: {
              http: { enabled: true },
              mcp: { enabled: false, mountPath: '/mcp' },
              a2a: { enabled: false, mountPath: '/a2a' },
              acp: { enabled: false, mountPath: '/acp' },
            },
          }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const protocols = report.checks.find((c) => c.name === 'Protocols');
    expect(protocols?.detail).toBe('http=on mcp=off a2a=off acp=off');
  });

  it('reports Storage as WARN when the receipt store health check itself warns', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () =>
          makeFakeReceiptStore({
            health: async () => ({
              status: 'warn',
              detail: 'nearly full',
              checkedAt: '2026-01-01T00:00:00.000Z',
            }),
          }),
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.status).toBe('WARN');
    expect(report.exitCode).toBe(0); // WARN alone does not fail the overall exit code
  });

  it('still reports a receipt count of undefined-tolerant Storage PASS when countReceipts throws', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () =>
          makeFakeReceiptStore({
            countReceipts: async () => {
              throw new Error('countReceipts boom');
            },
          }),
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.status).toBe('PASS');
    expect(storage?.detail).not.toContain('receipts=');
  });

  // listReceipts clamps to the store's MAX_LIST_LIMIT (500), so a count taken
  // from it saturates. doctor must report the exact total.
  it('reports the exact receipt count via countReceipts, past what listReceipts would ever return', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () =>
          makeFakeReceiptStore({
            countReceipts: async () => 1200,
            listReceipts: async () => [], // deliberately not consulted for the count
          }),
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.detail).toContain('receipts=1200');
  });

  // A paid-but-undelivered purchase must be visible to an operator running
  // doctor, not just quietly logged
  it('reports "(M undelivered)" alongside the receipt count when M > 0', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () =>
          makeFakeReceiptStore({
            countReceipts: async () => 1200,
            countUndeliveredReceipts: async () => 7,
          }),
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.detail).toContain('receipts=1200 (7 undelivered)');
  });

  it('omits the undelivered parenthetical when M is 0, the common case', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () =>
          makeFakeReceiptStore({
            countReceipts: async () => 1200,
            countUndeliveredReceipts: async () => 0,
          }),
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.detail).toContain('receipts=1200');
    expect(storage?.detail).not.toContain('undelivered');
  });

  it('still reports the receipt count when countUndeliveredReceipts throws', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () =>
          makeFakeReceiptStore({
            countReceipts: async () => 1200,
            countUndeliveredReceipts: async () => {
              throw new Error('countUndeliveredReceipts boom');
            },
          }),
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.status).toBe('PASS');
    expect(storage?.detail).toContain('receipts=1200');
    expect(storage?.detail).not.toContain('undelivered');
  });

  // Receipt counts cannot reveal uncertain settlements
  it('reports payments with an unknown settlement outcome and where to list them', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () =>
          makeFakeReceiptStore({
            countReceipts: async () => 1200,
            countUncertainPaymentAttempts: async () => 3,
          }),
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.status).toBe('PASS');
    expect(storage?.detail).toContain(
      '3 payment(s) with unknown settlement outcome, see GET /api/transactions?unresolved=true or run agent-commerce reconcile',
    );
  });

  it.each([
    ['is 0', async () => 0],
    [
      'throws',
      async () => {
        throw new Error('countUncertainPaymentAttempts boom');
      },
    ],
  ])('omits the uncertain payments note when the count %s', async (_label, count) => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () =>
          makeFakeReceiptStore({
            countReceipts: async () => 1200,
            countUncertainPaymentAttempts: count,
          }),
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.status).toBe('PASS');
    expect(storage?.detail).toContain('receipts=1200');
    expect(storage?.detail).not.toContain('settlement outcome');
  });
});

describe('runDoctor: local chain manifest fill (docker vs. host env parity)', () => {
  it('passes the filled env to loadConfig and notes it in the Config check detail', async () => {
    let receivedEnv: NodeJS.ProcessEnv | undefined;
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async (options) => {
          receivedEnv = options?.env;
          return makeGatewayConfig({ payments: {} });
        },
        createStore: () => makeFakeReceiptStore(),
        fillEnvFromManifest: () => ({
          env: { X402_ASSET: '0xfilled' },
          filled: ['X402_ASSET'],
          manifestFound: true,
        }),
      },
    );
    const config = report.checks.find((c) => c.name === 'Config');
    expect(config?.status).toBe('PASS');
    expect(config?.detail).toContain('.deploy/local.json');
    expect(config?.detail).toContain('X402_ASSET');
    expect(receivedEnv?.['X402_ASSET']).toBe('0xfilled');
  });

  it('adds a "run npm run chain:deploy" hint to the FAIL detail in a repository clone when no manifest was found for a fillable variable', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => {
          throw new CommerceError(
            'CONFIG_INVALID',
            'Unresolved environment variable "${X402_ASSET}" referenced at config path "$.payments.x402.asset"',
            { details: { variable: 'X402_ASSET', path: '$.payments.x402.asset' } },
          );
        },
        createStore: () => makeFakeReceiptStore(),
        fillEnvFromManifest: () => ({ env: process.env, filled: [], manifestFound: false }),
        hasChainDeployScript: () => true,
      },
    );
    const config = report.checks.find((c) => c.name === 'Config');
    expect(config?.status).toBe('FAIL');
    expect(config?.detail).toContain('npm run chain:deploy');
  });

  it('points outside a repository clone to the environment instead', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => {
          throw new CommerceError(
            'CONFIG_INVALID',
            'Unresolved environment variable "${X402_ASSET}" referenced at config path "$.payments.x402.asset"',
            { details: { variable: 'X402_ASSET', path: '$.payments.x402.asset' } },
          );
        },
        createStore: () => makeFakeReceiptStore(),
        fillEnvFromManifest: () => ({ env: process.env, filled: [], manifestFound: false }),
        hasChainDeployScript: () => false,
      },
    );
    const config = report.checks.find((c) => c.name === 'Config');
    expect(config?.detail).toContain(
      'Hint: set X402_ASSET in the environment, or in a file passed with --env-file',
    );
    expect(config?.detail).not.toContain('chain:deploy');
  });

  it('does not add the hint when a manifest was found (a real config problem, not a missing deployment)', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => {
          throw new CommerceError(
            'CONFIG_INVALID',
            'Unresolved environment variable "${X402_ASSET}" referenced at config path "$.payments.x402.asset"',
            { details: { variable: 'X402_ASSET', path: '$.payments.x402.asset' } },
          );
        },
        createStore: () => makeFakeReceiptStore(),
        fillEnvFromManifest: () => ({ env: process.env, filled: [], manifestFound: true }),
      },
    );
    const config = report.checks.find((c) => c.name === 'Config');
    expect(config?.detail).not.toContain('npm run chain:deploy');
  });
});

describe('runDoctor: the Storage check does not create the store it checks', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-commerce-doctor-storage-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('WARNs on a store path that does not exist yet, and creates nothing on disk', async () => {
    const wrongPath = join(dir, 'does-not-exist', 'receipts.sqlite');
    expect(existsSync(wrongPath)).toBe(false);

    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        // No createStore override: the real src/storage/receipts factory must
        // never be called for a path that does not exist
        loadConfig: async () =>
          makeGatewayConfig({ storage: { receipts: { driver: 'sqlite', path: wrongPath } } }),
      },
    );

    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.status).toBe('WARN');
    expect(storage?.detail).toContain(wrongPath);
    expect(storage?.detail).toContain('created when the gateway starts');
    // The proof: no directory, no database file, no WAL file
    expect(existsSync(wrongPath)).toBe(false);
    expect(existsSync(join(dir, 'does-not-exist'))).toBe(false);
    expect(report.exitCode).toBe(0); // WARN, not FAIL
  });

  it('still opens, reports health and counts receipts when the store already exists on disk', async () => {
    const path = join(dir, 'receipts.sqlite');
    // Create it for real once, the way the gateway would on first start
    const { createSqliteReceiptStore } = await import('../../../src/storage/receipts');
    const seed = createSqliteReceiptStore({ path });
    await seed.init();
    await seed.close();
    expect(existsSync(path)).toBe(true);

    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () =>
          makeGatewayConfig({ storage: { receipts: { driver: 'sqlite', path } } }),
      },
    );

    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.status).toBe('PASS');
    expect(storage?.detail).toContain('receipts=0');
  });

  it('still works on:memory:, which never exists on disk by definition', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(), // default storage.receipts.path is ':memory:'
      },
    );
    const storage = report.checks.find((c) => c.name === 'Storage');
    expect(storage?.status).toBe('PASS');
  });
});

describe('runDoctor: A2A', () => {
  it('reports A2A as disabled by default', async () => {
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => makeGatewayConfig(),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    const a2a = report.checks.find((c) => c.name === 'A2A');
    expect(a2a?.status).toBe('INFO');
    expect(a2a?.detail).toBe('disabled');
    expect(report.checks.find((c) => c.name === 'A2A unsupported')).toBeUndefined();
  });

  it('reports the spec revision, negotiation version, binding, mount and card path', async () => {
    const base = makeGatewayConfig();
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => ({
          ...base,
          protocols: { ...base.protocols, a2a: { enabled: true, mountPath: '/agents/a2a' } },
        }),
        createStore: () => makeFakeReceiptStore(),
      },
    );

    const a2a = report.checks.find((c) => c.name === 'A2A');
    expect(a2a?.status).toBe('PASS');
    // Spec revision and negotiation version are different values that look
    // alike; both must appear, named
    expect(a2a?.detail).toContain('spec 1.0.1');
    expect(a2a?.detail).toContain('protocol 1.0');
    expect(a2a?.detail).toContain('binding JSONRPC');
    expect(a2a?.detail).toContain('mount /agents/a2a');
    expect(a2a?.detail).toContain('card /.well-known/agent-card.json');
    expect(a2a?.detail).toMatch(/^supported · /);

    const protocols = report.checks.find((c) => c.name === 'Protocols');
    expect(protocols?.detail).toContain('a2a=on (/agents/a2a)');
  });

  it('lists every unsupported A2A operation in full', async () => {
    const base = makeGatewayConfig();
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => ({
          ...base,
          protocols: { ...base.protocols, a2a: { enabled: true, mountPath: '/a2a' } },
        }),
        createStore: () => makeFakeReceiptStore(),
      },
    );

    const unsupported = report.checks.find((c) => c.name === 'A2A unsupported');
    expect(unsupported?.status).toBe('INFO');
    expect(unsupported?.detail).toBe(A2A_UNSUPPORTED.join(', '));
    for (const operation of ['SendStreamingMessage', 'SubscribeToTask', 'gRPC binding']) {
      expect(unsupported?.detail).toContain(operation);
    }
    // Served from stored tasks, which leaves them off the list
    const names = unsupported?.detail?.split(', ') ?? [];
    for (const served of ['GetTask', 'ListTasks', 'CancelTask']) {
      expect(names).not.toContain(served);
    }
  });
});

describe('runDoctor: A2A transport', () => {
  async function transport(publicBaseUrl: string, a2aEnabled = true) {
    const base = makeGatewayConfig();
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => ({
          ...base,
          merchant: { ...base.merchant, publicBaseUrl },
          protocols: { ...base.protocols, a2a: { enabled: a2aEnabled, mountPath: '/a2a' } },
        }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    return { report, check: report.checks.find((c) => c.name === 'A2A transport') };
  }

  it.each([
    ['a public hostname', 'http://api.example.com', 'api.example.com'],
    ['a private address', 'http://10.0.0.5:8080', '10.0.0.5'],
    ['a public IPv6 address', 'http://[2001:db8::1]:8080', '2001:db8::1'],
  ])('warns when the base URL is http:// on %s', async (_label, url, host) => {
    const { report, check } = await transport(url);

    expect(check).toEqual({
      name: 'A2A transport',
      status: 'WARN',
      detail: `merchant.publicBaseUrl uses http:// on ${host}, which is not a loopback host: the Agent Card publishes an unencrypted endpoint, and A2A requires encryption in production (spec section 7.1). Serve the gateway at an https:// URL.`,
    });
    // A transport warning alone does not fail the command
    expect(report.exitCode).toBe(0);
  });

  it.each([
    'http://localhost:8080',
    'http://app.localhost:8080',
    'http://127.0.0.1:8080',
    'http://127.8.9.10',
    'http://[::1]:8080',
    'https://api.example.com',
    // Config loading already warns about malformed URLs
    'not a url',
  ])('does not warn for %s', async (url) => {
    expect((await transport(url)).check).toBeUndefined();
  });

  it('does not warn when A2A is disabled', async () => {
    expect((await transport('http://api.example.com', false)).check).toBeUndefined();
  });
});

describe('runDoctor: ACP', () => {
  const OPERATIONS = {
    createCheckoutSession: 'acp_create',
    updateCheckoutSession: 'acp_update',
    getCheckoutSession: 'acp_get',
    completeCheckoutSession: 'acp_complete',
    cancelCheckoutSession: 'acp_cancel',
  };

  function checkoutResource(id: string): CommerceResource {
    return {
      id,
      name: id,
      handler: { type: 'http', method: 'POST', url: `http://backend.local/${id}` },
      pricing: { type: 'free' },
      exposedVia: ['acp'],
      paymentMethods: [],
    };
  }

  async function acpReport(
    acp: unknown,
    resources?: readonly CommerceResource[],
  ): Promise<Awaited<ReturnType<typeof runDoctor>>> {
    const base = makeGatewayConfig();
    return runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => ({
          ...base,
          protocols: { ...base.protocols, acp: acp as GatewayConfig['protocols']['acp'] },
          resources: resources ?? Object.values(OPERATIONS).map(checkoutResource),
        }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
  }

  function enabledAcp(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      enabled: true,
      mountPath: '/acp',
      auth: { type: 'bearer', token: 'super-secret-acp-token' },
      idempotency: { path: ':memory:', retentionHours: 24 },
      checkout: { operations: OPERATIONS },
      ...overrides,
    };
  }

  it('reports ACP as disabled without any further ACP checks', async () => {
    const report = await acpReport({ enabled: false, mountPath: '/acp' }, []);

    expect(report.checks.find((c) => c.name === 'ACP')?.detail).toBe('disabled');
    for (const name of ['ACP auth', 'ACP idempotency', 'ACP checkout mapping', 'ACP unsupported']) {
      expect(report.checks.find((c) => c.name === name)).toBeUndefined();
    }
  });

  it('reports the pinned snapshot, the API version, the mount and the discovery path', async () => {
    const report = await acpReport(enabledAcp({ mountPath: '/agents/acp' }));

    const acp = report.checks.find((c) => c.name === 'ACP');
    expect(acp?.status).toBe('PASS');
    expect(acp?.detail).toContain('experimental');
    expect(acp?.detail).toContain('spec 2026-04-17');
    expect(acp?.detail).toContain('API-Version 2026-04-17');
    expect(acp?.detail).toContain('service checkout');
    expect(acp?.detail).toContain('mount /agents/acp');
    expect(acp?.detail).toContain('/.well-known/acp.json');
    expect(report.checks.find((c) => c.name === 'Protocols')?.detail).toContain(
      'acp=on (/agents/acp)',
    );
  });

  // The one thing this report must never print
  it('states that a bearer token is configured without printing it', async () => {
    const report = await acpReport(enabledAcp());

    const auth = report.checks.find((c) => c.name === 'ACP auth');
    expect(auth?.status).toBe('PASS');
    expect(auth?.detail).toContain('bearer');
    expect(JSON.stringify(report)).not.toContain('super-secret-acp-token');
  });

  it('warns that an in-memory idempotency key has nothing to import', async () => {
    const report = await acpReport(enabledAcp());

    expect(report.checks.find((c) => c.name === 'ACP idempotency')).toEqual({
      name: 'ACP idempotency',
      status: 'WARN',
      detail:
        'deprecated key: an in-memory store has nothing to import; remove the key (retention 24h)',
    });
  });

  it('passes with no idempotency path, since claims live in the receipt database', async () => {
    const report = await acpReport(enabledAcp({ idempotency: { retentionHours: 48 } }));

    expect(report.checks.find((c) => c.name === 'ACP idempotency')).toEqual({
      name: 'ACP idempotency',
      status: 'PASS',
      detail: 'claims in the receipt database (retention 48h)',
    });
  });

  it('passes the mapping check when all five resources are free and acp-exposed', async () => {
    const report = await acpReport(enabledAcp());

    const mapping = report.checks.find((c) => c.name === 'ACP checkout mapping');
    expect(mapping?.status).toBe('PASS');
    expect(mapping?.detail).toContain('acp_complete');
  });

  it.each([
    [
      'a resource that does not exist',
      Object.values(OPERATIONS).slice(1).map(checkoutResource),
      'does not exist',
    ],
    [
      'a resource that is not exposed via acp',
      Object.values(OPERATIONS).map((id) =>
        id === 'acp_get'
          ? { ...checkoutResource(id), exposedVia: ['http' as const] }
          : checkoutResource(id),
      ),
      'not exposed via acp',
    ],
    [
      'a resource with a price',
      Object.values(OPERATIONS).map((id) =>
        id === 'acp_complete'
          ? {
              ...checkoutResource(id),
              pricing: { type: 'fixed' as const, amount: '0.01', currency: 'USDC' },
            }
          : checkoutResource(id),
      ),
      'not free to invoke',
    ],
    [
      'a free resource that still names a payment method',
      Object.values(OPERATIONS).map((id) =>
        id === 'acp_complete'
          ? { ...checkoutResource(id), paymentMethods: ['x402' as const] }
          : checkoutResource(id),
      ),
      'not free to invoke',
    ],
  ])('fails the mapping check for %s', async (_label, resources, expected) => {
    const report = await acpReport(enabledAcp(), resources);

    const mapping = report.checks.find((c) => c.name === 'ACP checkout mapping');
    expect(mapping?.status).toBe('FAIL');
    expect(mapping?.detail).toContain(expected);
  });

  it('lists every unsupported ACP capability in full', async () => {
    const report = await acpReport(enabledAcp());

    const unsupported = report.checks.find((c) => c.name === 'ACP unsupported');
    expect(unsupported?.status).toBe('INFO');
    expect(unsupported?.detail).toBe(ACP_UNSUPPORTED.join(', '));
    for (const capability of [
      'carts service',
      'feed service',
      'delegate_payment',
      'webhook delivery by the gateway (the merchant backend sends order webhooks)',
      'ACP MCP transport binding',
    ]) {
      expect(unsupported?.detail).toContain(capability);
    }
  });
});

describe('runDoctor: UCP', () => {
  const OPERATIONS = {
    createCheckout: 'ucp_create',
    getCheckout: 'ucp_get',
    updateCheckout: 'ucp_update',
    completeCheckout: 'ucp_complete',
    cancelCheckout: 'ucp_cancel',
  };
  const UCP: NonNullable<GatewayConfig['protocols']['ucp']> = {
    enabled: true,
    mountPath: '/agents/ucp',
    platforms: [
      { id: 'one', apiKey: 'secret-key-one', profiles: ['https://one.example/ucp'] },
      {
        id: 'two',
        apiKey: 'secret-key-two',
        profiles: ['https://two.example/ucp', 'https://two.example/v2'],
      },
    ],
    operations: OPERATIONS,
    paymentHandlers: {},
    idempotency: { retentionHours: 72 },
  };

  async function ucpReport(
    ucp: GatewayConfig['protocols']['ucp'],
    change: (resource: CommerceResource) => CommerceResource = (resource) => resource,
  ) {
    const base = makeGatewayConfig();
    const resources = [...Object.values(OPERATIONS), 'ucp_order'].map((id) =>
      change({
        id,
        name: id,
        handler: { type: 'http', method: 'POST', url: `http://backend.local/${id}` },
        pricing: { type: 'free' },
        exposedVia: ['ucp'],
        paymentMethods: [],
      }),
    );
    const report = await runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => ({
          ...base,
          protocols: { ...base.protocols, ...(ucp !== undefined ? { ucp } : {}) },
          resources,
        }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
    return {
      report,
      checks: report.checks.filter(({ name }) => name.startsWith('UCP')),
      protocols: report.checks.find(({ name }) => name === 'Protocols')?.detail,
    };
  }

  it('says nothing about UCP when it is off', async () => {
    const { report } = await ucpReport(undefined);
    expect(JSON.stringify(report)).not.toMatch(/ucp=|UCP/);
  });

  it('reports the pins, platforms, retention, mapping and exclusions, never an API key', async () => {
    const { report, checks, protocols } = await ucpReport({
      ...UCP,
      operations: { ...OPERATIONS, getOrder: 'ucp_order' },
      discount: false,
      fulfillment: { allows_multi_destination: {} },
    });

    expect(protocols).toMatch(/ ucp=on \(\/agents\/ucp\)$/);
    expect(checks).toEqual([
      {
        name: 'UCP',
        status: 'PASS',
        detail:
          'experimental · spec 2026-04-08 · capabilities checkout, order, fulfillment · mount /agents/ucp · profile /.well-known/ucp',
      },
      {
        name: 'UCP platforms',
        status: 'PASS',
        detail: 'one (1 profile URL(s)), two (2 profile URL(s)); API keys not shown',
      },
      {
        name: 'UCP idempotency',
        status: 'PASS',
        detail: 'claims in the receipt database (retention 72h)',
      },
      {
        name: 'UCP operation mapping',
        status: 'PASS',
        detail:
          '6 operations mapped to free ucp-exposed resources (ucp_create, ucp_get, ucp_update, ucp_complete, ucp_cancel, ucp_order)',
      },
      {
        name: 'UCP unsupported',
        status: 'INFO',
        detail: ucpRecord.exclusions.map(({ name }) => name).join(', '),
      },
    ]);
    expect(JSON.stringify(report)).not.toContain('secret-key');
  });

  it('fails the mapping check for a resource that is not exposed via ucp', async () => {
    const { checks } = await ucpReport(UCP, (resource) =>
      resource.id === 'ucp_get' ? { ...resource, exposedVia: ['acp'] } : resource,
    );
    expect(checks.find(({ name }) => name === 'UCP operation mapping')).toEqual({
      name: 'UCP operation mapping',
      status: 'FAIL',
      detail: 'getCheckout -> "ucp_get" is not exposed via ucp',
    });
  });
});

describe('runDoctor: AP2', () => {
  const KEY = {
    kty: 'EC',
    crv: 'P-256',
    // RFC 7515 A.3.1's public P-256 key. A published test vector, not a key
    // anything here can sign with.
    x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
    y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
  };

  function enabledAp2(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      enabled: true,
      specVersion: '0.2.0',
      mode: 'direct',
      trust: {
        mandateIssuers: [
          {
            issuer: 'https://surface.example',
            audience: 'merchant.example',
            keys: [{ kid: 'mandate-2026-01', jwk: KEY }],
          },
        ],
        checkoutIssuers: [
          {
            issuer: 'https://merchant.example',
            audience: 'agent-commerce',
            keys: [{ kid: 'checkout-2026-01', jwk: KEY }],
          },
        ],
      },
      clockSkewSeconds: 60,
      replay: { path: ':memory:' },
      ...overrides,
    };
  }

  function gatedResource(): CommerceResource {
    return {
      id: 'market_report',
      name: 'Market Report',
      handler: { type: 'http', method: 'GET', url: 'http://backend.local/report' },
      pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
      exposedVia: ['http'],
      paymentMethods: ['x402'],
      authorization: { required: ['ap2'] },
    };
  }

  async function ap2Report(
    ap2: unknown,
    resources: readonly CommerceResource[] = [gatedResource()],
    store: DoctorStore = makeFakeReceiptStore(),
  ): Promise<Awaited<ReturnType<typeof runDoctor>>> {
    const base = makeGatewayConfig();
    return runDoctor(
      { gatewayUrl: GATEWAY },
      {
        fetchImpl: healthyFetch(),
        loadConfig: async () => ({
          ...base,
          resources,
          ...(ap2 === undefined
            ? {}
            : {
                authorization: { ap2: ap2 as NonNullable<GatewayConfig['authorization']>['ap2'] },
              }),
        }),
        createStore: () => store,
      },
    );
  }

  it('reports AP2 as disabled without any further AP2 checks', async () => {
    const report = await ap2Report({ enabled: false }, []);

    expect(report.checks.find((c) => c.name === 'AP2')?.detail).toBe('disabled');
    for (const name of [
      'AP2 trust',
      'AP2 receipts',
      'AP2 replay store',
      'AP2 resources',
      'AP2 unsupported',
    ]) {
      expect(report.checks.find((c) => c.name === name)).toBeUndefined();
    }
  });

  it('reports AP2 as disabled when no authorization block is configured at all', async () => {
    const report = await ap2Report(undefined, []);

    expect(report.checks.find((c) => c.name === 'AP2')?.detail).toBe('disabled');
  });

  it('reports the pinned spec, the mode, the mandate type and the profile', async () => {
    const report = await ap2Report(enabledAp2());

    const ap2 = report.checks.find((c) => c.name === 'AP2');
    expect(ap2?.status).toBe('PASS');
    expect(ap2?.detail).toContain('experimental');
    expect(ap2?.detail).toContain('spec 0.2.0');
    expect(ap2?.detail).toContain('mode direct');
    expect(ap2?.detail).toContain('mandate.checkout.1');
    expect(ap2?.detail).toContain('agent-commerce/ap2/checkout/v1');
    expect(ap2?.detail).toContain('clock skew 60s');
    expect(ap2?.detail).toContain('mandate aud optional · mandate exp optional');
  });

  it('reports a mandate audience and expiry the operator requires', async () => {
    const report = await ap2Report(
      enabledAp2({ requireMandateAudience: true, requireMandateExpiry: true }),
    );

    expect(report.checks.find((c) => c.name === 'AP2')?.detail).toContain(
      'mandate aud required · mandate exp required',
    );
  });

  it('names the trusted issuers and how many keys each has, never a key', async () => {
    const report = await ap2Report(enabledAp2());

    const trust = report.checks.find((c) => c.name === 'AP2 trust');
    expect(trust?.detail).toContain('mandate issuers: https://surface.example (1 key)');
    expect(trust?.detail).toContain('checkout issuers: https://merchant.example (1 key)');
    // Key material is public, but it is trust policy nobody asked this report
    // to print, and a report is pasted into issues
    expect(JSON.stringify(report)).not.toContain(KEY.x);
    expect(JSON.stringify(report)).not.toContain(KEY.y);
  });

  it('warns that an in-memory replay key has nothing to import', async () => {
    const report = await ap2Report(enabledAp2());

    expect(report.checks.find((c) => c.name === 'AP2 replay store')).toEqual({
      name: 'AP2 replay store',
      status: 'WARN',
      detail: 'deprecated key: an in-memory store has nothing to import; remove the key',
    });
  });

  it('passes with no replay key, since holds live in the receipt database', async () => {
    const report = await ap2Report(enabledAp2({ replay: undefined }));

    expect(report.checks.find((c) => c.name === 'AP2 replay store')).toEqual({
      name: 'AP2 replay store',
      status: 'PASS',
      detail: 'mandate holds in the receipt database',
    });
  });

  it('reports the replay file import the receipt database records', async () => {
    const report = await ap2Report(
      enabledAp2({ replay: { path: '/data/ap2.sqlite' } }),
      undefined,
      {
        ...makeFakeReceiptStore(),
        summary: async () => ({
          unresolvedTransactions: {},
          orphanHolds: 0,
          unresolvedIdempotencyKeys: 0,
          unresolvedPaymentKeys: 0,
          unexpiredPendingTasks: 0,
          missingLegacyImports: [],
          legacyImports: [
            {
              source: 'ap2-replay',
              path: '/data/ap2.sqlite',
              rows: 4,
              importedAt: '2026-11-01T10:00:00.000Z',
            },
          ],
        }),
      },
    );

    expect(report.checks.find((c) => c.name === 'AP2 replay store')).toEqual({
      name: 'AP2 replay store',
      status: 'WARN',
      detail:
        'deprecated key: 4 row(s) moved into the receipt database at 2026-11-01T10:00:00.000Z; remove the key',
    });
  });

  it('warns that a missing store file has nothing to import, without creating one', async () => {
    const path = join(tmpdir(), `ap2-doctor-${Date.now()}.db`);
    const report = await ap2Report(enabledAp2({ replay: { path } }));

    expect(report.checks.find((c) => c.name === 'AP2 replay store')).toEqual({
      name: 'AP2 replay store',
      status: 'WARN',
      detail: `deprecated key: no file at "${path}", so there is nothing to import; remove the key`,
    });
    expect(existsSync(path)).toBe(false);
  });

  // Root bypasses file permissions, so a read-only file stays writable for it
  it.skipIf(process.getuid?.() === 0)(
    'fails a store file that exists but is not writable',
    async () => {
      const path = join(mkdtempSync(join(tmpdir(), 'ap2-doctor-')), 'replay.db');
      writeFileSync(path, '');
      const writable = await ap2Report(enabledAp2({ replay: { path } }));
      expect(writable.checks.find((c) => c.name === 'AP2 replay store')?.status).toBe('WARN');

      chmodSync(path, 0o444);
      const report = await ap2Report(enabledAp2({ replay: { path } }));
      const replay = report.checks.find((c) => c.name === 'AP2 replay store');
      expect(replay?.status).toBe('FAIL');
      expect(replay?.detail).toContain('is not writable');
      expect(report.exitCode).toBe(1);
    },
  );

  it('names the resources a mandate now gates', async () => {
    const report = await ap2Report(enabledAp2());

    const resources = report.checks.find((c) => c.name === 'AP2 resources');
    expect(resources?.status).toBe('PASS');
    expect(resources?.detail).toBe('market_report');
  });

  it('warns when AP2 is enabled but gates nothing', async () => {
    const report = await ap2Report(enabledAp2(), []);

    const resources = report.checks.find((c) => c.name === 'AP2 resources');
    expect(resources?.status).toBe('WARN');
    expect(resources?.detail).toContain('no resource requires it');
  });

  it('lists what AP2 does not do in full, rather than as a count', async () => {
    const report = await ap2Report(enabledAp2());

    const unsupported = report.checks.find((c) => c.name === 'AP2 unsupported');
    expect(unsupported?.detail).toBe(AP2_UNSUPPORTED.join(', '));
    for (const capability of [
      'autonomous mode',
      'open checkout mandates (mandate.checkout.open.1)',
      'spending constraint evaluation',
      'JWKS and any key discovery by URL (jku, x5u)',
      'AP2 over the ACP checkout adapter',
    ]) {
      expect(unsupported?.detail).toContain(capability);
    }
  });

  describe('AP2 receipts', () => {
    const ISSUER = 'https://merchant.example';
    const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      format: 'jwk',
    }) as { x: string; y: string; d: string };
    const receipts = { signingKey: JSON.stringify(jwk), issuer: ISSUER };
    let kid: string;

    // Model the discovery entry with the RFC 7638 thumbprint from jose
    const published = (issuer = ISSUER, keyId = kid) => ({
      ...wellKnownBody(),
      authorization: {
        ap2: {
          receipts: {
            issuer,
            keys: [{ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, kid: keyId, alg: 'ES256' }],
            status: 'experimental',
          },
        },
      },
    });

    // Omit the discovery body to simulate an unreachable gateway
    async function receiptsCheck(settings: typeof receipts | undefined, body?: unknown) {
      const report = await runDoctor(
        { gatewayUrl: GATEWAY },
        {
          fetchImpl:
            body === undefined
              ? createFakeFetch({})
              : healthyFetch({
                  [`${GATEWAY}/.well-known/agent-commerce`]: () => jsonResponse(body),
                }),
          loadConfig: async () => ({
            ...makeGatewayConfig(),
            resources: [gatedResource()],
            authorization: {
              ap2: enabledAp2({
                replay: undefined,
                ...(settings !== undefined ? { receipts: settings } : {}),
              }) as NonNullable<GatewayConfig['authorization']>['ap2'],
            },
          }),
          createStore: () => makeFakeReceiptStore(),
        },
      );
      return report.checks.find((c) => c.name === 'AP2 receipts');
    }

    beforeEach(async () => {
      kid = await calculateJwkThumbprint({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y });
    });

    it('passes when the gateway publishes the local issuer and key, naming both', async () => {
      expect(await receiptsCheck(receipts, published())).toEqual({
        name: 'AP2 receipts',
        status: 'PASS',
        detail: `Checkout Receipts (experimental) - iss=${ISSUER}, kid=${kid}`,
      });
    });

    it.each([
      ['another key, as after a rotation without a restart', () => published(ISSUER, 'old-kid')],
      ['another issuer', () => published('https://old.example')],
    ])('fails when the gateway signs with %s', async (_label, body) => {
      const check = await receiptsCheck(receipts, body());
      expect(check?.status).toBe('FAIL');
      expect(check?.detail).toContain(`but local config gives iss=${ISSUER}, kid=${kid}`);
      expect(check?.detail).toContain('restart it');
    });

    it.each([
      ['no authorization block', wellKnownBody()],
      ['an authorization block without ap2', { ...wellKnownBody(), authorization: {} }],
    ])(
      'fails when local config enables receipts and the gateway publishes %s',
      async (_label, body) => {
        const check = await receiptsCheck(receipts, body);
        expect(check?.status).toBe('FAIL');
        expect(check?.detail).toBe(
          `Local config enables Checkout Receipts, but the gateway at ${GATEWAY} publishes no receipt key; the gateway may be running an older config - restart it`,
        );
      },
    );

    it('fails when the gateway publishes a key that local config does not enable', async () => {
      const check = await receiptsCheck(undefined, published());
      expect(check?.status).toBe('FAIL');
      expect(check?.detail).toContain(
        `signs Checkout Receipts as ${ISSUER}, but local config does not enable authorization.ap2.receipts`,
      );
    });

    it.each([
      ['publishes no receipt key', wellKnownBody()],
      ['is unreachable', undefined],
    ])('reports INFO for disabled receipts when the gateway %s', async (_label, body) => {
      expect(await receiptsCheck(undefined, body)).toEqual({
        name: 'AP2 receipts',
        status: 'INFO',
        detail:
          'Checkout Receipts are disabled (experimental). AP2 v0.2.0 requires a receipt for each accepted or rejected Checkout Mandate. To sign receipts, configure authorization.ap2.receipts.',
      });
    });

    it('warns about unreadable receipt metadata when local signing is disabled', async () => {
      const body = { ...wellKnownBody(), authorization: { ap2: { receipts: 'on' } } };
      expect(await receiptsCheck(undefined, body)).toEqual({
        name: 'AP2 receipts',
        status: 'WARN',
        detail: `Doctor could not read the Checkout Receipt metadata from the gateway at ${GATEWAY}. Local config has authorization.ap2.receipts disabled. If the gateway is running an older config, restart it.`,
      });
    });

    it('reports the local key as undetermined when the gateway is unreachable', async () => {
      expect(await receiptsCheck(receipts)).toEqual({
        name: 'AP2 receipts',
        status: 'INFO',
        detail: `Checkout Receipts enabled (experimental), iss=${ISSUER}, kid=${kid} from local config; the gateway's receipt key could not be read`,
        undetermined: 'unreachable',
      });
    });

    it.each([
      ['a non-object block', { ...wellKnownBody(), authorization: 'ap2' }],
      ['a non-object ap2 member', { ...wellKnownBody(), authorization: { ap2: 'on' } }],
      [
        'a non-object receipts member',
        { ...wellKnownBody(), authorization: { ap2: { receipts: 'on' } } },
      ],
      [
        'keys that are not a list',
        { ...wellKnownBody(), authorization: { ap2: { receipts: { issuer: ISSUER, keys: 'k' } } } },
      ],
      [
        'a key that is not an object',
        {
          ...wellKnownBody(),
          authorization: { ap2: { receipts: { issuer: ISSUER, keys: ['k'] } } },
        },
      ],
      [
        'a key without a kid',
        {
          ...wellKnownBody(),
          authorization: { ap2: { receipts: { issuer: ISSUER, keys: [{ kty: 'EC' }] } } },
        },
      ],
      [
        'no keys',
        { ...wellKnownBody(), authorization: { ap2: { receipts: { issuer: ISSUER, keys: [] } } } },
      ],
    ])('warns about %s, without blaming reachability', async (_label, body) => {
      expect(await receiptsCheck(receipts, body)).toEqual({
        name: 'AP2 receipts',
        status: 'WARN',
        detail: `Doctor could not read the Checkout Receipt metadata from the gateway at ${GATEWAY}. Local config enables Checkout Receipts (experimental), iss=${ISSUER}, kid=${kid}.`,
      });
    });

    it('never prints the private key', async () => {
      const check = await receiptsCheck(receipts, published(ISSUER, 'old-kid'));
      expect(JSON.stringify(check)).not.toContain(jwk.d);
    });
  });
});

describe('runDoctor: Sharp Labs', () => {
  const NAME = 'Integrations (Sharp Labs)';
  const KEY = 'sk_test_doctor_fixture_not_a_real_key';
  const SHARP = { apiKey: KEY, timeoutMs: 500, url: 'https://proxy.example/tenant-secret' };
  // Model discovery with an x402 descriptor or an empty provider list
  const published = (capabilities: readonly string[] | undefined) => ({
    ...wellKnownBody(),
    paymentProviders: capabilities === undefined ? [] : [{ name: 'x402', capabilities }],
  });
  const doctor = (sharpLabs: typeof SHARP | undefined, body?: unknown) =>
    runDoctor(
      { gatewayUrl: GATEWAY },
      {
        // Omit the body to simulate an unreachable gateway
        fetchImpl:
          body === undefined
            ? createFakeFetch({})
            : healthyFetch({ [`${GATEWAY}/.well-known/agent-commerce`]: () => jsonResponse(body) }),
        loadConfig: async () =>
          makeGatewayConfig({
            payments: { x402: X402_CONFIG },
            ...(sharpLabs !== undefined ? { integrations: { sharpLabs } } : {}),
          }),
        createStore: () => makeFakeReceiptStore(),
      },
    );
  const sharpCheck = async (...args: Parameters<typeof doctor>) =>
    (await doctor(...args)).checks.find((check) => check.name === NAME);

  it('passes when config and the gateway agree, naming the origin and timeout but not the key or path', async () => {
    const report = await doctor(SHARP, published(['exact-evm', 'sharp-labs']));

    expect(report.checks.find((check) => check.name === NAME)).toEqual({
      name: NAME,
      status: 'PASS',
      detail:
        'Sharp Labs payment scoring (experimental) - origin=https://proxy.example, timeoutMs=500',
    });
    expect(JSON.stringify(report)).not.toContain(KEY);
    expect(JSON.stringify(report)).not.toContain('tenant-secret');
  });

  it.each([
    ['without the capability', published(['exact-evm'])],
    ['without an x402 provider', published(undefined)],
  ])(
    'fails with the restart hint when only local config enables it and the gateway runs %s',
    async (_label, body) => {
      const check = await sharpCheck(SHARP, body);
      expect(check?.status).toBe('FAIL');
      // Check the shared restart hint because `chain:deploy` is repo-specific
      expect(check?.detail).toContain(
        `Local config enables integrations.sharpLabs, but the gateway at ${GATEWAY} does not publish the sharp-labs capability; the gateway may be running against an older deployment - restart it`,
      );
    },
  );

  it('fails when only the gateway publishes the capability', async () => {
    const check = await sharpCheck(undefined, published(['exact-evm', 'sharp-labs']));
    expect(check?.status).toBe('FAIL');
    expect(check?.detail).toContain(
      `The gateway at ${GATEWAY} publishes the sharp-labs capability, but local config does not enable integrations.sharpLabs; the gateway may be running against an older deployment - restart it`,
    );
  });

  it('reports INFO, marked undetermined, when the gateway is unreachable', async () => {
    const report = await doctor(SHARP);

    expect(report.checks.find((check) => check.name === NAME)).toEqual({
      name: NAME,
      status: 'INFO',
      detail:
        'Sharp Labs payment scoring enabled (experimental) - origin=https://proxy.example, timeoutMs=500; whether the gateway runs it could not be read',
      undetermined: 'unreachable',
    });
    expect(JSON.stringify(report)).not.toContain(KEY);
  });

  it.each([
    ['the gateway is unreachable', undefined],
    ['the gateway publishes no sharp-labs capability', published(['exact-evm'])],
    ['discovery lists no payment providers', wellKnownBody()],
  ])('adds no check when local config leaves it off and %s', async (_label, body) => {
    expect(await sharpCheck(undefined, body)).toBeUndefined();
  });
});
