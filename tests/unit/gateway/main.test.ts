// Test the shared runGateway startup through main.ts and `agent-commerce start`.
// Each child process uses a config in its own temporary directory; the E2E and
// integration suites construct gateways directly with createGateway.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import * as nodeModule from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { A2A_X402_EXTENSION_URI } from '../../../src/protocols/a2a/x402-extension';
import { PACKAGE_VERSION } from '../../../src/version';
import { CHECKOUT_RESPONSE, CREATE_REQUEST, platformProfile } from '../protocols-ucp/fixtures';

const RPC_KEY = 'RPC-KEY-IN-PATH';
// Nothing listens on port 1, so no provider reaches a chain
const RPC_URL = `http://127.0.0.1:1/v2/${RPC_KEY}`;
const X402_SIGNER = `0x${'22'.repeat(32)}`;
const MPP_SIGNER = `0x${'44'.repeat(32)}`;
const MERCHANT_WALLET = '0x3333333333333333333333333333333333333333';
// Root ignores file modes, so an unwritable store cannot be staged
const RUNS_AS_ROOT = process.getuid?.() === 0;

// The RFC 7515 appendix A.3.1 public key: a real P-256 point with no private half to keep
const PUBLIC_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
  y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
};

// Leave `ucp` out of the merchant response so the gateway supplies it
const { ucp: _ucp, ...checkout } = CHECKOUT_RESPONSE;

type Section = Record<string, unknown>;

interface RawConfig {
  [key: string]: unknown;
  protocols: Section;
  resources: Record<string, Section>;
  payments: Section;
}

function baseConfig(dir: string): RawConfig {
  return {
    version: 1,
    merchant: { id: 'main-smoke', name: 'Main Smoke', publicBaseUrl: 'http://localhost:8080' },
    server: { port: 0, host: '127.0.0.1' },
    storage: { receipts: { driver: 'sqlite', path: join(dir, 'receipts.sqlite') } },
    protocols: {
      http: { enabled: true },
      mcp: { enabled: true, mountPath: '/mcp' },
    },
    resources: {
      market_report: {
        name: 'Premium Market Report',
        input: { type: 'object', properties: {}, additionalProperties: false },
        backend: { type: 'http', method: 'GET', url: 'http://localhost:3000/api/report' },
        pricing: { type: 'fixed', amount: '0.01', currency: 'USDC' },
        expose: ['http', 'mcp'],
        payments: ['x402'],
      },
    },
    payments: {
      x402: {
        enabled: true,
        network: 'eip155:31337',
        rpcUrl: RPC_URL,
        asset: '0x1111111111111111111111111111111111111111',
        assetName: 'MockUSDC',
        assetVersion: '2',
        assetDecimals: 6,
        payTo: MERCHANT_WALLET,
        maxTimeoutSeconds: 120,
        facilitator: { mode: 'local', signerPrivateKey: X402_SIGNER },
      },
    },
  };
}

function ap2Block() {
  const issuer = (name: string, audience: string, kid: string) => ({
    issuer: name,
    audience,
    keys: [{ kid, jwk: PUBLIC_JWK }],
  });
  return {
    ap2: {
      enabled: true,
      trust: {
        mandateIssuers: [issuer('https://trusted-surface.example', 'merchant.example', 'm-1')],
        checkoutIssuers: [issuer('https://merchant.example', 'agent-commerce', 'c-1')],
      },
    },
  };
}

// A free resource shaped like the envelope the ACP adapter sends
// What the adapter sends: `path` carries the session id, `body` the ACP document
const ACP_ENVELOPE_SCHEMAS: Record<string, object> = {
  path: { type: 'object', properties: { checkout_session_id: { type: 'string' } } },
  body: { type: 'object', additionalProperties: true },
};

function acpResource(keys: readonly string[], optional: readonly string[] = []) {
  const declared = [...keys, ...optional];
  return {
    name: 'ACP checkout operation',
    input: {
      type: 'object',
      properties: Object.fromEntries(declared.map((key) => [key, ACP_ENVELOPE_SCHEMAS[key]])),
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

// Configure every protocol, both payment rails and AP2 with one receipt database
function fullConfig(dir: string) {
  const config = baseConfig(dir);
  // One retained task, which the A2A check below fills to show the option arrives
  config.protocols['a2a'] = { enabled: true, mountPath: '/a2a', tasks: { maxRetained: 1 } };
  config.protocols['acp'] = {
    enabled: true,
    auth: { type: 'bearer', token: 'acp-token' },
    checkout: {
      operations: {
        createCheckoutSession: 'acp_create',
        updateCheckoutSession: 'acp_update',
        getCheckoutSession: 'acp_get',
        completeCheckoutSession: 'acp_complete',
        cancelCheckoutSession: 'acp_cancel',
      },
    },
  };
  Object.assign(config.resources, {
    acp_create: acpResource(['body']),
    acp_update: acpResource(['path', 'body']),
    acp_get: acpResource(['path']),
    acp_complete: acpResource(['path', 'body']),
    acp_cancel: acpResource(['path'], ['body']),
  });
  const report = config.resources['market_report'] as Section;
  report['expose'] = ['http', 'mcp', 'a2a'];
  report['payments'] = ['x402', 'mpp'];
  report['authorization'] = { required: ['ap2'] };
  config.payments['mpp'] = {
    network: 'eip155:31337',
    enabled: true,
    rpcUrl: RPC_URL,
    asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    assetName: 'USDC',
    assetVersion: '2',
    recipient: MERCHANT_WALLET,
    realm: 'shop.example',
    challengeSecret: 'mpp-challenge-secret-'.padEnd(32, 'x'),
    facilitator: { mode: 'local', signerPrivateKey: MPP_SIGNER },
  };
  config['authorization'] = ap2Block();
  return config;
}

// Starts main.ts, or `agent-commerce start --config`, on `config` (JSON is
// valid YAML) and collects what it prints. An `undefined` in `env` unsets
// that variable: spawn skips undefined values.
function startMain(
  dir: string,
  config: unknown,
  env: Record<string, string | undefined> = {},
  entry: 'main' | 'cli' = 'main',
) {
  const path = join(dir, 'config.yaml');
  writeFileSync(path, JSON.stringify(config));
  const args =
    entry === 'main' ? ['src/gateway/main.ts'] : ['src/cli/index.ts', 'start', '--config', path];
  const child = spawn(process.execPath, ['--import', 'tsx', ...args], {
    // JSON log lines, one of which carries the bound URL
    env: {
      ...process.env,
      // The CLI gets a path that does not exist, so only --config can find the file
      AGENT_COMMERCE_CONFIG: entry === 'main' ? path : join(dir, 'absent.yaml'),
      NODE_ENV: 'production',
      LOG_LEVEL: 'info',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk: Buffer) => {
    output.stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output.stderr += chunk.toString('utf8');
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));

  // Resolves once stdout holds every piece; pino and console.log write separately
  const printed = (...pieces: string[]) =>
    Promise.race([
      new Promise<void>((resolve) => {
        const check = () => {
          if (pieces.every((piece) => output.stdout.includes(piece))) resolve();
        };
        child.stdout.on('data', check);
        check();
      }),
      exited.then((code) => {
        throw new Error(`gateway exited with ${code}: ${output.stderr}`);
      }),
    ]);

  const url = () =>
    output.stdout
      .split('\n')
      .filter((line) => line.startsWith('{') && line.endsWith('}'))
      .map((line) => JSON.parse(line) as { msg?: string; url?: string })
      .find((line) => line.msg === 'gateway listening')?.url ?? '';

  const stop = () => {
    if (child.exitCode === null) child.kill('SIGKILL');
  };
  return { child, output, exited, printed, url, stop };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'oac-main-'));
}

// Preloaded into the child so one installed package resolves as Node reports
// an uninstalled one
const HIDE_PACKAGE_HOOK = `
import { registerHooks } from 'node:module';
const hidden = process.env.OAC_HIDDEN_PACKAGE;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === hidden || specifier.startsWith(hidden + '/')) {
      const error = new Error("Cannot find package '" + hidden + "' imported from " + context.parentURL);
      error.code = 'ERR_MODULE_NOT_FOUND';
      throw error;
    }
    return nextResolve(specifier, context);
  },
});
`;

// module.registerHooks needs Node 22.15 or later; engines allows any Node 22
const CAN_HIDE_PACKAGES = typeof nodeModule.registerHooks === 'function';

// Environment for startMain that hides `pkg` from the child's resolver
function hidePackage(dir: string, pkg: string): Record<string, string> {
  const hook = join(dir, 'hide-package.mjs');
  writeFileSync(hook, HIDE_PACKAGE_HOOK);
  return { NODE_OPTIONS: `--import ${hook}`, OAC_HIDDEN_PACKAGE: pkg };
}

// Read the gateway's MCP server identity from `initialize`
async function mcpServerInfo(gatewayUrl: string): Promise<unknown> {
  const client = new Client({ name: 'main-test', version: '0.0.0-test' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`)) as Transport,
  );
  try {
    return client.getServerVersion();
  } finally {
    await client.close();
  }
}

describe.concurrent('gateway entry points (main.ts and agent-commerce start)', () => {
  it('reports the MCP Registry listing name and version as the MCP server info', async () => {
    const dir = tempDir();
    const config = baseConfig(dir);
    (config.protocols['mcp'] as Section)['registry'] = {
      name: 'io.github.acme/weather',
      version: '1.4.0',
      description: 'Weather forecasts, paid per call',
    };
    const gateway = startMain(dir, config);
    try {
      await gateway.printed('"gateway listening"');
      expect(await mcpServerInfo(gateway.url())).toEqual({
        name: 'io.github.acme/weather',
        version: '1.4.0',
      });
    } finally {
      gateway.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('boots x402 and MCP, prints the settlement origin without the RPC path, and exits 0 on SIGTERM', async () => {
    const dir = tempDir();
    const gateway = startMain(dir, baseConfig(dir));
    try {
      await gateway.printed('"gateway listening"', 'facilitator  local');
      expect(gateway.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const health = await fetch(`${gateway.url()}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: 'ok' });
      // Without Registry metadata, the server uses its default name and package version
      expect(await mcpServerInfo(gateway.url())).toEqual({
        name: 'agent-commerce',
        version: PACKAGE_VERSION,
      });

      // A provider may put its API key in the RPC path, so only the origin is printed
      expect(gateway.output.stdout).toContain('via http://127.0.0.1:1');
      expect(gateway.output.stdout).toContain(`pays to      ${MERCHANT_WALLET}`);
      expect(gateway.output.stdout).not.toContain(RPC_KEY);
      expect(gateway.output.stdout + gateway.output.stderr).not.toContain(X402_SIGNER.slice(2));

      gateway.child.kill('SIGTERM');
      expect(await gateway.exited).toBe(0);
    } finally {
      gateway.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('scores with Sharp Labs from integrations, publishing the capability but never the key', async () => {
    const dir = tempDir();
    const key = 'sk_test_main_fixture_not_a_real_key';
    // Use a placeholder loopback URL for this startup and discovery test
    const sharpLabs = { enabled: true, apiKey: key, url: 'http://127.0.0.1:1' };
    const gateway = startMain(dir, { ...baseConfig(dir), integrations: { sharpLabs } });
    try {
      await gateway.printed('"gateway listening"');

      const discovery = await fetch(`${gateway.url()}/.well-known/agent-commerce`);
      const text = await discovery.text();
      const body = JSON.parse(text) as {
        paymentProviders: { name: string; capabilities: string[] }[];
      };
      expect(
        body.paymentProviders.find((provider) => provider.name === 'x402')?.capabilities,
      ).toContain('sharp-labs');
      expect(text + gateway.output.stdout + gateway.output.stderr).not.toContain(key);

      gateway.child.kill('SIGTERM');
      expect(await gateway.exited).toBe(0);
    } finally {
      gateway.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('wires every protocol, both rails and AP2, reports each in /ready, and exits 0 on SIGINT', async () => {
    const dir = tempDir();
    const gateway = startMain(dir, fullConfig(dir));
    try {
      await gateway.printed('"gateway listening"', 'MPP settlement', 'facilitator  local\n\n');

      const ready = (await (await fetch(`${gateway.url()}/ready`)).json()) as Record<
        string,
        { name: string; status: string }[]
      >;
      const names = (key: string) => (ready[key] ?? []).map((check) => check.name).sort();
      expect(names('adapters')).toEqual(['a2a', 'acp', 'mcp']);
      // ACP refuses to start with neither a receipt store nor a file
      expect((ready['adapters'] ?? []).map((check) => check.status)).toEqual([
        'pass',
        'pass',
        'pass',
      ]);

      // An x402 extension task waits for payment in the receipt database
      const buy = async () => {
        const sent = await fetch(`${gateway.url()}/a2a`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'a2a-version': '1.0',
            'a2a-extensions': A2A_X402_EXTENSION_URI,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'req-1',
            method: 'SendMessage',
            params: {
              message: {
                role: 'ROLE_USER',
                messageId: 'msg-buy',
                parts: [{ data: { resource: 'market_report', input: {} } }],
              },
            },
          }),
        });
        type Task = { status: { state: string }; artifacts: { parts: { data?: unknown }[] }[] };
        return ((await sent.json()) as { result?: { task?: Task } }).result?.task;
      };
      expect((await buy())?.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      // `protocols.a2a.tasks.maxRetained: 1` reached the adapter
      expect((await buy())?.artifacts[0]?.parts[0]?.data).toMatchObject({ code: 'GATEWAY_BUSY' });
      expect(names('paymentProviders')).toEqual(['mpp', 'x402']);
      expect(names('authorizationProviders')).toEqual(['ap2']);

      // The Agent Card names the merchant, not the software
      const card = await fetch(`${gateway.url()}/.well-known/agent-card.json`);
      expect(card.status).toBe(200);
      expect(((await card.json()) as { name?: string }).name).toBe('Main Smoke');
      expect((await fetch(`${gateway.url()}/.well-known/acp.json`)).status).toBe(200);

      const mppBlock = gateway.output.stdout.slice(gateway.output.stdout.indexOf('MPP settlement'));
      expect(mppBlock).toContain('via http://127.0.0.1:1');
      expect(mppBlock).toContain(`pays to      ${MERCHANT_WALLET}`);
      expect(gateway.output.stdout).not.toContain(RPC_KEY);
      for (const signer of [X402_SIGNER, MPP_SIGNER]) {
        expect(gateway.output.stdout + gateway.output.stderr).not.toContain(signer.slice(2));
      }

      gateway.child.kill('SIGINT');
      expect(await gateway.exited).toBe(0);
      const db = new Database(join(dir, 'receipts.sqlite'), { readonly: true });
      try {
        expect(db.prepare('SELECT COUNT(*) AS n FROM pending_tasks').get()).toEqual({ n: 1 });
        expect(db.prepare('SELECT state FROM task_records').all()).toEqual([
          { state: 'TASK_STATE_INPUT_REQUIRED' },
        ]);
      } finally {
        db.close();
      }
    } finally {
      gateway.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('serves UCP from config, without publishing its mapping or an API key', async () => {
    const dir = tempDir();
    const profile = { version: '2026-01-11', id: 'example_pay' };
    const merchantCalls: unknown[] = [];
    // One server handles platform profile lookups (GET) and checkout creation (POST)
    const peer = createServer((req, res) => {
      if (req.method === 'POST') merchantCalls.push(req.headers['ucp-agent']);
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.method === 'POST' ? checkout : platformProfile()));
    });
    await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

    const config = baseConfig(dir);
    const operation = (keys: readonly string[]) => ({
      name: 'UCP operation',
      input: {
        type: 'object',
        properties: Object.fromEntries(
          keys.map((key) => [key, { type: 'object', additionalProperties: true }]),
        ),
      },
      backend: {
        type: 'http',
        method: 'POST',
        url: `${origin}/checkouts`,
        inputBindings: Object.fromEntries(keys.map((key) => [key, key])),
      },
      pricing: { type: 'free' },
      expose: ['ucp'],
    });
    Object.assign(config.resources, {
      ucp_create: operation(['body']),
      ucp_get: operation(['path']),
      ucp_update: operation(['path', 'body']),
      ucp_complete: operation(['path', 'body']),
      ucp_cancel: operation(['path']),
    });
    config.protocols['ucp'] = {
      enabled: true,
      mountPath: '/agents/ucp',
      platforms: [{ id: 'agent', apiKey: 'ucp-agent-key', profiles: [`${origin}/profile`] }],
      operations: {
        createCheckout: 'ucp_create',
        getCheckout: 'ucp_get',
        updateCheckout: 'ucp_update',
        completeCheckout: 'ucp_complete',
        cancelCheckout: 'ucp_cancel',
      },
      paymentHandlers: { 'com.example.pay': [profile] },
      idempotency: { retentionHours: 72 },
    };

    const gateway = startMain(dir, config);
    try {
      await gateway.printed('"gateway listening"');
      const create = () =>
        fetch(`${gateway.url()}/agents/ucp/checkout-sessions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': 'ucp-agent-key',
            'ucp-agent': `profile="${origin}/profile"`,
            'idempotency-key': '6f1c1f2e-0000-4000-8000-000000000001',
          },
          body: JSON.stringify(CREATE_REQUEST),
        });
      const created = await create();
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({
        id: checkout.id,
        ucp: { payment_handlers: { 'com.example.pay': [profile] } },
      });
      // The retry should replay the stored response without a second merchant call
      expect((await create()).status).toBe(201);
      expect(merchantCalls).toEqual([`profile="${origin}/profile"`]);

      const published = await (await fetch(`${gateway.url()}/.well-known/ucp`)).json();
      expect(published).toMatchObject({
        ucp: {
          services: {
            'dev.ucp.shopping': [{ endpoint: 'http://localhost:8080/agents/ucp' }],
          },
        },
      });
      const discovery = await fetch(`${gateway.url()}/.well-known/agent-commerce`);
      const { protocols } = (await discovery.json()) as { protocols: Section };
      expect(protocols['ucp']).toEqual({ enabled: true, mountPath: '/agents/ucp' });

      gateway.child.kill('SIGTERM');
      expect(await gateway.exited).toBe(0);
      expect(gateway.output.stdout + gateway.output.stderr).not.toContain('ucp-agent-key');
      const db = new Database(join(dir, 'receipts.sqlite'), { readonly: true });
      try {
        const rows = db.prepare('SELECT created_at, expires_at FROM idempotency_keys').all();
        // Round to hours because the adapter and store read the clock separately
        expect(
          (rows as { created_at: string; expires_at: string }[]).map((row) =>
            Math.round((Date.parse(row.expires_at) - Date.parse(row.created_at)) / 3_600_000),
          ),
        ).toEqual([72]);
      } finally {
        db.close();
      }
    } finally {
      gateway.stop();
      peer.closeAllConnections();
      peer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('drains a request on the first SIGTERM and exits 1 at once on the second', async () => {
    const dir = tempDir();
    let reached: () => void = () => {};
    const atBackend = new Promise<void>((resolve) => {
      reached = resolve;
    });
    // Never answers, so the request stays in flight until the gateway exits
    const backend = createServer(() => reached());
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
    const config = baseConfig(dir);
    config.resources['slow_report'] = {
      name: 'Slow Report',
      input: { type: 'object', properties: {}, additionalProperties: false },
      backend: {
        type: 'http',
        method: 'GET',
        url: `http://127.0.0.1:${(backend.address() as AddressInfo).port}/slow`,
      },
      pricing: { type: 'free' },
      expose: ['http'],
    };
    const gateway = startMain(dir, config);
    try {
      await gateway.printed('"gateway listening"');
      const pending = fetch(`${gateway.url()}/api/resources/slow_report/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }).catch(() => 'connection lost');
      await atBackend;

      gateway.child.kill('SIGTERM');
      await gateway.printed('"shutting down"');
      gateway.child.kill('SIGTERM');

      expect(await gateway.exited).toBe(1);
      expect(gateway.output.stdout).toContain('second signal');
      expect(await pending).toBe('connection lost');
    } finally {
      gateway.stop();
      backend.closeAllConnections();
      backend.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('exits 1 on an invalid config before listening, without printing a substituted secret', async () => {
    const dir = tempDir();
    const config = baseConfig(dir);
    const report = config.resources['market_report'] as Section;
    report['backend'] = {
      type: 'http',
      method: 'GET',
      url: 'backend.internal/v1?key=${BACKEND_KEY}',
    };
    const gateway = startMain(dir, config, { BACKEND_KEY: 'BACKEND-KEY-IN-URL' });
    try {
      expect(await gateway.exited).toBe(1);
      expect(gateway.output.stderr).toContain('CONFIG_INVALID');
      expect(gateway.output.stderr).toContain('resources.market_report.backend.url');
      expect(gateway.output.stdout + gateway.output.stderr).not.toContain('BACKEND-KEY-IN-URL');
      expect(gateway.output.stdout).not.toContain('gateway listening');
    } finally {
      gateway.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  describe('agent-commerce start', () => {
    it('boots the same gateway from --config and exits 0 on SIGTERM', async () => {
      const dir = tempDir();
      const gateway = startMain(dir, baseConfig(dir), {}, 'cli');
      try {
        await gateway.printed('"gateway listening"', 'facilitator  local');
        expect((await fetch(`${gateway.url()}/health`)).status).toBe(200);
        expect(gateway.output.stdout).toContain(`pays to      ${MERCHANT_WALLET}`);

        gateway.child.kill('SIGTERM');
        expect(await gateway.exited).toBe(0);
      } finally {
        gateway.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it('exits 1 on an invalid config, printing CODE: message', async () => {
      const dir = tempDir();
      const config = baseConfig(dir);
      (config.resources['market_report'] as Section)['pricing'] = { type: 'fixed' };
      const gateway = startMain(dir, config, {}, 'cli');
      try {
        expect(await gateway.exited).toBe(1);
        expect(gateway.output.stderr).toContain('CONFIG_INVALID: ');
        expect(gateway.output.stdout).not.toContain('gateway listening');
      } finally {
        gateway.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it('hints at the environment, not the local chain manifest, for an unset variable', async () => {
      // The child runs in this repository, where validate and doctor would
      // suggest `npm run chain:deploy`; start never reads that manifest
      const dir = tempDir();
      const config = baseConfig(dir);
      (config.payments['x402'] as Section)['payTo'] = '${MERCHANT_WALLET}';
      const gateway = startMain(dir, config, { MERCHANT_WALLET: undefined }, 'cli');
      try {
        expect(await gateway.exited).toBe(1);
        expect(gateway.output.stderr).toContain(
          'hint: set MERCHANT_WALLET in the environment, or in a file passed with --env-file',
        );
        expect(gateway.output.stderr).not.toContain('chain:deploy');
      } finally {
        gateway.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it.skipIf(!CAN_HIDE_PACKAGES).each([
      ['payments.x402', '@x402/evm', baseConfig],
      ['payments.mpp', 'mppx', fullConfig],
      [
        'authorization.ap2',
        'jose',
        (dir: string) => ({ ...baseConfig(dir), authorization: ap2Block() }),
      ],
      ['protocols.mcp', '@modelcontextprotocol/server', baseConfig],
    ])(
      'exits 1 naming %s and its missing package %s, before opening the store',
      async (feature, pkg, config) => {
        const dir = tempDir();
        const gateway = startMain(dir, config(dir), hidePackage(dir, pkg), 'cli');
        try {
          expect(await gateway.exited).toBe(1);
          expect(gateway.output.stderr).toContain(
            `FAIL  CONFIG_INVALID: ${feature} is enabled, but the package "${pkg}" is not installed`,
          );
          expect(gateway.output.stdout).not.toContain('gateway listening');
          expect(existsSync(join(dir, 'receipts.sqlite'))).toBe(false);
        } finally {
          gateway.stop();
          rmSync(dir, { recursive: true, force: true });
        }
      },
      30_000,
    );
  });

  describe.skipIf(RUNS_AS_ROOT)('a store that cannot be written', () => {
    it('stops startup when the receipt store is read-only', async () => {
      const dir = tempDir();
      writeFileSync(join(dir, 'receipts.sqlite'), '');
      chmodSync(join(dir, 'receipts.sqlite'), 0o400);
      const gateway = startMain(dir, baseConfig(dir));
      try {
        expect(await gateway.exited).toBe(1);
        expect(gateway.output.stderr).toContain('STORAGE_ERROR');
        expect(gateway.output.stderr).toContain('receipts.sqlite" exists but is not writable');
        expect(gateway.output.stdout).not.toContain('gateway listening');
      } finally {
        gateway.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    // The deprecated file supplies legacy rows; startup locks it while the
    // receipt store holds the imported mandates
    it('starts with a read-only deprecated AP2 replay file and records its import', async () => {
      const dir = tempDir();
      writeFileSync(join(dir, 'ap2.sqlite'), '');
      chmodSync(join(dir, 'ap2.sqlite'), 0o400);
      const replay = { path: join(dir, 'ap2.sqlite') };
      const authorization = { ap2: { ...ap2Block().ap2, replay } };
      const gateway = startMain(dir, { ...baseConfig(dir), authorization });
      try {
        await gateway.printed('"gateway listening"', 'imported deprecated store file');
        expect(gateway.output.stderr).toContain('authorization.ap2.replay.path is deprecated');
      } finally {
        gateway.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);
  });
});
