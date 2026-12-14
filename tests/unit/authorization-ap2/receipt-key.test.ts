// Check how config loading validates Checkout Receipt keys and issuers
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { calculateJwkThumbprint, compactVerify, SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import {
  checkReceiptIssuer,
  parseReceiptSigningKey,
} from '../../../src/authorization/ap2/receipt-key';
import type { EnabledAp2Config } from '../../../src/authorization/ap2/types';
import { CommerceError } from '../../../src/core';

const AT = 'authorization.ap2.receipts.signingKey';
const NO_TRUST: EnabledAp2Config['trust'] = { mandateIssuers: [], checkoutIssuers: [] };

const pair = (namedCurve: string) => generateKeyPairSync('ec', { namedCurve });
const jwkOf = (key: KeyObject): string => JSON.stringify(key.export({ format: 'jwk' }));
const pemOf = (key: KeyObject): string => key.export({ format: 'pem', type: 'pkcs8' }) as string;

function refusal(value: string, trust = NO_TRUST): CommerceError {
  try {
    parseReceiptSigningKey(value, trust, AT);
  } catch (error) {
    expect(error).toBeInstanceOf(CommerceError);
    const refused = error as CommerceError;
    expect(refused.code).toBe('CONFIG_INVALID');
    expect(refused.details).toEqual({ path: AT });
    expect(refused.message.startsWith(AT)).toBe(true);
    return refused;
  }
  return expect.unreachable('expected the key to be refused') as never;
}

describe('parseReceiptSigningKey', () => {
  it.each([
    ['a JWK in JSON', jwkOf],
    ['a PKCS#8 PEM', pemOf],
  ])('accepts a private P-256 key as %s and derives its RFC 7638 kid', async (_label, encode) => {
    const { privateKey, publicKey } = pair('P-256');
    const key = parseReceiptSigningKey(`\n${encode(privateKey)}\n`, NO_TRUST, AT);

    const exported = publicKey.export({ format: 'jwk' });
    expect(key.publicJwk).toEqual({ kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y });
    expect(key.kid).toBe(await calculateJwkThumbprint(key.publicJwk));
    // Sign with the parsed private key and verify with the matching public key
    const token = await new SignJWT({ status: 'Success' })
      .setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: key.kid })
      .sign(key.privateKey);
    await expect(compactVerify(token, publicKey)).resolves.toBeDefined();
  });

  it.each([
    ['a public JWK', (key: KeyObject) => jwkOf(key)],
    ['a public PEM', (key: KeyObject) => key.export({ format: 'pem', type: 'spki' }) as string],
  ])('refuses %s, naming the missing private half', (_label, encode) => {
    const { publicKey } = pair('P-256');
    expect(refusal(encode(publicKey)).message).toContain('holds only a public key');
  });

  it.each([
    ['P-384', 'secp384r1'],
    ['P-521', 'secp521r1'],
  ])('refuses a %s key', (namedCurve, reported) => {
    expect(refusal(jwkOf(pair(namedCurve).privateKey)).message).toContain(
      `must be a P-256 (ES256) key, not ${reported}`,
    );
  });

  it('refuses a secp256k1 key, the curve of EVM wallets', () => {
    expect(refusal(pemOf(pair('secp256k1').privateKey)).message).toContain('EVM wallets');
  });

  it('refuses an Ed25519 key', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    expect(refusal(pemOf(privateKey)).message).toContain('not ed25519');
  });

  it.each([
    ['blank', '   '],
    ['not a key', 'not-a-key'],
    ['malformed JSON', '{"kty":"EC"'],
    [
      'an encrypted PEM',
      pair('P-256').privateKey.export({
        format: 'pem',
        type: 'pkcs8',
        cipher: 'aes-256-cbc',
        passphrase: 'pass',
      }) as string,
    ],
  ])('refuses %s', (_label, value) => {
    refusal(value);
  });

  it.each(['mandateIssuers', 'checkoutIssuers'] as const)(
    'refuses the private half of a key in %s, naming that key',
    (list) => {
      const { privateKey, publicKey } = pair('P-256');
      const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
      const other = pair('P-256').publicKey.export({ format: 'jwk' }) as Record<string, string>;
      const trust = {
        ...NO_TRUST,
        [list]: [
          {
            issuer: 'https://issuer.example',
            audience: 'merchant.example',
            keys: [
              { kid: 'old', jwk: other },
              { kid: 'shared', jwk },
            ],
          },
        ],
      };
      expect(refusal(jwkOf(privateKey), trust).message).toContain(
        `is the private half of authorization.ap2.trust.${list}.0.keys.1`,
      );
    },
  );

  it('never repeats the key in a refusal', () => {
    const { privateKey } = pair('P-384');
    const jwk = privateKey.export({ format: 'jwk' });
    const pem = pemOf(privateKey);
    const body = pem.split('\n')[1] as string;
    for (const message of [refusal(JSON.stringify(jwk)).message, refusal(pem).message]) {
      expect(message).not.toContain(jwk.d);
      expect(message).not.toContain(body);
    }
    const garbled = `${pem.slice(0, 80)}X${pem.slice(81)}`;
    expect(refusal(garbled).message).not.toContain(body.slice(0, 20));
  });
});

describe('checkReceiptIssuer', () => {
  it.each([
    'https://merchant.example',
    'urn:example:merchant',
    'merchant-prod',
    // All RFC 3986 reserved delimiters
    "https://user@[::1]:8443/a;b=c,d/~e?f=g&h=$i+j*(k)!'l#m",
    'https://merchant.example/caf%C3%A9',
    // `/` and `?` in a query and a fragment
    'https://merchant.example/p?q=a/b?c#f/g?h',
    // Valid RFC 3986 URIs the WHATWG URL parser refuses
    'https://merchant.example:99999',
    'https://a%20b.example',
    'https://[v1.fe80]/',
    'https://xn--a.example',
    // IPv6 hosts with an embedded IPv4 address or a port above 65535
    'https://[::ffff:192.0.2.1]/',
    'https://[::1]:99999/',
  ])('accepts %s without a warning', (issuer) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(checkReceiptIssuer(issuer, 'authorization.ap2.receipts.issuer')).toBe(issuer);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['a value whose scheme starts with a digit', '1:merchant'],
    ['a value with a space', 'merchant: prod'],
    ['a URL with a space in its host', 'https://exa mple.com'],
    ['a blank value', '  '],
    // Brackets require a valid IPv6 address or IPvFuture literal (RFC 3986 §3.2.2)
    ['an IPv6 literal with two ::', 'https://[::1::2]/'],
    ['an IP literal with one number', 'https://[1]/'],
    ['an IPv4 address in brackets', 'https://[192.0.2.1]/'],
    ['an IP literal with non-hex letters', 'https://[zz]/'],
    ['an IP literal of sub-delims', 'https://[!!]/'],
  ])('refuses %s', (_label, issuer) => {
    expect(() => checkReceiptIssuer(issuer, 'authorization.ap2.receipts.issuer')).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        details: { path: 'authorization.ap2.receipts.issuer' },
      }),
    );
  });

  // Keep accepting these 2.11.0 issuer values with a warning
  it.each([
    ...['<', '>', '"', '{', '}', '|', '\\', '^', '`'].map((char) => [
      `a URL with a raw ${char} in its path`,
      `https://merchant.example/${char}`,
    ]),
    ['a stray %', 'https://merchant.example/100%'],
    ['an international host', 'https://bücher.example'],
    ['brackets in a path', 'https://merchant.example/a[b]'],
    ['brackets after a path that ends in userinfo', 'https://merchant.example/b@[::1]'],
    ['brackets in a query', 'https://merchant.example/?q=[1]'],
    ['a second #', 'https://merchant.example/a#b#c'],
    ['a second @ in the authority', 'https://a@b@merchant.example'],
  ])('accepts %s with a warning', (_label, issuer) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(checkReceiptIssuer(issuer, 'authorization.ap2.receipts.issuer')).toBe(issuer);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `authorization.ap2.receipts.issuer "${issuer}" is not an RFC 3986 URI`,
        ),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('warns once per value, as config load and provider construction both check it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      checkReceiptIssuer('https://merchant.example/once|', 'merchant.publicBaseUrl');
      checkReceiptIssuer('https://merchant.example/once|', 'authorization.ap2.receipts.issuer');
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('merchant.publicBaseUrl'));
    } finally {
      warn.mockRestore();
    }
  });
});
