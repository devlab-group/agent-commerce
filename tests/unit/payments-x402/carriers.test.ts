import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};
const OPTIONAL_PEERS = Object.entries(manifest.peerDependenciesMeta ?? {})
  .filter(([, meta]) => meta.optional === true)
  .map(([name]) => name);

// Match value imports, re-exports and literal dynamic imports.
// Type-only declarations are erased.
const IMPORT =
  /^(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gm;

function resolveSource(from: string, specifier: string): string {
  const base = resolve(dirname(from), specifier);
  const found = [`${base}.ts`, join(base, 'index.ts'), base].find(
    (path) => existsSync(path) && path.endsWith('.ts'),
  );
  if (found === undefined) throw new Error(`cannot resolve ${specifier} from ${from}`);
  return found;
}

// Follow relative imports and collect bare specifiers
function bareImportsOf(entry: string): Set<string> {
  const bare = new Set<string>();
  const seen = new Set<string>();
  const queue = [join(root, entry)];
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    for (const match of readFileSync(path, 'utf8').matchAll(IMPORT)) {
      const specifier = match[1] ?? match[2] ?? '';
      if (specifier.startsWith('.')) {
        if (!specifier.endsWith('.json')) queue.push(resolveSource(path, specifier));
      } else {
        bare.add(specifier);
      }
    }
  }
  return bare;
}

describe('rail carriers', () => {
  it('import no optional peer: the main entry and ./mcp load every carrier', () => {
    const peers = [...bareImportsOf('src/payments/carriers.ts')].filter((specifier) =>
      OPTIONAL_PEERS.some((peer) => specifier === peer || specifier.startsWith(`${peer}/`)),
    );

    expect(peers).toEqual([]);
  });

  it('are scanned past carriers.ts, through the relative imports', () => {
    // `node:crypto` comes from the MPP transport, so finding it checks traversal
    expect([...bareImportsOf('src/payments/carriers.ts')]).toEqual(
      expect.arrayContaining(['node:crypto']),
    );
    expect(OPTIONAL_PEERS).toEqual(expect.arrayContaining(['mppx', 'viem', '@x402/core']));
  });
});
