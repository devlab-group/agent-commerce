/**
 * `agent-commerce test-purchase` checks the HTTP challenge, payment, response
 * and receipt for one purchase from a running gateway. It spends the buyer's
 * funds and calls the merchant's API, which may place an order.
 *
 * Check `--max-amount` and mainnet consent (`--allow-mainnet`) before contacting
 * the gateway. Sign only if the network, token, recipient and price match local
 * config. The CLI signs locally with the buyer's key from the environment.
 * It never prints, saves or sends the key.
 *
 * Exit 1 on setup or check failure. Warnings alone leave the exit code at 0.
 */
import { randomUUID } from 'node:crypto';
import {
  type CommerceReceipt,
  type CommerceResource,
  DEFAULT_BACKEND_TIMEOUT_MS,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
} from '../../core';
import { CommerceError, isCommerceError, redactedErrorText } from '../../core/errors';
import { isRecord } from '../../core/is-record';
import { importOptionalPeer } from '../../gateway/optional-peer';
import { sameAddress } from '../../payments/x402/addresses';
import { parseCanonicalAmount } from '../../payments/x402/amount';
import { isLikelyLocalOrPrivateHost } from '../../payments/x402/dev-key-guard';
import { findX402Network, type X402Network } from '../../payments/x402/networks';
import { decodeProofJson } from '../../payments/x402/transport';
import { type ConfigLoader, type GatewayConfig, loadConfigDynamic } from '../lib/config-client';
import type { FetchLike } from '../lib/http';
import type { Io } from '../lib/io';
import { fillEnvFromLocalChainManifest } from '../lib/manifest-env';
import { type DoctorCheck, type DoctorReport, deriveGatewayUrl, printDoctorReport } from './doctor';
import { formatConfigError } from './validate';

/** The CLI reads the buyer's key from the environment to keep it off the command line */
export const BUYER_KEY_VARIABLE = 'TEST_BUYER_PRIVATE_KEY';

const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const REQUEST_TIMEOUT_MS = 30_000;

// A proxy can resend a proof and return only the second response. These
// refusals can hide a successful payment on the first attempt.
const RESENT_PAYMENT_REASONS: ReadonlySet<unknown> = new Set([
  'invalid_exact_evm_nonce_already_used',
  'invalid_exact_evm_transaction_simulation_failed',
  'invalid_exact_evm_payload_authorization_valid_before',
]);

export interface TestPurchaseOptions {
  readonly resourceId: string;
  /** Spending limit in the token's display units */
  readonly maxAmount: string;
  readonly configPath?: string;
  readonly gatewayUrl?: string;
  /** JSON object to send to the resource (defaults to `{}`) */
  readonly input?: string;
  /** CAIP-2 network ID to use when the resource offers several networks */
  readonly network?: string;
  readonly allowMainnet?: boolean;
  readonly json?: boolean;
}

export interface TestPurchaseDeps {
  readonly loadConfig?: ConfigLoader;
  readonly fetchImpl?: FetchLike;
  readonly env?: NodeJS.ProcessEnv;
}

type X402Config = NonNullable<GatewayConfig['payments']['x402']>;
type Offer = NonNullable<X402Config['options']>[number];

// Purchase terms selected from local config before contacting the gateway
interface Plan {
  readonly resource: CommerceResource;
  readonly input: Readonly<Record<string, unknown>>;
  readonly offer: Offer;
  readonly network: X402Network;
  /** The configured price in the token's base units */
  readonly price: bigint;
  /** Price and currency for display, such as `0.01 USD` */
  readonly priceText: string;
  readonly buyerPrivateKey: `0x${string}`;
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  /** `undefined` if reading the response body failed */
  readonly body: string | undefined;
}

export async function runTestPurchase(
  options: TestPurchaseOptions,
  io: Io,
  deps: TestPurchaseDeps = {},
): Promise<number> {
  const { env } = fillEnvFromLocalChainManifest(deps.env ?? process.env);
  let config: GatewayConfig;
  try {
    config = await (deps.loadConfig ?? loadConfigDynamic)({
      ...(options.configPath !== undefined ? { path: options.configPath } : {}),
      env,
    });
  } catch (error) {
    io.stderr(formatConfigError(error));
    return 1;
  }

  let plan: Plan;
  let client: typeof import('../../payments/x402/client');
  try {
    plan = planPurchase(config, options, env);
    // Load the signer now so missing optional peers fail before the first request
    client = await importOptionalPeer('payments.x402', () => import('../../payments/x402/client'));
  } catch (error) {
    io.stderr(`FAIL  ${isCommerceError(error) ? error.message : redactedErrorText(error)}`);
    io.stderr('Nothing was sent or charged.');
    return 1;
  }

  const gatewayUrl = deriveGatewayUrl(options.gatewayUrl, config);
  const checks: DoctorCheck[] = [];
  const transaction = await purchase(plan, {
    gatewayUrl,
    adminToken: config.server.adminToken,
    fetchImpl: deps.fetchImpl ?? globalThis.fetch,
    sign: client.createPaymentProof,
    checks,
    io,
  });

  const report: DoctorReport & { readonly purchase: Record<string, unknown> } = {
    purchase: {
      resourceId: plan.resource.id,
      network: plan.offer.network,
      asset: plan.offer.asset,
      payTo: plan.offer.payTo,
      amountBaseUnits: plan.price.toString(),
      ...(transaction !== undefined ? { transaction } : {}),
    },
    checks,
    score: {
      passed: checks.filter((check) => check.status === 'PASS').length,
      total: checks.length,
    },
    exitCode: checks.some((check) => check.status === 'FAIL') ? 1 : 0,
  };
  printDoctorReport(report, io, options.json === true);
  return report.exitCode;
}

const refuse = (message: string) => new CommerceError('INPUT_INVALID', message);

// Check the resource, offer and spending limits before reading the buyer's key
function planPurchase(
  config: GatewayConfig,
  options: TestPurchaseOptions,
  env: NodeJS.ProcessEnv,
): Plan {
  const { resourceId } = options;
  if (!DECIMAL.test(options.maxAmount)) {
    throw refuse(`--max-amount must be a decimal such as 0.05, got "${options.maxAmount}"`);
  }
  const resource = config.resources.find((candidate) => candidate.id === resourceId);
  if (resource === undefined) {
    const known = config.resources.map((candidate) => candidate.id).join(', ');
    throw refuse(`config has no resource "${resourceId}". It has: ${known || 'none'}`);
  }
  if (!resource.exposedVia.includes('http')) {
    throw refuse(`"${resourceId}" is not exposed over HTTP, which this command buys through`);
  }
  if (resource.pricing.type !== 'fixed') {
    throw refuse(`"${resourceId}" is free, which leaves no payment to test`);
  }
  if ((resource.authorization?.required.length ?? 0) > 0) {
    throw refuse(`"${resourceId}" requires a mandate, which this command cannot present`);
  }

  const x402 = config.payments.x402;
  const offers =
    x402?.enabled === true && resource.paymentMethods.includes('x402')
      ? (x402.resourceOptions?.[resourceId] ?? x402.options ?? [x402])
      : [];
  const offer = offers.find(
    (candidate) =>
      candidate.assetTransferMethod === undefined &&
      findX402Network(candidate.network, x402?.networks)?.family === 'evm' &&
      (options.network === undefined || candidate.network === options.network),
  );
  const network = offer && findX402Network(offer.network, x402?.networks);
  if (offer === undefined || network === undefined) {
    throw refuse(
      `"${resourceId}" has no x402 EIP-3009 offer on ${options.network ?? 'an EVM network'}, the only kind this command pays`,
    );
  }
  if (network.kind === 'mainnet' && options.allowMainnet !== true) {
    throw refuse(
      `${network.displayName} (${network.id}) is a mainnet. Pass --allow-mainnet to spend real funds`,
    );
  }

  const { amount, currency } = resource.pricing;
  const price = parseCanonicalAmount(amount, offer.assetDecimals);
  if (price > parseCanonicalAmount(options.maxAmount, offer.assetDecimals)) {
    throw refuse(
      `"${resourceId}" costs ${amount} ${currency}, more than --max-amount ${options.maxAmount}`,
    );
  }

  const buyerPrivateKey = env[BUYER_KEY_VARIABLE];
  if (buyerPrivateKey === undefined || !PRIVATE_KEY.test(buyerPrivateKey)) {
    // Even a mistyped key must stay out of the error message
    throw refuse(
      `set ${BUYER_KEY_VARIABLE} to the test buyer's private key: "0x" followed by 64 hex characters`,
    );
  }
  return {
    resource,
    input: parseInput(options.input),
    offer,
    network,
    price,
    priceText: `${amount} ${currency}`,
    buyerPrivateKey: buyerPrivateKey as `0x${string}`,
  };
}

function parseInput(text = '{}'): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Use the same error for invalid JSON and JSON values that aren't objects
  }
  if (!isRecord(value))
    throw refuse('--input must be a JSON object, such as \'{"city":"Berlin"}\'');
  return value;
}

// Return the transaction ID even if delivery or the receipt check fails.
// Without settlement confirmation from the gateway, return `undefined`.
async function purchase(
  plan: Plan,
  run: {
    readonly gatewayUrl: string;
    readonly adminToken: string | undefined;
    readonly fetchImpl: FetchLike;
    readonly sign: typeof import('../../payments/x402/client').createPaymentProof;
    readonly checks: DoctorCheck[];
    readonly io: Io;
  },
): Promise<string | undefined> {
  const { resource, offer, network, priceText } = plan;
  const { gatewayUrl, fetchImpl, checks, io } = run;
  const add = (name: string, status: DoctorCheck['status'], detail: string) =>
    checks.push({ name, status, detail });
  const invoke = async (timeoutMs: number, proof?: string): Promise<Answer> => {
    const response = await fetchImpl(
      `${gatewayUrl}/api/resources/${encodeURIComponent(resource.id)}/invoke`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(proof !== undefined ? { [PAYMENT_HEADER]: proof } : {}),
        },
        body: JSON.stringify(plan.input),
        // A redirect could send the signed payment to another host
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    return {
      status: response.status,
      headers: response.headers,
      // Keep the settlement header even if the connection drops mid-response
      body: await response.text().catch(() => undefined),
    };
  };

  // 1. Challenge
  let unpaid: Answer;
  try {
    unpaid = await invoke(REQUEST_TIMEOUT_MS);
  } catch (error) {
    add('Challenge', 'FAIL', `no answer from ${gatewayUrl}: ${failureText(error)}`);
    return undefined;
  }
  if (unpaid.status !== 402) {
    const problem =
      unpaid.status >= 200 && unpaid.status < 300
        ? 'the gateway delivered a paid resource without payment'
        : describeError(unpaid);
    add('Challenge', 'FAIL', `expected HTTP 402, got ${unpaid.status}: ${problem}`);
    return undefined;
  }
  const challenge = decodeProofJson(unpaid.headers.get(PAYMENT_REQUIRED_HEADER) ?? '');
  const accepts =
    isRecord(challenge) && Array.isArray(challenge['accepts']) ? challenge['accepts'] : [];
  const live = accepts.find((entry) => matchesPlan(entry, plan));
  if (live === undefined) {
    add(
      'Challenge',
      'FAIL',
      `none of the ${accepts.length} x402 offer(s) matches config: ${priceText} (${plan.price} base units of ${offer.asset}) on ${offer.network} to ${offer.payTo}. Restart the gateway if its config changed, or run doctor`,
    );
    return undefined;
  }
  add('Challenge', 'PASS', `HTTP 402 offers ${priceText} on ${network.displayName}, as configured`);

  // 2. Payment
  let proof: string;
  try {
    proof = await run.sign({
      buyerPrivateKey: plan.buyerPrivateKey,
      accepts: live,
      ...extensionsOf(challenge),
    });
  } catch {
    // The signer received the private key, so don't print its error
    add('Payment', 'FAIL', `could not sign with ${BUYER_KEY_VARIABLE}; nothing was charged`);
    return undefined;
  }
  // Keep progress on stderr so stdout stays valid JSON with `--json`
  io.stderr(`Paying ${priceText} on ${network.displayName} to ${offer.payTo}`);
  // Allow time for the backend call as well as the authorization window
  const window = Number(live['maxTimeoutSeconds']);
  const timeoutMs =
    REQUEST_TIMEOUT_MS +
    (Number.isFinite(window) ? Math.min(window, 3600) * 1000 : 0) +
    (resource.handler.timeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS);
  const unsure =
    'The payment may have been charged. Before testing again, find the attempt in GET /api/payment-attempts (needs server.adminToken): settled means it was charged. If it is unresolved, run agent-commerce reconcile';
  let paid: Answer;
  try {
    paid = await invoke(timeoutMs, proof);
  } catch (error) {
    add('Payment', 'FAIL', `no answer: ${failureText(error)}. ${unsure}`);
    return undefined;
  }
  const settlement = decodeProofJson(paid.headers.get(PAYMENT_RESPONSE_HEADER) ?? '');
  const transaction =
    isRecord(settlement) && settlement['success'] === true ? settlement['transaction'] : '';
  if (typeof transaction !== 'string' || transaction === '') {
    const problem = `HTTP ${paid.status}, ${describeError(paid)}`;
    add('Payment', 'FAIL', `${problem}. ${wasNotCharged(paid) ? 'Nothing was charged' : unsure}`);
    return undefined;
  }
  add(
    'Payment',
    'PASS',
    `${priceText} settled on ${network.displayName}, transaction=${transaction}`,
  );

  // 3. Response
  if (paid.status < 200 || paid.status > 299) {
    add(
      'Response',
      'FAIL',
      `HTTP ${paid.status}, ${describeError(paid)}. The buyer paid without receiving the resource`,
    );
  } else if (paid.body === undefined) {
    add('Response', 'FAIL', `HTTP ${paid.status}, but the connection ended before the full body`);
  } else {
    const type = paid.headers.get('content-type') ?? 'no content type';
    add('Response', 'PASS', `HTTP ${paid.status}, ${Buffer.byteLength(paid.body)} bytes, ${type}`);
  }

  // 4. Receipt
  checks.push(await receiptCheck(resource.id, transaction, gatewayUrl, run.adminToken, fetchImpl));
  return transaction;
}

// Sign only an exact EIP-3009 offer that matches the configured payment terms
function matchesPlan(entry: unknown, plan: Plan): entry is Record<string, unknown> {
  if (!isRecord(entry)) return false;
  const { scheme, network, asset, payTo, amount, extra } = entry;
  const method = isRecord(extra) ? extra['assetTransferMethod'] : undefined;
  return (
    scheme === 'exact' &&
    network === plan.offer.network &&
    amount === plan.price.toString() &&
    typeof asset === 'string' &&
    sameAddress(plan.network, asset, plan.offer.asset) &&
    typeof payTo === 'string' &&
    sameAddress(plan.network, payTo, plan.offer.payTo) &&
    (method === undefined || method === 'eip3009')
  );
}

// Echo the challenge extensions. When the gateway advertises redelivery,
// supply a fresh retry ID even if the resource makes it optional.
function extensionsOf(challenge: unknown): { extensions?: Record<string, unknown> } {
  const extensions = isRecord(challenge) ? challenge['extensions'] : undefined;
  if (!isRecord(extensions)) return {};
  const retry = extensions['payment-identifier'];
  if (!isRecord(retry) || !isRecord(retry['info'])) return { extensions };
  const info = { ...retry['info'], id: `test-${randomUUID()}` };
  return { extensions: { ...extensions, 'payment-identifier': { ...retry, info } } };
}

function errorEnvelope(
  answer: Answer,
): { readonly code: string; readonly message: string; readonly reason: unknown } | undefined {
  let body: unknown;
  try {
    body = JSON.parse(answer.body ?? '');
  } catch {
    return undefined;
  }
  if (!isRecord(body)) return undefined;
  const { code, message, details } = body;
  if (typeof code !== 'string' || typeof message !== 'string') return undefined;
  return { code, message, reason: isRecord(details) ? details['reason'] : undefined };
}

function describeError(answer: Answer): string {
  const error = errorEnvelope(answer);
  return error !== undefined ? `${error.code}: ${error.message}` : 'not an answer from the gateway';
}

// Without settlement confirmation, treat a 4xx or backend failure as uncharged
// only if the response has the gateway's error format. Other 5xx responses
// and lost replies leave the outcome uncertain. Check for signs of a replay
// before treating a refusal as evidence that the buyer wasn't charged.
function wasNotCharged(answer: Answer): boolean {
  const error = errorEnvelope(answer);
  if (error === undefined) return false;
  const { code, reason } = error;
  if (code === 'PAYMENT_REPLAYED' || RESENT_PAYMENT_REASONS.has(reason)) return false;
  return (
    (answer.status >= 400 && answer.status < 500) ||
    code === 'BACKEND_ERROR' ||
    code === 'BACKEND_TIMEOUT'
  );
}

// Match the resource and transaction against recent receipts for settled payments
async function receiptCheck(
  resourceId: string,
  transaction: string,
  gatewayUrl: string,
  adminToken: string | undefined,
  fetchImpl: FetchLike,
): Promise<DoctorCheck> {
  const name = 'Receipt';
  const { protocol, hostname } = new URL(gatewayUrl);
  if (adminToken === undefined) {
    return { name, status: 'WARN', detail: 'not checked: set server.adminToken to read receipts' };
  }
  if (protocol !== 'https:' && !isLikelyLocalOrPrivateHost(hostname)) {
    return {
      name,
      status: 'WARN',
      detail: 'not checked: the admin token is not sent over plain HTTP to a public host',
    };
  }
  let receipts: unknown;
  try {
    const response = await fetchImpl(`${gatewayUrl}/api/receipts?limit=500`, {
      headers: { authorization: `Bearer ${adminToken}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      return {
        name,
        status: 'WARN',
        detail: `not checked: GET /api/receipts answered HTTP ${response.status}`,
      };
    }
    const body: unknown = await response.json();
    receipts = isRecord(body) ? body['receipts'] : undefined;
  } catch (error) {
    return { name, status: 'WARN', detail: `not checked: ${failureText(error)}` };
  }
  const receipt = (Array.isArray(receipts) ? (receipts as CommerceReceipt[]) : []).find(
    (candidate) =>
      candidate.resourceId === resourceId &&
      candidate.payment?.status === 'settled' &&
      candidate.payment.externalReference === transaction,
  );
  return receipt !== undefined
    ? { name, status: 'PASS', detail: `${receipt.id} records the settled transaction` }
    : { name, status: 'FAIL', detail: 'the gateway has no receipt for the settled transaction' };
}

// Show the underlying error, such as ECONNREFUSED, when fetch reports "fetch failed"
function failureText(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return redactedErrorText(cause);
}
