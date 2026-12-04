/**
 * Score and settle a Base Sepolia payment using Sharp's sandbox and the
 * configured facilitator, which defaults to x402.org. Run manually with
 * `npm run test:testnet` because the suite spends testnet funds and calls
 * Sharp's API. It lists missing settings and skips unless `SHARP_API_KEY`
 * and the Base Sepolia buyer and merchant settings are present.
 *
 * Wrap `node:https` to capture the score response and both outcome reports
 * with their attribution. A separate score request checks how Sharp
 * handles an amount above JavaScript's safe integer limit.
 */
import { appendFileSync } from 'node:fs';
import type { IncomingMessage, RequestOptions } from 'node:http';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import type { PaymentRequired } from '@x402/core/types';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config';
import type { CommerceEvent, Logger, ReceiptStore } from '../../src/core';
import { createGateway, type GatewayInstance } from '../../src/gateway';
import { createConfiguredPaymentProviders } from '../../src/gateway/payment-providers';
import { createPaymentProof } from '../../src/payments/x402/client';
import { requireX402Network } from '../../src/payments/x402/networks';
import { SHARP_LABS_URL } from '../../src/payments/x402/sharp-labs/options';
import { createTransport, jsonInteger } from '../../src/payments/x402/sharp-labs/transport';
import { createSqliteReceiptStore } from '../../src/storage/receipts';
import { buyerIdentity, signPayment } from '../fixtures/x402/smoke/buyers';
import { assertTransferOnChain, buyerBalance } from '../fixtures/x402/smoke/evidence';
import { SMOKE_TARGETS } from '../fixtures/x402/smoke/targets';

interface Exchange {
  readonly path: string;
  readonly request: string;
  status: number;
  body: string;
  ms: number;
}

const sharp = vi.hoisted(() => ({ exchanges: [] as Exchange[] }));
vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>();
  const request = (url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => {
    const started = performance.now();
    const exchange: Exchange = { path: url.pathname, request: '', status: 0, body: '', ms: 0 };
    sharp.exchanges.push(exchange);
    const req = actual.request(url, options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        exchange.status = res.statusCode ?? 0;
        exchange.body = Buffer.concat(chunks).toString('utf8');
        exchange.ms = Math.round(performance.now() - started);
      });
      callback(res);
    });
    const end = req.end.bind(req);
    (req as { end: (data: string) => unknown }).end = (data: string) => {
      (exchange as { request: string }).request = data;
      return end(data);
    };
    return req;
  };
  return { ...actual, request };
});

const RESOURCE_ID = 'scored_report';
// A JavaScript number would round this amount to 9007199254740992
const BEYOND_SAFE = '9007199254740993';
const target = SMOKE_TARGETS.find((entry) => entry.id === 'base-sepolia');
if (target === undefined) throw new Error('the smoke targets lost base-sepolia');
const { missing: targetMissing, settings } = target.resolve(process.env);
const apiKey = process.env['SHARP_API_KEY']?.trim();
const missing = [...targetMissing, ...(apiKey ? [] : ['SHARP_API_KEY'])];

const describeOrSkip = missing.length === 0 ? describe : describe.skip;
if (missing.length > 0) {
  console.log(
    `[testnet] Sharp Labs smoke skipped - set ${missing.join(' and ')} to run it. ` +
      "It spends testnet USDC and calls Sharp's sandbox.",
  );
}

const answers = (path: string) =>
  sharp.exchanges
    .filter((exchange) => exchange.path === path)
    .map((exchange) => ({ ...exchange, json: JSON.parse(exchange.body || 'null') }));

describeOrSkip('Sharp Labs scoring on Base Sepolia, through the sandbox', () => {
  let gateway: GatewayInstance;
  let store: ReceiptStore;
  const logged: string[] = [];

  beforeAll(async () => {
    if (settings === undefined || settings.facilitator.type !== 'remote') {
      throw new Error('base-sepolia resolved without a remote facilitator');
    }
    const capture = (line: unknown, ...rest: unknown[]): void => {
      logged.push(JSON.stringify([line, ...rest]));
    };
    const logger: Logger = {
      debug: capture,
      info: capture,
      warn: capture,
      error: capture,
      child: () => logger,
    };
    const config = parseConfig(
      {
        version: 1,
        merchant: {
          id: 'sharp-smoke',
          name: 'Sharp Labs smoke test',
          publicBaseUrl: 'http://127.0.0.1:8080',
        },
        server: { port: 8080, host: '127.0.0.1', allowedOrigins: [] },
        storage: { receipts: { driver: 'sqlite', path: ':memory:' } },
        protocols: { http: { enabled: true }, mcp: { enabled: false, mountPath: '/mcp' } },
        resources: {
          [RESOURCE_ID]: {
            name: 'Scored report',
            backend: { type: 'http', method: 'GET', url: 'http://merchant.invalid/api/report' },
            pricing: { type: 'fixed', amount: settings.amount, currency: 'USD' },
            expose: ['http'],
            payments: ['x402'],
          },
        },
        payments: {
          x402: {
            enabled: true,
            network: target.network,
            payTo: settings.payTo,
            networks: { [target.network]: { rpcUrl: settings.rpcUrl } },
            maxTimeoutSeconds: 300,
            facilitator: {
              mode: 'remote',
              url: settings.facilitator.url,
              auth: settings.facilitator.auth,
            },
          },
        },
        // Keep the default URL and allow extra time for a new TLS connection.
        // The test records the observed latency.
        integrations: { sharpLabs: { enabled: true, apiKey, timeoutMs: 2_000 } },
      },
      {},
    );
    store = createSqliteReceiptStore({ path: ':memory:' });
    await store.init();
    gateway = await createGateway({
      config,
      store,
      logger,
      paymentProviders: await createConfiguredPaymentProviders(
        config.payments,
        logger,
        config.integrations,
      ),
      protocolAdapters: [],
      backend: {
        call: async () => ({ status: 200, headers: {}, body: { report: 'scored' }, durationMs: 1 }),
      },
    });
  }, 180_000);

  afterAll(async () => {
    await gateway?.close().catch(() => {});
    await store?.close();
  });

  it('settles a scored payment, records the score and has both reports attributed', async () => {
    if (settings === undefined) throw new Error('unreachable: the suite skips without settings');
    const invoke = (headers: Record<string, string> = {}) =>
      gateway.server.inject({
        method: 'POST',
        url: `/api/resources/${RESOURCE_ID}/invoke`,
        headers: { 'content-type': 'application/json', ...headers },
        payload: {},
      });
    const unpaid = await invoke();
    expect(unpaid.statusCode).toBe(402);
    const offered: PaymentRequired = new x402HTTPClient(
      new x402Client(),
    ).getPaymentRequiredResponse((name) => unpaid.headers[name.toLowerCase()] as string);
    const offer = offered.accepts[0];
    if (offer === undefined) throw new Error('the challenge lists no offer');
    const amount = BigInt(offer.amount);
    const buyer = await buyerIdentity(target, settings);
    const held = await buyerBalance('evm', settings.rpcUrl, offer.asset, buyer);
    expect(held >= amount, `buyer ${buyer} holds ${held} of ${offer.asset}, needs ${amount}`).toBe(
      true,
    );

    const paid = await invoke({
      'payment-signature': await signPayment(target, settings, offered),
    });
    expect(paid.statusCode, `the gateway refused the payment: ${paid.payload}`).toBe(200);
    const settlement = new x402HTTPClient(new x402Client()).getPaymentSettleResponse(
      (name) => paid.headers[name.toLowerCase()] as string,
    );
    await assertTransferOnChain('evm', settings.rpcUrl, {
      asset: offer.asset,
      from: buyer,
      to: offer.payTo,
      amount,
      reference: settlement.transaction,
    });
    // Drain pending outcome reports before checking their attribution
    await gateway.close();

    const events = await store.listEvents();
    const verified = events.find((event: CommerceEvent) => event.type === 'payment.verified');
    const score = verified?.data?.['score'] as Record<string, unknown> | undefined;
    expect(score).toMatchObject({ scorer: 'sharp-labs', outcome: 'scored', payment: 'verified' });
    const [scored, ...rescored] = answers('/v2/score');
    expect(rescored).toEqual([]);
    expect(scored?.status).toBe(200);
    expect(scored?.json['decision_id']).toBe(score?.['decisionId']);
    const reports = answers('/v1/outcomes');
    expect(reports.map((report) => JSON.parse(report.request)['kind'])).toEqual([
      'authorization',
      'settlement',
    ]);
    for (const report of reports) {
      expect(report.status, report.body).toBe(201);
      expect(report.json['attribution']).toMatchObject({ decisionId: score?.['decisionId'] });
    }

    const record = {
      target: 'base-sepolia+sharp-labs',
      reference: settlement.transaction,
      explorer: target.explorer(settlement.transaction),
      amount: amount.toString(),
      score: {
        entry: score,
        wireMs: scored?.ms,
        failOpen: scored?.json['fail_open'] === true,
        paymentReasonCodes: scored?.json['payment']?.['reason_codes'],
      },
      reports: reports.map((report) => ({
        kind: JSON.parse(report.request)['kind'],
        status: report.status,
        attribution: report.json['attribution'],
        ms: report.ms,
      })),
      at: new Date().toISOString(),
    };
    console.log(`[testnet] sharp-labs evidence ${JSON.stringify(record)}`);
    const evidenceFile = process.env['X402_SMOKE_EVIDENCE_FILE'];
    if (evidenceFile) appendFileSync(evidenceFile, `${JSON.stringify(record)}\n`);
  }, 600_000);

  it('records how Sharp reads an amount above 2^53, sent digit for digit', async () => {
    if (settings === undefined || apiKey === undefined) throw new Error('unreachable');
    const usdc = requireX402Network(target.network, 'network').canonicalAsset;
    if (usdc === undefined || !('name' in usdc)) {
      throw new Error(`${target.network} has no default EIP-3009 asset`);
    }
    const offer = {
      scheme: 'exact',
      network: target.network,
      amount: BEYOND_SAFE,
      asset: usdc.address,
      payTo: settings.payTo,
      maxTimeoutSeconds: 300,
      extra: { name: usdc.name, version: usdc.version },
    };
    // Use a fresh signer and send this proof only to the scoring endpoint
    const proof = JSON.parse(
      Buffer.from(
        await createPaymentProof({ buyerPrivateKey: generatePrivateKey(), accepts: offer }),
        'base64',
      ).toString('utf8'),
    ) as { payload: { authorization: Record<string, string>; signature: string } };
    const reference = `oac-beyond-safe-${Date.now()}`;
    const body = {
      rail: 'stablecoin',
      cart: { total: { amount_minor: jsonInteger(BEYOND_SAFE), currency: 'USDC' } },
      settlement: {
        network: offer.network,
        asset: offer.asset,
        recipient: offer.payTo,
        payer: proof.payload.authorization['from'],
      },
      payment_authorization: {
        scheme: 'x402-exact',
        authorization: proof.payload.authorization,
        signature: proof.payload.signature,
      },
      psp_reference: reference,
    };
    const transport = createTransport(SHARP_LABS_URL, apiKey);
    const answer = await transport.post('/v2/score', body, reference, 10_000);
    transport.close();

    const sent = answers('/v2/score').at(-1);
    expect(sent?.request).toContain(`"amount_minor":${BEYOND_SAFE},`);
    expect(proof.payload.authorization['value']).toBe(BEYOND_SAFE);
    expect(answer.kind, 'Sharp gave no HTTP answer').toBe('answer');
    const record = {
      target: 'sharp-labs beyond 2^53',
      amountMinor: BEYOND_SAFE,
      status: sent?.status,
      ms: sent?.ms,
      answer: sent?.json,
      at: new Date().toISOString(),
    };
    console.log(`[testnet] sharp-labs beyond-safe ${JSON.stringify(record)}`);
    const evidenceFile = process.env['X402_SMOKE_EVIDENCE_FILE'];
    if (evidenceFile) appendFileSync(evidenceFile, `${JSON.stringify(record)}\n`);
  }, 120_000);

  it('never logged the API key or the buyer key', () => {
    const haystack = logged.join('\n');
    for (const secret of [apiKey, ...(settings?.secrets ?? [])]) {
      if (secret !== undefined) expect(haystack).not.toContain(secret);
    }
  });
});
