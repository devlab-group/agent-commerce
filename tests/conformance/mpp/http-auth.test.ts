/**
 * Conformance tests for `draft-httpauth-payment-01` (pinned at
 * `tempoxyz/mpp-specs@806fdb8`) over a real HTTP socket.
 *
 * Each test cites the specification section it verifies and checks both the
 * HTTP wire contract and the backend side-effect boundary.
 */
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import { Challenge, Receipt } from 'mppx';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAp2AuthorizationProvider } from '../../../src/authorization/ap2';
import { PAYMENT_HEADER } from '../../../src/core';
import { createGatewayLogger, REDACT_PATHS } from '../../../src/gateway/logger';
import { createSqliteReceiptStore } from '../../../src/storage/receipts';
import { createParties } from '../../unit/authorization-ap2/fixtures';
import {
  alterCredential,
  BASE_SEPOLIA_CHAIN_ID,
  CHALLENGE_SECRET,
  DEFAULT_REPORT,
  decodeBase64UrlJson,
  facilitator,
  type MppStack,
  mintCredential,
  requireHeader,
  resetFacilitator,
  SETTLED_TX,
  startMppStack,
} from './support/gateway';

let stack: MppStack | undefined;

beforeEach(() => {
  resetFacilitator();
});

afterEach(async () => {
  await stack?.close();
  stack = undefined;
});

async function invoke(
  current: MppStack,
  options: {
    readonly body?: string;
    readonly headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const body = options.body ?? JSON.stringify({ query: 'conformance' });
  return fetch(`${current.url}/api/resources/market_report/invoke`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...options.headers,
    },
    body,
  });
}

describe('draft-httpauth-payment-01 conformance', () => {
  describe('§4.1 & §4.2: Status codes, 402 challenges and Problem Details', () => {
    it('returns 402 with WWW-Authenticate: Payment and payment-required problem when unpaid', async () => {
      stack = await startMppStack();
      const res = await invoke(stack);

      expect(res.status).toBe(402);
      expect(res.headers.get('www-authenticate')).toMatch(/^Payment /);
      expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
      expect(res.headers.get('payment-receipt')).toBeNull();
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        type: 'https://paymentauth.org/problems/payment-required',
        title: 'Payment Required',
        status: 402,
      });
      expect(stack.backendCalls).toEqual([]);
      expect(facilitator.settle).not.toHaveBeenCalled();
    });

    it.each([
      ['invalid base64url characters', 'Payment !!!not-base64!!!'],
      ['padded base64url', 'Payment e30='],
      ['non-JSON base64url', 'Payment dGhpcyBpcyBnYXJiYWdl'],
      ['non-object JSON payload', `Payment ${Buffer.from('"hello"').toString('base64url')}`],
      ['tab instead of ASCII space after Payment', 'Payment\te30'],
    ])('returns 402 malformed-credential with a fresh challenge for %s', async (_label, header) => {
      stack = await startMppStack();
      const res = await invoke(stack, { headers: { authorization: header } });

      expect(res.status).toBe(402);
      expect(res.headers.get('www-authenticate')).toMatch(/^Payment /);
      expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
      expect(res.headers.get('payment-receipt')).toBeNull();
      expect(await res.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/malformed-credential',
        status: 402,
      });
      expect(stack.backendCalls).toEqual([]);
      expect(facilitator.verify).not.toHaveBeenCalled();
      expect(facilitator.settle).not.toHaveBeenCalled();
    });

    it('returns 402 invalid-challenge with a fresh challenge for a forged challenge id', async () => {
      stack = await startMppStack();
      const challenge = requireHeader(await invoke(stack), 'www-authenticate');
      const valid = await mintCredential(challenge, stack.buyer);
      const forged = alterCredential(valid, (c) => {
        c.challenge['id'] = 'forged-id-not-issued';
      });

      const res = await invoke(stack, { headers: { authorization: forged } });
      expect(res.status).toBe(402);
      expect(res.headers.get('www-authenticate')).toMatch(/^Payment /);
      expect(res.headers.get('payment-receipt')).toBeNull();
      expect(await res.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/invalid-challenge',
        status: 402,
        details: { reason: 'challenge_not_issued' },
      });
      expect(stack.backendCalls).toEqual([]);
    });

    it('returns 402 payment-expired with a fresh challenge once the challenge expires', async () => {
      stack = await startMppStack({ challengeTtlSeconds: 60 });
      const challenge = requireHeader(await invoke(stack), 'www-authenticate');
      const cred = await mintCredential(challenge, stack.buyer);

      stack.clock.advance(61_000);
      const res = await invoke(stack, { headers: { authorization: cred } });

      expect(res.status).toBe(402);
      expect(res.headers.get('www-authenticate')).toMatch(/^Payment /);
      expect(res.headers.get('payment-receipt')).toBeNull();
      expect(await res.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/payment-expired',
        status: 402,
        details: { reason: 'challenge_expired' },
      });
      expect(stack.backendCalls).toEqual([]);
    });

    it('returns 402 verification-failed with a fresh challenge when proof verification fails', async () => {
      stack = await startMppStack();
      const challenge = requireHeader(await invoke(stack), 'www-authenticate');
      const cred = await mintCredential(challenge, stack.buyer);
      facilitator.verify.mockResolvedValueOnce({
        isValid: false,
        invalidReason: 'invalid_exact_evm_insufficient_balance',
      });

      const res = await invoke(stack, { headers: { authorization: cred } });
      expect(res.status).toBe(402);
      expect(res.headers.get('www-authenticate')).toMatch(/^Payment /);
      expect(res.headers.get('payment-receipt')).toBeNull();
      expect(await res.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/verification-failed',
        status: 402,
        details: { reason: 'invalid_exact_evm_insufficient_balance' },
      });
      expect(stack.backendCalls).toEqual([]);
      expect(facilitator.settle).not.toHaveBeenCalled();
    });

    it('returns 403 without a Payment challenge when policy (AP2) denies access', async () => {
      const parties = await createParties();
      const store = createSqliteReceiptStore({ path: ':memory:' });
      await store.init();
      const ap2 = createAp2AuthorizationProvider({
        config: {
          enabled: true,
          specVersion: '0.2.0',
          mode: 'direct',
          trust: {
            mandateIssuers: parties.mandateIssuers,
            checkoutIssuers: parties.checkoutIssuers,
          },
          clockSkewSeconds: 60,
          replay: { path: ':memory:' },
        },
        store,
      });
      try {
        stack = await startMppStack({ store, requireAp2: true, authorizationProviders: [ap2] });
        const challenge = requireHeader(await invoke(stack), 'www-authenticate');
        const cred = await mintCredential(challenge, stack.buyer);

        // Payment is valid, but required AP2 mandate is missing -> 403 without Payment challenge
        const res = await invoke(stack, { headers: { authorization: cred } });
        expect(res.status).toBe(403);
        expect(res.headers.get('www-authenticate')).toBeNull();
        expect(res.headers.get('payment-receipt')).toBeNull();
        expect(stack.backendCalls).toEqual([]);
        expect(facilitator.settle).not.toHaveBeenCalled();
      } finally {
        ap2.close();
        await store.close();
      }
    });
  });

  describe('§5.1: Challenge parameters, JCS encoding, HMAC binding and body digest', () => {
    it('emits required parameters with unpadded base64url JCS request and flat-map opaque', async () => {
      stack = await startMppStack();
      const rawBody = JSON.stringify({ query: 'jcs-check', nested: { b: 2, a: 1 } });
      const res = await invoke(stack, { body: rawBody });
      const header = requireHeader(res, 'www-authenticate');

      // Raw auth-param extraction to check wire encoding directly
      const paramsPart = header.replace(/^Payment\s+/, '');
      const param = (name: string) => {
        const match = new RegExp(`(?:^|,\\s*)${name}="([^"]*)"`).exec(paramsPart);
        return match?.[1];
      };

      const id = param('id');
      const realm = param('realm');
      const method = param('method');
      const intent = param('intent');
      const requestParam = param('request') ?? '';
      const opaqueParam = param('opaque') ?? '';
      const expiresParam = param('expires');
      const digestParam = param('digest');

      expect(id).toBeTruthy();
      expect(realm).toBe('127.0.0.1');
      expect(method).toBe('evm');
      expect(method).toMatch(/^[a-z]+$/);
      expect(intent).toBe('charge');

      // Base64url without padding (`=`), JCS-canonical JSON
      expect(requestParam).toMatch(/^[A-Za-z0-9_-]+$/);
      const decodedRequestJson = Buffer.from(requestParam, 'base64url').toString('utf8');
      expect(decodedRequestJson).toBe(canonicalize(JSON.parse(decodedRequestJson)));

      expect(opaqueParam).toMatch(/^[A-Za-z0-9_-]+$/);
      const decodedOpaqueJson = Buffer.from(opaqueParam, 'base64url').toString('utf8');
      const opaqueObj = JSON.parse(decodedOpaqueJson) as Record<string, unknown>;
      expect(decodedOpaqueJson).toBe(canonicalize(opaqueObj));
      for (const value of Object.values(opaqueObj)) {
        expect(typeof value).toBe('string');
      }

      // RFC 3339 expires timestamp
      expect(expiresParam).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);

      // RFC 9530 sha-256 digest matching raw request body bytes
      const expectedDigest = `sha-256=:${createHash('sha256').update(rawBody).digest('base64')}:`;
      expect(digestParam).toBe(expectedDigest);

      // Alternate credential header is omitted, selecting default Authorization
      expect(param('header')).toBeUndefined();
    });

    const boundParameterMutations: readonly (readonly [
      string,
      (c: Record<string, unknown>) => void,
    ])[] = [
      [
        'realm',
        (c) => {
          c['realm'] = 'other.example';
        },
      ],
      [
        'method',
        (c) => {
          c['method'] = 'tempo';
        },
      ],
      [
        'intent',
        (c) => {
          c['intent'] = 'session';
        },
      ],
      [
        'expires',
        (c) => {
          c['expires'] = '2099-01-01T00:00:00.000Z';
        },
      ],
      [
        'digest',
        (c) => {
          c['digest'] = `sha-256=:${Buffer.alloc(32, 1).toString('base64')}:`;
        },
      ],
      [
        'opaque',
        (c) => {
          c['opaque'] = Buffer.from(JSON.stringify({ resource: 'other' })).toString('base64url');
        },
      ],
      [
        'header (added when omitted)',
        (c) => {
          c['header'] = 'Payment-Authorization';
        },
      ],
      [
        'request',
        (c) => {
          const req = decodeBase64UrlJson(String(c['request']));
          req['amount'] = '1';
          c['request'] = Buffer.from(JSON.stringify(req)).toString('base64url');
        },
      ],
    ];

    it.each(boundParameterMutations)(
      'rejects tampering with bound challenge parameter: %s',
      async (_field, mutate) => {
        stack = await startMppStack();
        const challenge = requireHeader(await invoke(stack), 'www-authenticate');
        const valid = await mintCredential(challenge, stack.buyer);
        const tampered = alterCredential(valid, (c) => mutate(c.challenge));

        const res = await invoke(stack, { headers: { authorization: tampered } });
        expect(res.status).toBe(402);
        expect(res.headers.get('payment-receipt')).toBeNull();
        expect(await res.json()).toMatchObject({
          type: 'https://paymentauth.org/problems/invalid-challenge',
          status: 402,
        });
        expect(stack.backendCalls).toEqual([]);
        expect(facilitator.settle).not.toHaveBeenCalled();
      },
    );

    it('rejects a credential when the paid request body bytes differ from the challenge digest', async () => {
      stack = await startMppStack();
      const originalBody = '{"query":"alpha"}';
      const challenge = requireHeader(
        await invoke(stack, { body: originalBody }),
        'www-authenticate',
      );
      const cred = await mintCredential(challenge, stack.buyer);

      // Semantically equivalent JSON with extra whitespace has a different raw body digest
      const res = await invoke(stack, {
        body: '{ "query": "alpha" }',
        headers: { authorization: cred },
      });
      expect(res.status).toBe(402);
      expect(await res.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/verification-failed',
        status: 402,
        details: { reason: 'body_digest_mismatch' },
      });
      expect(stack.backendCalls).toEqual([]);
      expect(facilitator.settle).not.toHaveBeenCalled();
    });
  });

  describe('§5.2: Credential header selection', () => {
    it.each([
      ['Payment-Authorization', 'payment-authorization'],
      ['PAYMENT-SIGNATURE', PAYMENT_HEADER],
      ['X-Payment', 'x-payment'],
    ])(
      'ignores a valid Payment credential sent in %s when challenge selected default Authorization',
      async (_label, wrongHeader) => {
        stack = await startMppStack();
        const challenge = requireHeader(await invoke(stack), 'www-authenticate');
        const cred = await mintCredential(challenge, stack.buyer);

        const res = await invoke(stack, { headers: { [wrongHeader]: cred } });
        expect(res.status).toBe(402);
        expect(res.headers.get('www-authenticate')).toMatch(/^Payment /);
        expect(res.headers.get('payment-receipt')).toBeNull();
        expect(stack.backendCalls).toEqual([]);
        expect(facilitator.settle).not.toHaveBeenCalled();
      },
    );
  });

  describe('§5.3: Payment-Receipt semantics', () => {
    it('returns an unpadded base64url Payment-Receipt with status=success and EVM fields on 200', async () => {
      stack = await startMppStack();
      const challengeHeader = requireHeader(await invoke(stack), 'www-authenticate');
      const challenge = Challenge.deserialize(challengeHeader);
      const cred = await mintCredential(challengeHeader, stack.buyer);

      const res = await invoke(stack, { headers: { authorization: cred } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(DEFAULT_REPORT);

      const rawReceipt = requireHeader(res, 'payment-receipt');
      expect(rawReceipt).toMatch(/^[A-Za-z0-9_-]+$/);
      const decoded = decodeBase64UrlJson(rawReceipt);
      expect(decoded).toMatchObject({
        status: 'success',
        method: 'evm',
        reference: SETTLED_TX,
        challengeId: challenge.id,
        chainId: BASE_SEPOLIA_CHAIN_ID,
      });
      expect(typeof decoded['timestamp']).toBe('string');
      expect(decoded['timestamp']).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);

      // Parseable by mppx's own Receipt parser
      const parsed = Receipt.fromResponse(res);
      expect(parsed.status).toBe('success');
      expect(parsed.method).toBe('evm');
      expect(parsed.reference).toBe(SETTLED_TX);
    });

    it('never emits Payment-Receipt on 502 backend errors or 503 provider outages', async () => {
      stack = await startMppStack({
        backend: {
          async call() {
            throw new Error('merchant backend crashed');
          },
        },
      });
      const challengeHeader = requireHeader(await invoke(stack), 'www-authenticate');
      const cred = await mintCredential(challengeHeader, stack.buyer);

      // 503 provider outage during verify
      facilitator.verify.mockRejectedValueOnce(new Error('facilitator unreachable'));
      const outage = await invoke(stack, { headers: { authorization: cred } });
      expect(outage.status).toBe(503);
      expect(outage.headers.get('payment-receipt')).toBeNull();

      // 502 backend failure after upfront settlement
      const failed = await invoke(stack, { headers: { authorization: cred } });
      expect(failed.status).toBe(502);
      expect(failed.headers.get('payment-receipt')).toBeNull();
    });
  });

  describe('§7.4: Accept-Payment default behavior', () => {
    it('treats absent Accept-Payment as accepting evm/charge', async () => {
      stack = await startMppStack();
      const res = await invoke(stack);
      expect(res.status).toBe(402);
      const challenge = Challenge.deserialize(requireHeader(res, 'www-authenticate'));
      expect(challenge.method).toBe('evm');
      expect(challenge.intent).toBe('charge');
    });
  });

  describe('§9.2 & §9.4: Unknown fields and >= 4 KB credentials', () => {
    it('accepts a valid credential exceeding 4 KB and ignores unknown fields over HTTP', async () => {
      stack = await startMppStack();
      const challengeHeader = requireHeader(await invoke(stack), 'www-authenticate');
      const valid = await mintCredential(challengeHeader, stack.buyer);
      const large = alterCredential(valid, (c) => {
        c['unknownExtension'] = 'ignored-by-server';
        c.payload['extraPadding'] = 'a'.repeat(4096);
      });
      expect(large.length).toBeGreaterThan(4096);

      const res = await invoke(stack, { headers: { authorization: large } });
      expect(res.status).toBe(200);
      expect(res.headers.get('payment-receipt')).toBeTruthy();
      expect(stack.backendCalls).toHaveLength(1);
    });
  });

  describe('§11: Security, concurrency and caching', () => {
    it('§11.2.1 & §11.2.2: never leaks challengeSecret or Payment credentials in responses, discovery or logger redaction', async () => {
      stack = await startMppStack();
      const wellKnown = await fetch(`${stack.url}/.well-known/agent-commerce`);
      const wellKnownText = await wellKnown.text();
      expect(wellKnownText).not.toContain(CHALLENGE_SECRET);

      const unpaid = await invoke(stack);
      const challengeHeader = requireHeader(unpaid, 'www-authenticate');
      const unpaidText = await unpaid.text();
      expect(unpaidText).not.toContain(CHALLENGE_SECRET);

      const cred = await mintCredential(challengeHeader, stack.buyer);
      const forged = alterCredential(cred, (c) => {
        c.challenge['id'] = 'bad-id';
      });
      const refused = await invoke(stack, { headers: { authorization: forged } });
      const refusedText = await refused.text();
      expect(refusedText).not.toContain(forged);
      expect(refusedText).not.toContain(CHALLENGE_SECRET);

      // Gateway logger redacts Authorization header and challengeSecret
      expect(REDACT_PATHS).toContain('req.headers["authorization"]');
      expect(REDACT_PATHS).toContain('challengeSecret');
      expect(createGatewayLogger({ nodeEnv: 'test' }).core).toBeDefined();
    });

    it('§11.5: concurrent requests with the same credential settle and deliver at most once', async () => {
      stack = await startMppStack();
      const challengeHeader = requireHeader(await invoke(stack), 'www-authenticate');
      const cred = await mintCredential(challengeHeader, stack.buyer);

      let releaseSettle: (() => void) | undefined;
      const settleGate = new Promise<void>((resolve) => {
        releaseSettle = resolve;
      });
      facilitator.settle.mockImplementationOnce(async () => {
        await settleGate;
        return { success: true, transaction: SETTLED_TX, network: 'eip155:84532' };
      });

      const firstPromise = invoke(stack, { headers: { authorization: cred } });
      const secondPromise = invoke(stack, { headers: { authorization: cred } });
      // Allow both requests to hit the gateway before releasing settlement
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseSettle?.();

      const [first, second] = await Promise.all([firstPromise, secondPromise]);
      const statuses = [first.status, second.status].sort((a, b) => a - b);
      expect(statuses[0]).toBe(200);
      expect([402, 409]).toContain(statuses[1]);
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
      expect(stack.backendCalls).toHaveLength(1);
    });

    it('§11.7: requires no user account to pay and access an MPP resource', async () => {
      stack = await startMppStack();
      const challengeHeader = requireHeader(await invoke(stack), 'www-authenticate');
      const cred = await mintCredential(challengeHeader, stack.buyer);

      // No cookies, API key or account headers supplied
      const res = await invoke(stack, { headers: { authorization: cred } });
      expect(res.status).toBe(200);
    });

    it('§11.10: sends Cache-Control: no-store on 402 responses and Cache-Control: private on Payment-Receipt responses', async () => {
      stack = await startMppStack();
      const unpaid = await invoke(stack);
      expect(unpaid.status).toBe(402);
      expect(unpaid.headers.get('cache-control')).toBe('no-store');

      const refused = await invoke(stack, {
        headers: { authorization: 'Payment dGhpcyBpcyBnYXJiYWdl' },
      });
      expect(refused.status).toBe(402);
      expect(refused.headers.get('cache-control')).toBe('no-store');

      const cred = await mintCredential(requireHeader(unpaid, 'www-authenticate'), stack.buyer);
      const paid = await invoke(stack, { headers: { authorization: cred } });
      expect(paid.status).toBe(200);
      expect(paid.headers.get('payment-receipt')).toBeTruthy();
      expect(paid.headers.get('cache-control')).toBe('private');
    });
  });
});
