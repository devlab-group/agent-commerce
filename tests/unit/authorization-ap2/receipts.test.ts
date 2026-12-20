// Check when AP2 issues Checkout Receipts, what they contain and how they are stored and reused
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { createLocalJWKSet, jwtVerify, SignJWT } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AP2_CHECKOUT_PROFILE } from '../../../src/authorization/ap2/constants';
import { withDetails } from '../../../src/authorization/ap2/errors';
import { computeInputHash } from '../../../src/authorization/ap2/profile';
import {
  type Ap2AuthorizationProvider,
  createAp2AuthorizationProvider,
} from '../../../src/authorization/ap2/provider';
import {
  parseReceiptSigningKey,
  receiptReference,
} from '../../../src/authorization/ap2/receipt-key';
import { createAp2Receipts } from '../../../src/authorization/ap2/receipts';
import type { Ap2TrustedKey, EnabledAp2Config } from '../../../src/authorization/ap2/types';
import { createAp2MandateVerifier } from '../../../src/authorization/ap2/verifier';
import {
  type AuthorizationVerificationContext,
  CommerceError,
  isCommerceError,
  type Logger,
  type PaymentRequirement,
  type ReceiptStore,
} from '../../../src/core';
import { buildWellKnownDocument } from '../../../src/gateway/well-known';
import { createSqliteReceiptStore, type SqliteReceiptStore } from '../../../src/storage/receipts';
import { makeGatewayConfig } from '../gateway/helpers';
import {
  assemblePresentation,
  CHECKOUT_ISSUER,
  checkoutPayload,
  createParties,
  disclosure,
  fixedClock,
  type MandateOptions,
  mintMandate,
  mintMandateParts,
  NOW,
  NOW_SECONDS,
  type Party,
  signCheckoutJwt,
} from './fixtures';

const RESOURCE_ID = 'market_report';
const INPUT = { city: 'Berlin' };
const ISSUER = 'https://receipts.merchant.example';
const TRANSACTION_ID = 'txn_01KRECEIPT';
const SIGNING_KEY = JSON.stringify(
  generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }),
);

const schemaAt = (path: string) =>
  JSON.parse(readFileSync(`tests/fixtures/ap2/v0.2.0/schemas/${path}`, 'utf8'));
const ajv = new Ajv2020();
// Register the status schema at the URI named by the receipt schema's `$ref`
ajv.addSchema(
  schemaAt('types/receipt_status.json'),
  'https://ap2-protocol.org/schemas/types/receipt_status.json',
);
const validReceipt = ajv.compile(schemaAt('checkout_receipt.json'));

const sdk = JSON.parse(readFileSync('tests/fixtures/ap2/v0.2.0/vectors.json', 'utf8')) as {
  readonly now: number;
  readonly providerIssuer: string;
  readonly mandateAudience: string;
  readonly keys: { readonly provider: Ap2TrustedKey; readonly merchant: Ap2TrustedKey };
  readonly vectors: Readonly<Record<string, string>>;
};

let parties: Party;
let inputHash: string;
let store: SqliteReceiptStore;
const key = parseReceiptSigningKey(
  SIGNING_KEY,
  { mandateIssuers: [], checkoutIssuers: [] },
  'signingKey',
);
const jwks = createLocalJWKSet({
  keys: [{ ...key.publicJwk, kid: key.kid, alg: 'ES256', use: 'sig' }],
});

beforeAll(async () => {
  parties = await createParties();
  inputHash = computeInputHash(INPUT);
});

beforeEach(async () => {
  store = createSqliteReceiptStore({ path: ':memory:' });
  await store.init();
});

afterEach(async () => {
  await store.close();
});

function config(overrides: Partial<EnabledAp2Config> = {}): EnabledAp2Config {
  return {
    enabled: true,
    specVersion: '0.2.0',
    mode: 'direct',
    trust: { mandateIssuers: parties.mandateIssuers, checkoutIssuers: parties.checkoutIssuers },
    clockSkewSeconds: 60,
    receipts: { signingKey: SIGNING_KEY, issuer: ISSUER },
    ...overrides,
  };
}

function capturingLogger(): Logger & { lines: { level: string; msg?: string }[] } {
  const lines: { level: string; msg?: string }[] = [];
  const at =
    (level: string) =>
    (_obj: Record<string, unknown>, msg?: string): void => {
      lines.push({ level, ...(msg !== undefined ? { msg } : {}) });
    };
  const logger = {
    lines,
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: () => logger,
  };
  return logger;
}

function provider(
  overrides: Partial<EnabledAp2Config> = {},
  options: { clock?: ReturnType<typeof fixedClock>; target?: ReceiptStore; logger?: Logger } = {},
): Ap2AuthorizationProvider {
  return createAp2AuthorizationProvider({
    config: config(overrides),
    clock: options.clock ?? fixedClock(),
    store: options.target ?? store,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
}

const requirement: PaymentRequirement = {
  id: 'pr-1',
  requestId: 'req-1',
  resourceId: RESOURCE_ID,
  provider: 'x402',
  amount: '0.01',
  currency: 'USDC',
  destination: '0xMERCHANT',
  challenge: { provider: 'x402', version: '2', accepts: [] },
};

function context(payload: string, input: unknown = INPUT): AuthorizationVerificationContext {
  return {
    requestId: 'req-1',
    resourceId: RESOURCE_ID,
    input,
    submission: { method: 'ap2', payload },
    requirement,
  };
}

// Sign a checkout JWT for the purchase described by `requirement`
function checkoutJwt(overrides: Record<string, unknown> = {}): Promise<string> {
  return signCheckoutJwt(
    parties.checkoutSigner,
    checkoutPayload({
      agent_commerce: {
        profile: AP2_CHECKOUT_PROFILE,
        resource_id: RESOURCE_ID,
        input_hash: inputHash,
        amount: '0.01',
        currency: 'USDC',
        payment_method: 'x402',
        destination: '0xMERCHANT',
      },
      ...overrides,
    }),
  );
}

async function mandate(options: MandateOptions = {}): Promise<string> {
  return mintMandate(parties.mandateSigner, await checkoutJwt(), options);
}

async function refusal(run: Promise<unknown>): Promise<CommerceError> {
  try {
    await run;
  } catch (error) {
    expect(isCommerceError(error)).toBe(true);
    return error as CommerceError;
  }
  return expect.unreachable('expected a refusal') as never;
}

// Verify with the public JWK and validate the receipt claims against the schema
async function readReceipt(receipt: unknown): Promise<Record<string, unknown>> {
  expect(typeof receipt).toBe('string');
  const { payload, protectedHeader } = await jwtVerify(receipt as string, jwks);
  expect(protectedHeader).toEqual({ alg: 'ES256', typ: 'JWT', kid: key.kid });
  expect(validReceipt(payload), JSON.stringify(validReceipt.errors)).toBe(true);
  expect(Object.values(payload)).not.toContain(null);
  if (payload['status'] === 'Success') {
    expect(payload).not.toHaveProperty('error');
    expect(payload).not.toHaveProperty('error_description');
  } else {
    expect(payload).not.toHaveProperty('order_id');
  }
  return payload;
}

async function expectRefusalReceipt(
  presentation: string,
  expected: { reason: string; error: string; stored: boolean },
  overrides: Partial<EnabledAp2Config> = {},
): Promise<CommerceError> {
  const error = await refusal(provider(overrides).verifyAndReserve(context(presentation)));
  expect(error.code).toBe('AUTHORIZATION_INVALID');
  expect(error.details).toMatchObject({
    method: 'ap2',
    reason: expected.reason,
    ap2Error: expected.error,
  });
  const reference = receiptReference(presentation);
  expect(await readReceipt(error.details?.['authorizationReceipt'])).toEqual({
    status: 'Error',
    iss: ISSUER,
    iat: NOW_SECONDS,
    reference,
    error: expected.error,
    error_description: error.message,
  });
  const row = await store.getAuthorizationReceipt(reference);
  if (expected.stored) {
    expect(row).toEqual({
      method: 'ap2',
      reference,
      status: 'error',
      error: expected.error,
      reason: expected.reason,
      receipt: error.details?.['authorizationReceipt'],
      createdAt: NOW.toISOString(),
    });
  } else {
    expect(row).toBeUndefined();
  }
  return error;
}

async function expectNoReceipt(presentation: string, reason: string, at = fixedClock()) {
  const error = await refusal(provider({}, { clock: at }).verifyAndReserve(context(presentation)));
  expect(error.code).toBe('AUTHORIZATION_INVALID');
  expect(error.details).toEqual({ method: 'ap2', reason });
  expect(await store.getAuthorizationReceipt(receiptReference(presentation))).toBeUndefined();
}

describe('the receipt reference', () => {
  // Each pair contains the v0.2.0 SDK digest and the RFC 9901 `sd_hash`
  // digest described by the AP2 spec.
  const PINNED = {
    closedMandate: [
      '5__h3uts8E3TCY4ysax_lHk0UDwb5sAEJdATBR5qUVk',
      'J6sPq3Y0hbRKNifFKBrW-14QEdfcbELROAj9ovrAHYg',
    ],
    closedMandateWithIssuer: [
      'HrqB5dPRI8d1tprss6oR212Eas0EMHn4GrXFcMY-GXg',
      'vA4Jhfxud_zvOGcOXPe1bT4zLqklUjPYfJ8LllSmz7I',
    ],
    openMandate: [
      'oXoHauXnvUggEZhYyM37wpD50aInLDCFbV4AjNffEe0',
      's2-zESvi78RkXdugLPRwWS0DoBltNtnSNkF84v5FuXA',
    ],
    delegatedChain: [
      'Qw_XXO-D-Vm7Y-Iml-LPi7M5j0GYv-b_EJlfhRzC588',
      'X-6WJIRGs39e2GEwEBfo-nn-xgKNWrk5xW2y7vVvqFY',
    ],
  } as const;

  // Hash the last delegation segment through its final `~`
  const sdHashForm = (presentation: string) => {
    const segment = presentation.split('~~').at(-1) as string;
    const input = segment.slice(0, segment.lastIndexOf('~') + 1);
    return createHash('sha256').update(input).digest('base64url');
  };

  it.each(Object.entries(PINNED))('is the SDK form for %s, not the sd_hash form', (name, pins) => {
    const [sdkForm, specForm] = pins;
    const presentation = sdk.vectors[name] as string;
    expect(receiptReference(presentation)).toBe(sdkForm);
    expect(sdHashForm(presentation)).toBe(specForm);
    expect(sdkForm).not.toBe(specForm);
  });

  it.each(['closedMandate', 'closedMandateWithIssuer'])(
    'equals the mandate reference of an accepted %s without its prefix',
    async (name) => {
      const verifier = createAp2MandateVerifier({
        config: {
          ...config(),
          trust: {
            mandateIssuers: [
              {
                issuer: sdk.providerIssuer,
                audience: sdk.mandateAudience,
                keys: [sdk.keys.provider],
              },
            ],
            checkoutIssuers: [
              { issuer: CHECKOUT_ISSUER, audience: 'agent-commerce', keys: [sdk.keys.merchant] },
            ],
          },
        },
        clock: fixedClock(new Date(sdk.now * 1000)),
      });
      const presentation = sdk.vectors[name] as string;
      const { reference } = await verifier.verify(presentation);
      expect(reference).toBe(`sha256:${receiptReference(presentation)}`);
    },
  );
});

describe('refusal receipts', () => {
  describe('before the signature verified: signed, not stored', () => {
    it('for a JWT that does not decode', async () => {
      await expectRefusalReceipt('not-a-jwt~', {
        reason: 'malformed_presentation',
        error: 'invalid_credential',
        stored: false,
      });
    });

    it('for a JWT declaring a digest other than sha-256', async () => {
      await expectRefusalReceipt(await mandate({ payloadOverrides: { _sd_alg: 'sha-512' } }), {
        reason: 'malformed_presentation',
        error: 'invalid_credential',
        stored: false,
      });
    });

    it.each([
      ['untrusted_issuer', { payloadOverrides: { iss: 'https://stranger.example' } }],
      ['unknown_key', { header: { kid: 'unlisted-key' } }],
    ] as const)('for %s', async (reason, options) => {
      await expectRefusalReceipt(await mandate(options), {
        reason,
        error: 'invalid_credential',
        stored: false,
      });
    });

    it('for invalid_signature', async () => {
      const forged = await mintMandate(parties.stranger, await checkoutJwt(), {
        header: { kid: parties.mandateSigner.kid },
      });
      await expectRefusalReceipt(forged, {
        reason: 'invalid_signature',
        error: 'invalid_credential',
        stored: false,
      });
    });

    it('for a required audience the JWT lacks', async () => {
      await expectRefusalReceipt(
        await mandate({ payloadOverrides: { aud: undefined } }),
        { reason: 'invalid_claims', error: 'invalid_credential', stored: false },
        { requireMandateAudience: true },
      );
    });

    it('for a JWT that is a delegation hop', async () => {
      await expectRefusalReceipt(await mandate({ header: { typ: 'kb+sd-jwt' } }), {
        reason: 'unsupported_mandate_type',
        error: 'unresolved_constraint',
        stored: false,
      });
    });

    it("for the SDK's delegation chain, whose leaf is a hop", async () => {
      await expectRefusalReceipt(sdk.vectors['delegatedChain'] as string, {
        reason: 'unsupported_mandate_type',
        error: 'unresolved_constraint',
        stored: false,
      });
    });
  });

  describe('after the signature verified: signed and stored', () => {
    it.each([
      ['expired', 'invalid_credential', { payloadOverrides: { exp: NOW_SECONDS - 120 } }],
      ['invalid_claims', 'invalid_credential', { mandateOverrides: { exp: 'soon' } }],
      ['expired', 'invalid_credential', { mandateOverrides: { exp: NOW_SECONDS - 120 } }],
      [
        'unsupported_mandate_type',
        'unresolved_constraint',
        { mandateOverrides: { vct: 'mandate.checkout.open.1' } },
      ],
      [
        'unsupported_mandate_type',
        'unresolved_constraint',
        { mandateOverrides: { constraints: [] } },
      ],
      [
        'unsupported_mandate_type',
        'unresolved_constraint',
        { mandateOverrides: { cnf: { kid: 'shopping-agent-key' } } },
      ],
      [
        'unsupported_mandate_type',
        'invalid_mandate',
        { mandateOverrides: { vct: 'mandate.payment.1' } },
      ],
    ] as const)('for %s (%s) of the mandate', async (reason, error, options) => {
      await expectRefusalReceipt(await mandate(options as MandateOptions), {
        reason,
        error,
        stored: true,
      });
    });

    it('for a checkout JWT whose hash the mandate does not carry', async () => {
      const presentation = await mandate({
        mandateOverrides: { checkout_hash: createHash('sha256').update('x').digest('base64url') },
      });
      await expectRefusalReceipt(presentation, {
        reason: 'checkout_binding_failed',
        error: 'invalid_mandate',
        stored: true,
      });
    });

    it('for a checkout JWT that is expired', async () => {
      const presentation = await mintMandate(
        parties.mandateSigner,
        await checkoutJwt({ exp: NOW_SECONDS - 120 }),
      );
      await expectRefusalReceipt(presentation, {
        reason: 'checkout_binding_failed',
        error: 'invalid_credential',
        stored: true,
      });
    });
  });

  describe('against configured trust, keys or audience: signed, not stored', () => {
    it('for a mandate addressed to another audience, which buys once that audience is configured', async () => {
      const presentation = await mandate({ payloadOverrides: { aud: 'elsewhere' } });
      await expectRefusalReceipt(presentation, {
        reason: 'wrong_audience',
        error: 'invalid_credential',
        stored: false,
      });
      const mandateIssuers = parties.mandateIssuers.map((entry) => ({
        ...entry,
        audience: 'elsewhere',
      }));
      await expect(
        provider({
          trust: { mandateIssuers, checkoutIssuers: parties.checkoutIssuers },
        }).verifyAndReserve(context(presentation)),
      ).resolves.toMatchObject({ status: 'verified' });
    });

    it('for a checkout JWT for another audience', async () => {
      const presentation = await mintMandate(
        parties.mandateSigner,
        await checkoutJwt({ aud: 'elsewhere' }),
      );
      await expectRefusalReceipt(presentation, {
        reason: 'checkout_binding_failed',
        error: 'invalid_credential',
        stored: false,
      });
    });

    it('for a checkout JWT signed with a key other than the configured one', async () => {
      const forged = await signCheckoutJwt(
        parties.stranger,
        checkoutPayload({ agent_commerce: { profile: AP2_CHECKOUT_PROFILE } }),
        { kid: parties.checkoutSigner.kid },
      );
      await expectRefusalReceipt(await mintMandate(parties.mandateSigner, forged), {
        reason: 'checkout_binding_failed',
        error: 'invalid_credential',
        stored: false,
      });
    });

    it('for a checkout JWT from an untrusted issuer, which buys once that issuer is trusted', async () => {
      const presentation = await mintMandate(
        parties.mandateSigner,
        await checkoutJwt({ iss: 'https://stranger.example' }),
      );
      await expectRefusalReceipt(presentation, {
        reason: 'untrusted_issuer',
        error: 'invalid_credential',
        stored: false,
      });
      const checkoutIssuers = parties.checkoutIssuers.map((entry) => ({
        ...entry,
        issuer: 'https://stranger.example',
      }));
      await expect(
        provider({
          trust: { mandateIssuers: parties.mandateIssuers, checkoutIssuers },
        }).verifyAndReserve(context(presentation)),
      ).resolves.toMatchObject({ status: 'verified' });
    });
  });
});

describe('a refusal of a held or spent mandate', () => {
  const expiresSoon = { payloadOverrides: { exp: NOW_SECONDS + 10 } };
  const afterExpiry = fixedClock(new Date(NOW.getTime() + 120_000));
  const purchase = { requestId: 'req-1', transactionId: TRANSACTION_ID, delivered: true };

  it.each([
    ['reserved', async () => {}],
    [
      'consumed',
      (ap2: Ap2AuthorizationProvider, id: string) =>
        ap2.consume(id, { requestId: 'req-1', resourceId: RESOURCE_ID }),
    ],
    [
      'uncertain',
      (ap2: Ap2AuthorizationProvider, id: string) =>
        ap2.markUncertain(id, { requestId: 'req-1', resourceId: RESOURCE_ID }),
    ],
  ] as const)('gets no Error receipt while the hold is %s', async (_state, settle) => {
    const presentation = await mandate(expiresSoon);
    const ap2 = provider();
    const { reservationId } = await ap2.verifyAndReserve(context(presentation));
    await settle(ap2, reservationId);

    const late = await refusal(
      provider({}, { clock: afterExpiry }).verifyAndReserve(context(presentation)),
    );
    expect(late.details).toEqual({ method: 'ap2', reason: 'expired' });
    expect(await store.getAuthorizationReceipt(receiptReference(presentation))).toBeUndefined();
  });

  it('keeps the Success a reserved purchase signs after a late refusal', async () => {
    const presentation = await mandate(expiresSoon);
    const ap2 = provider();
    const { reservationId } = await ap2.verifyAndReserve(context(presentation));
    await refusal(provider({}, { clock: afterExpiry }).verifyAndReserve(context(presentation)));

    await ap2.consume(reservationId, { requestId: 'req-1', resourceId: RESOURCE_ID });
    const issued = await ap2.receipts?.issue(reservationId, purchase);

    expect((await readReceipt(issued?.receipt))['status']).toBe('Success');
    const again = await refusal(
      provider({}, { clock: afterExpiry }).verifyAndReserve(context(presentation)),
    );
    expect(again.code).toBe('AUTHORIZATION_REPLAYED');
    expect(again.details?.['authorizationReceipt']).toBe(issued?.receipt);
  });

  it('stores an Error for a mandate whose hold was released', async () => {
    const presentation = await mandate(expiresSoon);
    const ap2 = provider();
    const { reservationId } = await ap2.verifyAndReserve(context(presentation));
    await ap2.release(reservationId, { requestId: 'req-1', resourceId: RESOURCE_ID });

    const late = await refusal(
      provider({}, { clock: afterExpiry }).verifyAndReserve(context(presentation)),
    );
    expect(late.details).toMatchObject({ reason: 'expired', ap2Error: 'invalid_credential' });
    expect(await store.getAuthorizationReceipt(receiptReference(presentation))).toMatchObject({
      status: 'error',
      reason: 'expired',
    });
  });

  it('gets no receipt when the hold cannot be read', async () => {
    const logger = capturingLogger();
    const broken = Object.assign(Object.create(store), {
      getAuthorizationHoldState: async () => {
        throw new Error('disk gone');
      },
    }) as ReceiptStore;
    const presentation = await mandate({ payloadOverrides: { exp: NOW_SECONDS - 120 } });

    const error = await refusal(
      provider({}, { target: broken, logger }).verifyAndReserve(context(presentation)),
    );

    expect(error.details).toEqual({ method: 'ap2', reason: 'expired' });
    expect(await store.getAuthorizationReceipt(receiptReference(presentation))).toBeUndefined();
    expect(logger.lines.map((line) => line.level)).toEqual(['error']);
  });
});

describe('refusals another request could pass get no receipt', () => {
  it('then the genuine presentation buys', async () => {
    const parts = await mintMandateParts(parties.mandateSigner, await checkoutJwt());
    const genuine = [parts.mandateDisclosure, parts.checkoutDisclosure];
    const kbJwt = await new SignJWT({ nonce: 'n' })
      .setProtectedHeader({ alg: 'ES256', typ: 'kb+jwt' })
      .sign(parties.stranger.privateKey);
    const other = await mintMandateParts(parties.mandateSigner, await checkoutJwt());
    const unreadable = Buffer.from('not json', 'utf8').toString('base64url');
    const cases: readonly (readonly [string, string])[] = [
      [
        assemblePresentation(parts.signedToken, [...genuine, disclosure('salt-x', 'extra', 1)]),
        'malformed_presentation',
      ],
      [assemblePresentation(parts.signedToken, [...genuine, unreadable]), 'malformed_presentation'],
      [
        assemblePresentation(parts.signedToken, [...genuine, parts.checkoutDisclosure]),
        'malformed_presentation',
      ],
      [assemblePresentation(parts.signedToken, [parts.mandateDisclosure]), 'invalid_claims'],
      // The mandate element supplies the digest for the checkout disclosure
      [
        assemblePresentation(parts.signedToken, [parts.checkoutDisclosure]),
        'malformed_presentation',
      ],
      [`${assemblePresentation(parts.signedToken, genuine)}${kbJwt}`, 'unsupported_mandate_type'],
      [
        `${assemblePresentation(other.signedToken, [other.mandateDisclosure])}~${assemblePresentation(parts.signedToken, genuine)}`,
        'unsupported_mandate_type',
      ],
    ];
    for (const [presentation, reason] of cases) await expectNoReceipt(presentation, reason);

    const mismatch = await refusal(
      provider().verifyAndReserve(
        context(assemblePresentation(parts.signedToken, genuine), { city: 'Paris' }),
      ),
    );
    expect(mismatch.details).toEqual({ method: 'ap2', reason: 'purchase_mismatch' });
    expect(await store.getAuthorizationReceipt(receiptReference(parts.signedToken))).toBe(
      undefined,
    );

    const bought = await provider().verifyAndReserve(
      context(assemblePresentation(parts.signedToken, genuine)),
    );
    expect(bought.reference).toBe(`sha256:${receiptReference(parts.signedToken)}`);
  });

  it.each([
    [
      'a mandate with a future nbf',
      { payloadOverrides: { nbf: NOW_SECONDS + 120 } },
      {},
      'expired',
    ],
    [
      'a mandate with a future iat',
      { payloadOverrides: { iat: NOW_SECONDS + 120 } },
      {},
      'expired',
    ],
    [
      'mandate content with a future nbf',
      { mandateOverrides: { nbf: NOW_SECONDS + 120 } },
      {},
      'expired',
    ],
    ['a checkout JWT with a future nbf', {}, { nbf: NOW_SECONDS + 120 }, 'checkout_binding_failed'],
    ['a checkout JWT with a future iat', {}, { iat: NOW_SECONDS + 120 }, 'expired'],
  ] as const)('for %s, which buys once valid', async (_label, options, checkout, reason) => {
    const presentation = await mintMandate(
      parties.mandateSigner,
      await checkoutJwt(checkout),
      options,
    );
    await expectNoReceipt(presentation, reason);
    const later = fixedClock(new Date(NOW.getTime() + 90_000));
    await expect(
      provider({}, { clock: later }).verifyAndReserve(context(presentation)),
    ).resolves.toMatchObject({ status: 'verified' });
  });

  it('for a required expiry this presentation does not disclose', async () => {
    const parts = await mintMandateParts(parties.mandateSigner, await checkoutJwt(), {
      payloadOverrides: { exp: undefined },
      disclosable: { exp: NOW_SECONDS + 300 },
    });
    const withheld = assemblePresentation(parts.signedToken, [
      parts.mandateDisclosure,
      parts.checkoutDisclosure,
    ]);
    const strict = provider({ requireMandateExpiry: true });
    const error = await refusal(strict.verifyAndReserve(context(withheld)));
    expect(error.details).toEqual({ method: 'ap2', reason: 'invalid_claims' });
    await expect(
      strict.verifyAndReserve(context(`${withheld}${parts.optional['exp'] as string}~`)),
    ).resolves.toMatchObject({ status: 'verified' });
  });

  it('for a vct this presentation does not disclose', async () => {
    const parts = await mintMandateParts(parties.mandateSigner, await checkoutJwt(), {
      mandateOverrides: { vct: undefined },
      disclosable: { vct: 'mandate.checkout.1' },
    });
    const withheld = assemblePresentation(parts.signedToken, [
      parts.mandateDisclosure,
      parts.checkoutDisclosure,
    ]);
    await expectNoReceipt(withheld, 'unsupported_mandate_type');
    await expect(
      provider().verifyAndReserve(context(`${withheld}${parts.optional['vct'] as string}~`)),
    ).resolves.toMatchObject({ status: 'verified' });
  });

  it('for an empty authorization', async () => {
    const error = await refusal(provider().verifyAndReserve(context('')));
    expect(error.details).toEqual({ method: 'ap2', reason: 'malformed_presentation' });
  });
});

describe('the stored outcome, read before verification', () => {
  it('repeats a stored refusal with the same receipt, whatever the disclosures', async () => {
    const parts = await mintMandateParts(parties.mandateSigner, await checkoutJwt(), {
      payloadOverrides: { exp: NOW_SECONDS - 120 },
      disclosable: { note: 'optional' },
    });
    const first = await refusal(
      provider().verifyAndReserve(
        context(assemblePresentation(parts.signedToken, [parts.mandateDisclosure])),
      ),
    );
    const again = await refusal(
      provider({ trust: { mandateIssuers: [], checkoutIssuers: [] } }).verifyAndReserve(
        context(assemblePresentation(parts.signedToken, [parts.checkoutDisclosure])),
      ),
    );
    expect(again.code).toBe(first.code);
    expect(again.message).toBe(first.message);
    expect(again.details).toEqual(first.details);
  });

  it('finds nothing for another JWT with the same content', async () => {
    const options = { payloadOverrides: { exp: NOW_SECONDS - 120 } };
    const first = await refusal(provider().verifyAndReserve(context(await mandate(options))));
    const other = await mandate(options);
    expect(await store.getAuthorizationReceipt(receiptReference(other))).toBeUndefined();
    const second = await refusal(provider().verifyAndReserve(context(other)));
    expect(second.details?.['authorizationReceipt']).not.toBe(
      first.details?.['authorizationReceipt'],
    );
  });

  it.each([true, false])(
    'answers a mandate whose payment settled (delivered: %s) as replayed, with its receipt',
    async (delivered) => {
      const presentation = await mandate();
      const ap2 = provider();
      const { reservationId } = await ap2.verifyAndReserve(context(presentation));
      await ap2.consume(reservationId, { requestId: 'req-1', resourceId: RESOURCE_ID });
      const issued = await ap2.receipts?.issue(reservationId, {
        requestId: 'req-1',
        transactionId: TRANSACTION_ID,
        delivered,
      });
      const error = await refusal(provider().verifyAndReserve(context(presentation)));
      expect(error.code).toBe('AUTHORIZATION_REPLAYED');
      expect(error.details).toEqual({
        method: 'ap2',
        reason: 'replayed',
        state: 'consumed',
        authorizationReceipt: issued?.receipt,
      });
    },
  );

  it('reports a store it cannot read as unavailable', async () => {
    const broken = Object.assign(Object.create(store), {
      getAuthorizationReceipt: async () => {
        throw new Error('disk gone');
      },
    }) as ReceiptStore;
    const error = await refusal(
      provider({}, { target: broken }).verifyAndReserve(context(await mandate())),
    );
    expect(error.code).toBe('AUTHORIZATION_PROVIDER_UNAVAILABLE');
  });

  it('reports a stored refusal with an unknown reason as unavailable', async () => {
    const presentation = await mandate();
    await store.putAuthorizationReceipt({
      method: 'ap2',
      reference: receiptReference(presentation),
      status: 'error',
      error: 'invalid_credential',
      reason: 'from_a_later_release',
      receipt: 'x.y.z',
      createdAt: NOW.toISOString(),
    });
    const error = await refusal(provider().verifyAndReserve(context(presentation)));
    expect(error.code).toBe('AUTHORIZATION_PROVIDER_UNAVAILABLE');
  });
});

describe('final receipts', () => {
  const settled = (delivered: boolean) => ({
    requestId: 'req-1',
    transactionId: TRANSACTION_ID,
    delivered,
  });

  async function reserved(ap2: Ap2AuthorizationProvider): Promise<string> {
    return (await ap2.verifyAndReserve(context(await mandate()))).reservationId;
  }

  it('verifies against the key and issuer the well-known document publishes', async () => {
    const ap2 = provider();
    const issued = await ap2.receipts?.issue(await reserved(ap2), settled(true));
    const document = buildWellKnownDocument({
      config: makeGatewayConfig(),
      paymentProviders: [],
      authorizationProviders: [ap2],
      store,
      adapters: [],
    });
    const published = document.authorization?.ap2.receipts;
    if (published === undefined) throw new Error('the document publishes no receipt key');

    const { payload } = await jwtVerify(
      issued?.receipt as string,
      createLocalJWKSet({ keys: [...published.keys] }),
      { issuer: published.issuer },
    );
    expect(payload['iss']).toBe(ISSUER);
    // Check that discovery omits the private key material
    expect(JSON.stringify(document)).not.toContain(JSON.parse(SIGNING_KEY).d);
  });

  it('signs and stores Success with the transaction as order_id', async () => {
    const ap2 = provider();
    const reservationId = await reserved(ap2);
    const issued = await ap2.receipts?.issue(reservationId, settled(true));
    const reference = reservationId.slice('sha256:'.length);
    expect(issued?.storeFailed).toBe(false);
    expect(await readReceipt(issued?.receipt)).toEqual({
      status: 'Success',
      iss: ISSUER,
      iat: NOW_SECONDS,
      reference,
      order_id: TRANSACTION_ID,
    });
    expect(await store.getAuthorizationReceipt(reference)).toEqual({
      method: 'ap2',
      reference,
      status: 'success',
      transactionId: TRANSACTION_ID,
      receipt: issued?.receipt,
      createdAt: NOW.toISOString(),
    });
  });

  it('signs Success marked undelivered when the buyer never received the response', async () => {
    const ap2 = provider();
    const reservationId = await reserved(ap2);
    const issued = await ap2.receipts?.issue(reservationId, settled(false));
    const reference = reservationId.slice('sha256:'.length);
    // An `Error` would tell an AP2 agent the mandate is unspent
    expect(await readReceipt(issued?.receipt)).toEqual({
      status: 'Success',
      iss: ISSUER,
      iat: NOW_SECONDS,
      reference,
      order_id: TRANSACTION_ID,
      agent_commerce: { delivered: false },
    });
    expect(await store.getAuthorizationReceipt(reference)).toMatchObject({
      status: 'success',
      transactionId: TRANSACTION_ID,
      receipt: issued?.receipt,
    });
  });

  it('keeps the first stored receipt, warns and returns it to a later issuance', async () => {
    const logger = capturingLogger();
    const ap2 = provider({}, { logger });
    const reservationId = await reserved(ap2);
    const success = await ap2.receipts?.issue(reservationId, settled(true));
    const late = await ap2.receipts?.issue(reservationId, settled(false));
    expect(late).toEqual({ receipt: success?.receipt, storeFailed: false });
    const stored = await store.getAuthorizationReceipt(reservationId.slice('sha256:'.length));
    expect(stored?.receipt).toBe(success?.receipt);
    expect(logger.lines.filter((line) => line.level === 'warn')).toHaveLength(1);
  });

  it('answers a refusal with the outcome another request stored first', async () => {
    const receipts = createAp2Receipts({
      key,
      issuer: ISSUER,
      store,
      clock: fixedClock(),
      logger: capturingLogger(),
    });
    const presentation = await mandate({ payloadOverrides: { exp: NOW_SECONDS - 120 } });
    const reference = receiptReference(presentation);
    const verifier = createAp2MandateVerifier({ config: config(), clock: fixedClock() });
    const thrown = await refusal(verifier.verify(presentation));
    // Simulate a receipt stored by another request during verification
    await store.putAuthorizationReceipt({
      method: 'ap2',
      reference,
      status: 'success',
      transactionId: TRANSACTION_ID,
      receipt: 'stored.success.jws',
      createdAt: NOW.toISOString(),
    });

    const attached = (await receipts.attach(thrown, presentation, {})) as CommerceError;

    expect(attached.code).toBe('AUTHORIZATION_REPLAYED');
    expect(attached.details).toEqual({
      method: 'ap2',
      reason: 'replayed',
      state: 'consumed',
      authorizationReceipt: 'stored.success.jws',
    });
  });

  it('issues nothing for a reservation id that is not a mandate reference', async () => {
    const logger = capturingLogger();
    const issued = await provider({}, { logger }).receipts?.issue('opaque', settled(true));
    expect(issued).toEqual({ storeFailed: false });
    expect(logger.lines.map((line) => line.level)).toEqual(['error']);
  });

  it('reports a failed store write, never throwing, and still returns the receipt', async () => {
    const logger = capturingLogger();
    const broken = Object.assign(Object.create(store), {
      putAuthorizationReceipt: async () => {
        throw new Error('disk full');
      },
    }) as ReceiptStore;
    const ap2 = provider({}, { target: broken, logger });
    const issued = await ap2.receipts?.issue(await reserved(ap2), settled(true));
    expect(issued?.storeFailed).toBe(true);
    await readReceipt(issued?.receipt);
    expect(logger.lines.some((line) => line.level === 'error')).toBe(true);

    const error = await refusal(
      ap2.verifyAndReserve(context(await mandate({ payloadOverrides: { aud: 'elsewhere' } }))),
    );
    await readReceipt(error.details?.['authorizationReceipt']);
  });
});

describe('a signing failure', () => {
  // Force ES256 signing to fail by supplying an Ed25519 key
  const unusable = {
    ...key,
    privateKey: generateKeyPairSync('ed25519').privateKey,
  };

  it('issues no receipt, stores nothing and keeps the refusal code', async () => {
    const logger = capturingLogger();
    const receipts = createAp2Receipts({
      key: unusable,
      issuer: ISSUER,
      store,
      clock: fixedClock(),
      logger,
    });
    const reservationId = `sha256:${'A'.repeat(43)}`;
    expect(
      await receipts.issue(reservationId, { requestId: 'r', transactionId: 't', delivered: true }),
    ).toEqual({
      storeFailed: false,
    });
    expect(await store.getAuthorizationReceipt('A'.repeat(43))).toBeUndefined();

    const presentation = await mandate({ payloadOverrides: { aud: 'elsewhere' } });
    const verifier = createAp2MandateVerifier({ config: config(), clock: fixedClock() });
    const attached = (await receipts.attach(
      await refusal(verifier.verify(presentation)),
      presentation,
      {},
    )) as CommerceError;
    expect(attached.code).toBe('AUTHORIZATION_INVALID');
    expect(attached.details).toEqual({
      method: 'ap2',
      reason: 'wrong_audience',
      ap2Error: 'invalid_credential',
    });
    expect(await store.getAuthorizationReceipt(receiptReference(presentation))).toBeUndefined();
    expect(logger.lines.filter((line) => line.level === 'error')).toHaveLength(2);
  });
});

describe('withDetails', () => {
  it('merges details while preserving a custom HTTP status and retry flag', () => {
    const error = new CommerceError('AUTHORIZATION_INVALID', 'Mandate refused', {
      details: { reason: 'expired' },
      httpStatus: 409,
      retryable: true,
      requestId: 'req-1',
    });

    expect(withDetails(error, { extra: 1 }).toInfo()).toEqual({
      ...error.toInfo(),
      details: { reason: 'expired', extra: 1 },
    });
  });
});
