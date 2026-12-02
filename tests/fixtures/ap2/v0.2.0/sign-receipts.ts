// Use the gateway's receipt builder and a fresh P-256 key to create signed.json.
// Run from the repository root, then pass the output to verify_receipts.py.
//
//   npx tsx tests/fixtures/ap2/v0.2.0/sign-receipts.ts > signed.json
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ap2Rejected } from '../../../../src/authorization/ap2/errors';
import {
  parseReceiptSigningKey,
  receiptReference,
} from '../../../../src/authorization/ap2/receipt-key';
import { createAp2Receipts } from '../../../../src/authorization/ap2/receipts';
import {
  type AuthorizationReceiptRecord,
  type CommerceError,
  NOOP_LOGGER,
} from '../../../../src/core';
import { AUTHORIZATION_RECEIPT_DETAIL } from '../../../../src/core/domain/wire';

/** Example receipt. An `error` value selects the `Error` shape. */
export interface ReceiptCase {
  readonly name: string;
  /** Mandate in `vectors.json` whose issuer-signed JWT is hashed for `reference` */
  readonly mandate: 'closedMandate' | 'closedMandateWithIssuer' | 'openMandate' | 'delegatedChain';
  readonly orderId?: string;
  readonly delivered?: boolean;
  readonly reason?: string;
  readonly error?: string;
}

/** Signing key, issuer, issued-at time and mandate vectors shared by the examples */
export interface SigningInputs {
  readonly signingKey: Readonly<Record<string, string>>;
  readonly issuer: string;
  readonly iat: number;
  readonly vectors: Readonly<Record<ReceiptCase['mandate'], string>>;
}

const TRANSACTION = 'txn_6f1c2a9e-4b7d-4c3a-9e21-5d8b0f3a7c64';
const REQUEST = 'req_fixture';

// Pair synthetic outcomes with SDK-minted mandates to cover each receipt shape
const CASES: readonly ReceiptCase[] = [
  { name: 'success', mandate: 'closedMandate', orderId: TRANSACTION, delivered: true },
  {
    name: 'successUndelivered',
    mandate: 'closedMandateWithIssuer',
    orderId: TRANSACTION,
    delivered: false,
  },
  {
    name: 'invalidCredential',
    mandate: 'closedMandate',
    reason: 'expired',
    error: 'invalid_credential',
  },
  {
    name: 'invalidMandate',
    mandate: 'closedMandateWithIssuer',
    reason: 'checkout_binding_failed',
    error: 'invalid_mandate',
  },
  {
    name: 'unresolvedConstraint',
    mandate: 'delegatedChain',
    reason: 'unsupported_mandate_type',
    error: 'unresolved_constraint',
  },
];

/** Sign a `Success` with `issue` or attach an `Error` receipt to a refusal */
export async function signReceipt(entry: ReceiptCase, inputs: SigningInputs): Promise<string> {
  const at = new Date(inputs.iat * 1000);
  const receipts = createAp2Receipts({
    key: parseReceiptSigningKey(
      JSON.stringify(inputs.signingKey),
      { mandateIssuers: [], checkoutIssuers: [] },
      'signingKey',
    ),
    issuer: inputs.issuer,
    store: {
      putAuthorizationReceipt: async (record: AuthorizationReceiptRecord) => record,
      getAuthorizationReceipt: async () => undefined,
      getAuthorizationHoldState: async () => undefined,
    },
    clock: { now: () => at, nowIso: () => at.toISOString(), monotonicMs: () => 0 },
    logger: NOOP_LOGGER,
  });
  const presentation = inputs.vectors[entry.mandate];
  let receipt: unknown;
  if (entry.error === undefined) {
    const issued = await receipts.issue(`sha256:${receiptReference(presentation)}`, {
      requestId: REQUEST,
      transactionId: entry.orderId ?? '',
      delivered: entry.delivered ?? true,
    });
    receipt = issued.receipt;
  } else {
    const context = { requestId: REQUEST, fromSignedContent: true };
    const refused = ap2Rejected(entry.reason as never, context, entry.error as never);
    const attached = (await receipts.attach(refused, presentation, context)) as CommerceError;
    receipt = attached.details?.[AUTHORIZATION_RECEIPT_DETAIL];
  }
  if (typeof receipt !== 'string') throw new Error(`no receipt was signed for ${entry.name}`);
  return receipt;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const sdk = JSON.parse(readFileSync(new URL('vectors.json', import.meta.url), 'utf8'));
  const signingKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
    format: 'jwk',
  }) as Record<string, string>;
  const { kty, crv, x, y, d } = signingKey;
  const inputs: SigningInputs = {
    signingKey: { kty, crv, x, y, d } as Record<string, string>,
    issuer: 'https://merchant.example',
    iat: sdk.now,
    vectors: sdk.vectors,
  };
  const receipts = [];
  for (const entry of CASES) receipts.push({ ...entry, receipt: await signReceipt(entry, inputs) });
  const { vectors: _vectors, ...rest } = inputs;
  const fixture = { label: 'LOCAL DEVELOPMENT ONLY - DO NOT FUND', ...rest, receipts };
  process.stdout.write(`${JSON.stringify(fixture, null, 2)}\n`);
}
