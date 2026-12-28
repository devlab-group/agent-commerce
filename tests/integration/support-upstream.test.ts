import { describe, expect, it, vi } from 'vitest';
import { readSupportRecord, type SupportRecord } from '../../scripts/support-record';
import { compareSource, type PinnedSource, pinnedSources } from '../../scripts/support-upstream';

const COMMIT = '6b828681206f1f98a3faba978610ced66770d2ae';
const SOURCE: PinnedSource = {
  label: 'acp',
  repo: 'owner/spec',
  commit: COMMIT,
  paths: ['rfcs/rfc.md', 'spec/schema.json'],
};
const COMPARE_URL = `https://api.github.com/repos/owner/spec/compare/${COMMIT}...HEAD?per_page=1`;
const HTML_URL = `https://github.com/owner/spec/compare/${COMMIT}...HEAD`;

// Simulate GitHub reporting that the branch is ahead of the pinned commit
const ahead = (commits: number, files: readonly object[]) => ({
  status: 'ahead',
  total_commits: commits,
  html_url: HTML_URL,
  files,
});

const answering = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));

describe('pinnedSources', () => {
  it('lists the record and feature specs that pin upstream files, and nothing else', () => {
    const a2a = structuredClone(readSupportRecord('a2a'));
    const extension = a2a.features.find((feature) => feature.name === 'x402-extension');
    if (a2a.spec === undefined || extension?.spec === undefined) throw new Error('no a2a specs');
    a2a.spec.source.paths = ['specification/a2a.proto'];
    extension.spec.source.paths = ['spec/v0.1/spec.md'];
    const records: SupportRecord[] = [readSupportRecord('mpp'), a2a];

    expect(pinnedSources(records)).toEqual([
      { label: 'a2a', ...a2a.spec.source },
      { label: 'a2a feature x402-extension', ...extension.spec.source },
    ]);
  });
});

describe('compareSource', () => {
  it('asks GitHub for the pinned commit against the default branch, with the token', async () => {
    const fetcher = answering(ahead(0, []));
    await compareSource(SOURCE, fetcher, 'ghp_test');

    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe(COMPARE_URL);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ghp_test');
  });

  it('compares with the branch a record names, and reports a pin that left it', async () => {
    const source = { ...SOURCE, branch: 'release/2026-04-08' };
    const fetcher = answering({ ...ahead(5, []), status: 'diverged' });

    expect(await compareSource(source, fetcher)).toEqual({
      commits: 0,
      problems: [
        'acp: owner/spec@6b828681: the pinned commit is not on release/2026-04-08 (comparison status "diverged")',
      ],
    });
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      `https://api.github.com/repos/owner/spec/compare/${COMMIT}...release%2F2026-04-08?per_page=1`,
    );
  });

  it('names each file changed under a pinned directory, and ignores its siblings', async () => {
    const comparison = ahead(2, [
      { filename: 'spec/schemas/order.json', status: 'modified' },
      { filename: 'spec/old/a.json', previous_filename: 'spec/schemas/a.json', status: 'renamed' },
      { filename: 'spec/schemas-draft/order.json', status: 'added' },
    ]);

    expect(
      await compareSource({ ...SOURCE, paths: ['spec/schemas/'] }, answering(comparison)),
    ).toEqual({
      commits: 2,
      problems: [
        `acp: spec/schemas/order.json modified upstream since owner/spec@6b828681; review ${HTML_URL}`,
        `acp: spec/old/a.json renamed upstream since owner/spec@6b828681; review ${HTML_URL}`,
      ],
    });
  });

  it('sends no authorization header without a token', async () => {
    const fetcher = answering(ahead(0, []));
    await compareSource(SOURCE, fetcher);

    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).has('authorization')).toBe(false);
  });

  it.each([
    [
      'upstream changed only other files',
      ahead(12, [{ filename: 'README.md', status: 'modified' }]),
      12,
    ],
    [
      'upstream is identical to the pin',
      { status: 'identical', total_commits: 0, html_url: HTML_URL, files: [] },
      0,
    ],
  ])('reports no drift when %s', async (_label, comparison, commits) => {
    expect(await compareSource(SOURCE, answering(comparison))).toEqual({ commits, problems: [] });
  });

  it('names each pinned file changed upstream, renamed ones by their old path', async () => {
    const comparison = ahead(3, [
      { filename: 'rfcs/rfc.md', status: 'modified' },
      { filename: 'spec/v2/schema.json', previous_filename: 'spec/schema.json', status: 'renamed' },
      { filename: 'README.md', status: 'modified' },
    ]);

    expect(await compareSource(SOURCE, answering(comparison))).toEqual({
      commits: 3,
      problems: [
        `acp: rfcs/rfc.md modified upstream since owner/spec@6b828681; review ${HTML_URL}`,
        `acp: spec/schema.json renamed upstream since owner/spec@6b828681; review ${HTML_URL}`,
      ],
    });
  });

  it.each([
    [
      'GitHub answers with an error status',
      answering({ message: 'API rate limit exceeded' }, 403),
      `GitHub answered 403 for ${COMPARE_URL}`,
    ],
    [
      'GitHub is unreachable',
      vi.fn<typeof fetch>(async () => {
        throw new TypeError('fetch failed');
      }),
      'GitHub unreachable: fetch failed',
    ],
    [
      'GitHub answers 200 with an HTML page',
      vi.fn<typeof fetch>(async () => new Response('<html>unicorn</html>', { status: 200 })),
      `GitHub answered 200 without a JSON object for ${COMPARE_URL}`,
    ],
    [
      'GitHub answers 200 with JSON null',
      answering(null),
      `GitHub answered 200 without a JSON object for ${COMPARE_URL}`,
    ],
    [
      'the pinned commit is not on the default branch',
      answering({ ...ahead(5, []), status: 'diverged' }),
      'the pinned commit is not on the default branch (comparison status "diverged")',
    ],
    [
      'the comparison reaches the file limit',
      answering(
        ahead(
          400,
          Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, status: 'added' })),
        ),
      ),
      `the comparison reached GitHub's 300-file limit; compare by hand at ${HTML_URL}`,
    ],
  ])('reports the check as failed when %s', async (_label, fetcher, reason) => {
    expect(await compareSource(SOURCE, fetcher)).toEqual({
      commits: 0,
      problems: [`acp: owner/spec@6b828681: ${reason}`],
    });
  });
});
