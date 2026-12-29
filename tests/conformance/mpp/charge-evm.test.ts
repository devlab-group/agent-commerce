/**
 * Conformance tests for `draft-payment-intent-charge-00` and
 * `draft-evm-charge-00` (pinned at `tempoxyz/mpp-specs@806fdb8`) over a real
 * HTTP socket.
 */
import { PERMIT2_ADDRESS } from '@x402/evm';
import { Challenge } from 'mppx';
import { encodePacked, getAddress, keccak256 } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PAYMENT_HEADER } from '../../../src/core';
import {
  alterCredential,
  BASE_SEPOLIA_CHAIN_ID,
  BASE_SEPOLIA_NETWORK,
  BASE_SEPOLIA_USDC,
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
  headers: Record<string, string> = {},
  body = JSON.stringify({ query: 'charge-evm' }),
): Promise<Response> {
  return fetch(`${current.url}/api/resources/market_report/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

describe('draft-payment-intent-charge-00 & draft-evm-charge-00 conformance', () => {
  describe('charge §4.4: Atomicity under default upfront paymentFlow', () => {
    it('settles payment before invoking the backend', async () => {
      const order: string[] = [];
      facilitator.settle.mockImplementationOnce(async () => {
        order.push('settle');
        return { success: true, transaction: SETTLED_TX, network: BASE_SEPOLIA_NETWORK };
      });
      stack = await startMppStack({
        backend: {
          async call() {
            order.push('backend');
            return { status: 200, headers: {}, body: DEFAULT_REPORT, durationMs: 1 };
          },
        },
      });
      const challenge = requireHeader(await invoke(stack), 'www-authenticate');
      const cred = await mintCredential(challenge, stack.buyer);

      const res = await invoke(stack, { authorization: cred });
      expect(res.status).toBe(200);
      expect(order).toEqual(['settle', 'backend']);
    });

    it('never invokes the backend when settlement is refused or fails', async () => {
      stack = await startMppStack();
      const challenge = requireHeader(await invoke(stack), 'www-authenticate');
      const cred = await mintCredential(challenge, stack.buyer);
      facilitator.settle.mockResolvedValueOnce({
        success: false,
        errorReason: 'insufficient_funds',
        transaction: '',
        network: BASE_SEPOLIA_NETWORK,
      });

      const res = await invoke(stack, { authorization: cred });
      expect(res.status).toBe(402);
      expect(res.headers.get('payment-receipt')).toBeNull();
      expect(stack.backendCalls).toEqual([]);
    });
  });

  describe('charge §5 & evm-charge §5: Request schema and methodDetails', () => {
    it('emits base-unit amount, EIP-55 addresses, chainId, permit2Address, credentialTypes and omits expires from request', async () => {
      stack = await startMppStack();
      const header = requireHeader(await invoke(stack), 'www-authenticate');
      const challenge = Challenge.deserialize(header);
      const req = challenge.request as Record<string, unknown>;
      const md = req['methodDetails'] as Record<string, unknown>;

      // Stringified integer in base units (0.01 USDC with 6 decimals = "10000")
      expect(req['amount']).toBe('10000');
      expect(req['currency']).toBe(getAddress(BASE_SEPOLIA_USDC));
      expect(req['recipient']).toBe(getAddress(stack.recipient));
      // Request objects MUST NOT duplicate the expiry value
      expect(req['expires']).toBeUndefined();

      expect(md['chainId']).toBe(BASE_SEPOLIA_CHAIN_ID);
      expect(md['permit2Address']).toBe(PERMIT2_ADDRESS);
      expect(md['credentialTypes']).toEqual(['authorization']);
      expect(md['decimals']).toBe(6);
      expect(md['splits']).toBeUndefined();
    });

    it('compares EVM addresses by decoded 20-byte value (lowercase to/from accepted)', async () => {
      stack = await startMppStack();
      const challenge = requireHeader(await invoke(stack), 'www-authenticate');
      const valid = await mintCredential(challenge, stack.buyer);
      const lowercased = alterCredential(valid, (c) => {
        c.payload['from'] = String(c.payload['from']).toLowerCase();
        c.payload['to'] = String(c.payload['to']).toLowerCase();
      });

      const res = await invoke(stack, { authorization: lowercased });
      expect(res.status).toBe(200);
      expect(res.headers.get('payment-receipt')).toBeTruthy();
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
    });
  });

  describe('evm-charge §5.2, §6.3, §7: Credential type enforcement and authorization checks', () => {
    it.each(['permit2', 'transaction', 'hash', 'unknown'])(
      'rejects unsupported credential payload type "%s" with 402 before facilitator or backend',
      async (type) => {
        stack = await startMppStack();
        const challenge = requireHeader(await invoke(stack), 'www-authenticate');
        const valid = await mintCredential(challenge, stack.buyer);
        const wrongType = alterCredential(valid, (c) => {
          c.payload['type'] = type;
        });

        const res = await invoke(stack, { authorization: wrongType });
        expect(res.status).toBe(402);
        expect(res.headers.get('www-authenticate')).toMatch(/^Payment /);
        expect(await res.json()).toMatchObject({
          type: 'https://paymentauth.org/problems/verification-failed',
          details: { reason: 'unsupported_credential' },
        });
        expect(facilitator.verify).not.toHaveBeenCalled();
        expect(facilitator.settle).not.toHaveBeenCalled();
        expect(stack.backendCalls).toEqual([]);
      },
    );

    it('rejects a credential whose authorization nonce uses the non-mppx abi.encodePacked draft hash', async () => {
      stack = await startMppStack();
      const header = requireHeader(await invoke(stack), 'www-authenticate');
      const challenge = Challenge.deserialize(header);
      const valid = await mintCredential(header, stack.buyer);
      const draftNonce = keccak256(
        encodePacked(['string', 'string'], [challenge.id, challenge.realm]),
      );
      const withDraftNonce = alterCredential(valid, (c) => {
        c.payload['nonce'] = draftNonce;
      });

      const res = await invoke(stack, { authorization: withDraftNonce });
      expect(res.status).toBe(402);
      expect(await res.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/verification-failed',
        details: { reason: 'wrong_nonce' },
      });
      expect(facilitator.verify).not.toHaveBeenCalled();
      expect(stack.backendCalls).toEqual([]);
    });

    const invalidAuthorizations: readonly (readonly [
      string,
      (p: Record<string, unknown>, c: Record<string, unknown>, otherAddr: string) => void,
      string,
      string,
    ])[] = [
      [
        'wrong recipient (to)',
        (p) => {
          p['to'] = '0x000000000000000000000000000000000000dEaD';
        },
        'wrong_recipient',
        'verification-failed',
      ],
      [
        'wrong amount (value)',
        (p) => {
          p['value'] = '1';
        },
        'wrong_amount',
        'verification-failed',
      ],
      [
        'validAfter in the future',
        (p) => {
          p['validAfter'] = String(Math.floor(Date.now() / 1000) + 3600);
        },
        'authorization_not_yet_valid',
        'verification-failed',
      ],
      [
        'validBefore in the past',
        (p) => {
          p['validBefore'] = '1';
        },
        'authorization_expired',
        'payment-expired',
      ],
      [
        'signature signed by another account',
        (p, c, otherAddr) => {
          p['from'] = otherAddr;
          c['source'] = `did:pkh:eip155:${BASE_SEPOLIA_CHAIN_ID}:${otherAddr}`;
        },
        'invalid_signature',
        'verification-failed',
      ],
    ];

    it.each(invalidAuthorizations)(
      'rejects authorization with %s before facilitator or backend',
      async (_label, mutatePayload, expectedReason, expectedProblem) => {
        const current = await startMppStack();
        stack = current;
        const header = requireHeader(await invoke(current), 'www-authenticate');
        const valid = await mintCredential(header, current.buyer);
        const bad = alterCredential(valid, (c) =>
          mutatePayload(c.payload, c, current.secondBuyer.address),
        );

        const res = await invoke(current, { authorization: bad });
        expect(res.status).toBe(402);
        expect(res.headers.get('www-authenticate')).toMatch(/^Payment /);
        expect(await res.json()).toMatchObject({
          type: `https://paymentauth.org/problems/${expectedProblem}`,
          details: { reason: expectedReason },
        });
        expect(facilitator.verify).not.toHaveBeenCalled();
        expect(facilitator.settle).not.toHaveBeenCalled();
        expect(current.backendCalls).toEqual([]);
      },
    );
  });

  describe('charge §6.2, §8.3 & evm-charge §8: Single-use challenges and replay protection', () => {
    it('rejects replay of a settled credential by the same payer', async () => {
      stack = await startMppStack();
      const header = requireHeader(await invoke(stack), 'www-authenticate');
      const cred = await mintCredential(header, stack.buyer);

      const first = await invoke(stack, { authorization: cred });
      expect(first.status).toBe(200);

      // Facilitator now reports nonce already used on-chain
      facilitator.verify.mockResolvedValueOnce({
        isValid: false,
        invalidReason: 'invalid_exact_evm_nonce_already_used',
      });
      const replay = await invoke(stack, { authorization: cred });
      expect(replay.status).toBe(402);
      expect(replay.headers.get('payment-receipt')).toBeNull();
      expect(await replay.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/invalid-challenge',
        details: { reason: 'challenge_already_used' },
      });
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
      expect(stack.backendCalls).toHaveLength(1);
    });

    it('enforces single-use challenge id across distinct payers', async () => {
      stack = await startMppStack();
      const header = requireHeader(await invoke(stack), 'www-authenticate');
      const firstCred = await mintCredential(header, stack.buyer);
      const secondCred = await mintCredential(header, stack.secondBuyer);

      const first = await invoke(stack, { authorization: firstCred });
      expect(first.status).toBe(200);

      const second = await invoke(stack, { authorization: secondCred });
      expect(second.status).toBe(402);
      expect(second.headers.get('www-authenticate')).toMatch(/^Payment /);
      expect(second.headers.get('payment-receipt')).toBeNull();
      expect(await second.json()).toMatchObject({
        type: 'https://paymentauth.org/problems/invalid-challenge',
        details: { reason: 'challenge_already_used' },
      });
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
      expect(stack.backendCalls).toHaveLength(1);
    });

    it('prevents replaying an MPP-settled EIP-3009 authorization over x402 on the same resource', async () => {
      stack = await startMppStack({ includeX402: true, railOrder: ['x402', 'mpp'] });
      const unpaid = await invoke(stack);
      expect(unpaid.status).toBe(402);

      const mppHeader = requireHeader(unpaid, 'www-authenticate');
      const mppCred = await mintCredential(mppHeader, stack.buyer);
      const paid = await invoke(stack, { authorization: mppCred });
      expect(paid.status).toBe(200);

      // Extract the exact EIP-3009 authorization settled via MPP and rewrap it as an x402 v2 proof
      const encodedMpp = mppCred.split(/\s+/, 2)[1] ?? '';
      const decodedMpp = decodeBase64UrlJson(encodedMpp);
      const payload = decodedMpp['payload'] as Record<string, unknown>;
      const paymentRequired = JSON.parse(
        Buffer.from(requireHeader(unpaid, 'payment-required'), 'base64').toString('utf8'),
      ) as { accepts: Record<string, unknown>[] };
      const x402Proof = Buffer.from(
        JSON.stringify({
          x402Version: 2,
          accepted: paymentRequired.accepts[0],
          payload: {
            signature: payload['signature'],
            authorization: {
              from: payload['from'],
              to: payload['to'],
              value: payload['value'],
              validAfter: payload['validAfter'],
              validBefore: payload['validBefore'],
              nonce: payload['nonce'],
            },
          },
        }),
      ).toString('base64');

      const replayedOnX402 = await invoke(stack, { [PAYMENT_HEADER]: x402Proof });
      expect([402, 409]).toContain(replayedOnX402.status);
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
      expect(stack.backendCalls).toHaveLength(1);
    });
  });
});
