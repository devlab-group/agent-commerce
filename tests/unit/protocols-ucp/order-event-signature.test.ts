/**
 * Verify the signer in `docs/protocols/ucp.md` against RFC 9421 and UCP's
 * `signatures.md`. The handwritten signature base and OpenSSL body digest
 * keep the expected values independent of the example.
 */
import { generateKeyPairSync, type KeyObject, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

type Sign = (
  event: { webhookUrl: string; rawBody: string; eventId: string; unixSeconds: number },
  signer: { profileUrl: string; kid: string; privateKey: KeyObject },
) => Record<string, string>;

// Compile the example directly so the test runs the code readers copy
function documentedSigner(): Sign {
  const page = readFileSync('docs/protocols/ucp.md', 'utf8');
  const source = /```ts\n([\s\S]*?)\n```/.exec(page)?.[1] ?? '';
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: { signOrderEvent?: Sign } = {};
  new Function('require', 'exports', js)(createRequire(import.meta.url), exports);
  expect(exports.signOrderEvent).toBeTypeOf('function');
  return exports.signOrderEvent as Sign;
}

const DIGEST = 'sha-256=:1xRin4l/mGbavNNf7VSNE2Lw4U+Z8FQBWus98GSFzR0=:';
const SIGNED_HEADERS = `"ucp-agent": profile="https://shop.example/.well-known/ucp"
"webhook-id": evt_1
"webhook-timestamp": 1775606400
"content-type": application/json
"content-digest": ${DIGEST}`;
const HEADER_NAMES = '"ucp-agent" "webhook-id" "webhook-timestamp" "content-type" "content-digest"';

describe('the documented order event signer', () => {
  it.each([
    [
      'a plain URL',
      'https://platform.example/webhooks/orders',
      `"@method": POST
"@authority": platform.example
"@path": /webhooks/orders`,
      '"@method" "@authority" "@path"',
    ],
    [
      'a URL with a query, a default port and capitals in the host',
      'https://Platform.Example:443/webhooks/orders?tenant=7',
      `"@method": POST
"@authority": platform.example
"@path": /webhooks/orders
"@query": ?tenant=7`,
      '"@method" "@authority" "@path" "@query"',
    ],
  ])('covers the target, the headers and the body for %s', (_case, webhookUrl, target, names) => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

    const headers = documentedSigner()(
      { webhookUrl, rawBody: '{"id":"order_123"}', eventId: 'evt_1', unixSeconds: 1775606400 },
      { profileUrl: 'https://shop.example/.well-known/ucp', kid: 'orders-1', privateKey },
    );

    const parameters = `(${names} ${HEADER_NAMES});keyid="orders-1"`;
    const { signature, ...unsigned } = headers;
    expect(unsigned).toEqual({
      'ucp-agent': 'profile="https://shop.example/.well-known/ucp"',
      'webhook-id': 'evt_1',
      'webhook-timestamp': '1775606400',
      'content-type': 'application/json',
      'content-digest': DIGEST,
      'signature-input': `sig1=${parameters}`,
    });
    const value = Buffer.from(/^sig1=:(.+):$/.exec(signature ?? '')?.[1] ?? '', 'base64');
    // UCP encodes P-256 signatures as two fixed-width 32-byte values (r || s)
    expect(value).toHaveLength(64);
    const base = `${target}\n${SIGNED_HEADERS}\n"@signature-params": ${parameters}`;
    const key = { key: publicKey, dsaEncoding: 'ieee-p1363' } as const;
    expect(verify('sha256', Buffer.from(base), key, value)).toBe(true);
  });
});
