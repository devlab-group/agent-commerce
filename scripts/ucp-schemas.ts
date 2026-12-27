/**
 * Rebuild the local schema bundle for `src/protocols/ucp/validation.ts`.
 *
 *   npm run ucp:schemas
 *
 * Use the vendored schemas for profiles and responses. Derive checkout
 * request schemas from each field's `ucp_request` annotation. The snapshot
 * test in `tests/conformance/ucp/snapshot.test.ts` compares the output with
 * the committed bundle.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const SPEC_DIR = join(import.meta.dirname, '../src/protocols/ucp/spec/2026-04-08');
export const UCP_BUNDLE_PATH = `${SPEC_DIR}.bundle.json`;

// `cancel` has no request body or `ucp_request` annotations
const OPERATIONS = ['create', 'update', 'complete'] as const;
type Operation = (typeof OPERATIONS)[number];

// Start with the base checkout and each extension's checkout definition
const CHECKOUT = '#/$defs/dev.ucp.shopping.checkout';
const REQUEST_ROOTS = [
  'schemas/shopping/checkout.json',
  `schemas/shopping/discount.json${CHECKOUT}`,
  `schemas/shopping/fulfillment.json${CHECKOUT}`,
];

// The shipping schema requires only an `id` in responses, so a store can
// match both schemas. Use `anyOf` to allow that overlap.
const DESTINATION = 'schemas/shopping/types/fulfillment_destination.json';

type Json = Readonly<Record<string, unknown>>;
type Documents = ReadonlyMap<string, Json>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readVendored(): Documents {
  const files = readdirSync(SPEC_DIR, { recursive: true, encoding: 'utf8' })
    .map((path) => path.replaceAll('\\', '/'))
    .filter((path) => path.endsWith('.json'))
    .sort();
  return new Map(
    files.map((path) => {
      // Skip the OpenRPC messages in `fulfillment.json`. The adapter doesn't
      // support the embedded transport.
      const { embedded: _embedded, ...document } = JSON.parse(
        readFileSync(join(SPEC_DIR, path), 'utf8'),
      ) as Json;
      if (path !== DESTINATION) return [path, document];
      const { oneOf, ...destination } = document;
      return [path, { ...destination, anyOf: oneOf }];
    }),
  );
}

type Visibility = 'omit' | 'optional' | 'required' | undefined;

// Fail the build on unfamiliar annotations such as `transition` so the
// generated schema can't silently drop a request rule
function visibility(name: string, property: unknown, operation: Operation): Visibility {
  const mark = isObject(property) ? property['ucp_request'] : undefined;
  const value = isObject(mark) ? mark[operation] : mark;
  if (isObject(mark) && Object.keys(mark).some((key) => !OPERATIONS.includes(key as Operation))) {
    throw new Error(`"${name}" has a ucp_request operation this script does not know`);
  }
  if (value === undefined || value === 'omit' || value === 'optional' || value === 'required') {
    return value;
  }
  throw new Error(`"${name}" has a ucp_request value this script does not know`);
}

/**
 * Derive a request schema for one operation. `required` adds a field to the
 * required list and `optional` removes it. `omit` removes it from both that
 * list and `properties`. Fields without a rule keep their original status.
 *
 * Apply each rule where it appears. The upstream `ucp-schema` resolver also
 * shares rules across sibling `allOf` branches that declare the same field.
 * No schema in this snapshot repeats a field that way.
 */
export function deriveRequest(schema: unknown, operation: Operation): unknown {
  if (Array.isArray(schema)) return schema.map((entry) => deriveRequest(entry, operation));
  if (!isObject(schema)) return schema;

  const derived: Record<string, unknown> = {};
  const required = new Set((schema['required'] ?? []) as readonly string[]);

  for (const [key, value] of Object.entries(schema)) {
    if (key.startsWith('ucp_') || key === 'required') continue;
    // Copy literal values unchanged, even if they contain schema keywords
    if (key === 'const' || key === 'enum' || key === 'default' || key === 'examples') {
      derived[key] = value;
    } else if (key === 'properties' && isObject(value)) {
      const properties: Record<string, unknown> = {};
      for (const [name, property] of Object.entries(value)) {
        const role = visibility(name, property, operation);
        if (role === 'required') required.add(name);
        else if (role !== undefined) required.delete(name);
        if (role !== 'omit') properties[name] = deriveRequest(property, operation);
      }
      derived[key] = properties;
    } else if (key === '$defs' && isObject(value)) {
      derived[key] = Object.fromEntries(
        Object.entries(value).map(([name, entry]) => [name, deriveRequest(entry, operation)]),
      );
    } else {
      derived[key] = deriveRequest(value, operation);
    }
  }
  if (required.size > 0) derived['required'] = [...required];
  return derived;
}

// Follow `$ref` from each root to collect the files this operation needs
function reachable(documents: Documents, roots: readonly string[]): ReadonlySet<string> {
  const seen = new Set<string>();

  const visit = (from: string, node: unknown): void => {
    if (Array.isArray(node)) {
      for (const entry of node) visit(from, entry);
    } else if (isObject(node)) {
      for (const [key, value] of Object.entries(node)) {
        if (key === '$ref' && typeof value === 'string') follow(from, value);
        else visit(from, value);
      }
    }
  };

  const follow = (from: string, ref: string): void => {
    const [path = '', pointer = ''] = ref.split('#');
    const file = path === '' ? from : posix.join(posix.dirname(from), path);
    if (seen.has(`${file}#${pointer}`)) return;
    seen.add(`${file}#${pointer}`);

    const document = documents.get(file);
    let target: unknown = document;
    for (const key of pointer.split('/').slice(1)) {
      target = isObject(target) ? target[key] : undefined;
    }
    if (target === undefined) throw new Error(`${from} refers to ${ref}, which is not vendored`);
    if (target === document) {
      // Visit definitions only when a `$ref` points to them
      const { $defs: _defs, ...root } = document as Json;
      target = root;
    }
    visit(file, target);
  };

  for (const root of roots) follow('', root);
  return new Set([...seen].map((entry) => entry.split('#')[0] ?? ''));
}

/** Renders the JSON bundle for both the build script and the snapshot test */
export function renderUcpBundle(): string {
  const vendored = readVendored();
  const bundle: Json[] = [];

  for (const [path, document] of vendored) {
    // The profile's upstream `$id` resolves `../schemas` under `/schemas/schemas/`.
    // Use the file's path as its ID so the references resolve under `/schemas/`.
    const id = `https://ucp.dev/${path}`;
    bundle.push(path.startsWith('discovery/') ? { ...document, $id: id } : document);
  }

  for (const operation of OPERATIONS) {
    const derived = new Map(
      [...vendored].map(([path, document]) => [path, deriveRequest(document, operation) as Json]),
    );
    for (const path of reachable(derived, REQUEST_ROOTS)) {
      const id = path.replace('schemas/', `https://ucp.dev/requests/${operation}/`);
      bundle.push({ ...derived.get(path), $id: id });
    }
  }

  return `${JSON.stringify(Object.fromEntries(bundle.map((entry) => [entry['$id'], entry])), null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(UCP_BUNDLE_PATH, renderUcpBundle());
}
