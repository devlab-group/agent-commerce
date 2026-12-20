/**
 * Check that the signing example in `docs/protocols/acp.md` reproduces the
 * documented header. Python's `hmac` independently computes the expected
 * HMAC-SHA256 with the shared secret over `<t>.<raw body>`, as specified by
 * the pinned webhook OpenAPI.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const PAGE = readFileSync(join(import.meta.dirname, '../../../docs/protocols/acp.md'), 'utf8');
const SECRET = 'not-a-real-webhook-secret';
const TIMESTAMP = 1709123456;
const BODY =
  '{"type":"order_create","data":{"type":"order","id":"ord_123","checkout_session_id":"checkout_session_123","permalink_url":"https://example.com/orders/123","status":"created"}}';
const HEADER = 't=1709123456,v1=c3c34d6215e5481071cecaf469de061121477522de26cb110497cef315c9d9eb';

function section(): string {
  const start = PAGE.indexOf('\n## Order webhooks\n');
  expect(start, 'docs/protocols/acp.md has no "## Order webhooks" section').toBeGreaterThan(-1);
  const end = PAGE.indexOf('\n## ', start + 1);
  return PAGE.slice(start, end === -1 ? undefined : end);
}

function fenced(text: string, lang: string): string[] {
  return [...text.matchAll(new RegExp(`\`\`\`${lang}\\n([\\s\\S]*?)\\n\`\`\``, 'g'))].map(
    (match) => match[1] ?? '',
  );
}

type Signer = (secret: string, unixSeconds: number, rawBody: string) => string;

// Compile the documented TypeScript so the test can run the exported signer
function snippetSigner(source: string): Signer {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: { merchantSignature?: Signer } = {};
  new Function('require', 'exports', js)(createRequire(import.meta.url), exports);
  expect(exports.merchantSignature, 'the snippet exports no merchantSignature').toBeTypeOf(
    'function',
  );
  return exports.merchantSignature as Signer;
}

describe('ACP order webhook signature docs', () => {
  it('prints the vector: secret, timestamp, body and Merchant-Signature header', () => {
    const text = section();
    expect(text).toContain(`\`${SECRET}\``);
    expect(text).toContain(`\`${TIMESTAMP}\``);
    expect(fenced(text, 'json')).toEqual([BODY]);
    expect(fenced(text, 'text')).toEqual([`Merchant-Signature: ${HEADER}`]);
  });

  it("signs the vector's body into its header with the page's snippet", () => {
    const [source, ...rest] = fenced(section(), 'ts');
    expect(rest).toEqual([]);
    const header = snippetSigner(source ?? '')(SECRET, TIMESTAMP, BODY);
    expect(header).toBe(HEADER);
    // The webhook OpenAPI's Merchant-Signature pattern
    expect(header).toMatch(/^t=\d+,v1=[a-fA-F0-9]{64}$/);
  });
});
