/**
 * Run `npm run support:upstream` before a release to catch edits to the files
 * in `spec.source.paths`, even if the upstream revision label stays the same.
 * The check compares each pin with `spec.source.branch` or, if omitted, the
 * repository's default branch. It exits with status 1 if a file at any listed
 * path changes or the comparison fails.
 *
 * This manual check calls the GitHub API and runs outside `verify` and CI.
 * Unauthenticated requests have a primary limit of 60 per hour. Set
 * `GITHUB_TOKEN` to use the token's rate limit. After a clean run, update
 * `spec.checked` manually.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSupportTree, type SupportRecord } from './support-record';

export interface PinnedSource {
  /** Record name, with the feature name if the pin belongs to a feature */
  readonly label: string;
  readonly repo: string;
  readonly commit: string;
  /** Omit to compare against the repository's default branch */
  readonly branch?: string | undefined;
  /** File paths and directory paths ending in `/` */
  readonly paths: readonly string[];
}

export function pinnedSources(records: readonly SupportRecord[]): PinnedSource[] {
  return records.flatMap((record) =>
    [
      { label: record.name, spec: record.spec },
      ...record.features.map((feature) => ({
        label: `${record.name} feature ${feature.name}`,
        spec: feature.spec,
      })),
    ].flatMap(({ label, spec }) =>
      spec?.source.paths === undefined ? [] : [{ label, ...spec.source, paths: spec.source.paths }],
    ),
  );
}

export interface UpstreamResult {
  /** Commits since the pin on the selected branch, or 0 if the check was inconclusive */
  readonly commits: number;
  /** Changes to pinned files, or the reason the check was inconclusive */
  readonly problems: readonly string[];
}

// Treat the check as inconclusive at GitHub's 300-file limit because the
// response may omit other changed files
const MAX_COMPARED_FILES = 300;

interface Comparison {
  readonly status: string;
  readonly total_commits: number;
  readonly html_url: string;
  readonly files?: readonly {
    readonly filename: string;
    readonly status: string;
    readonly previous_filename?: string;
  }[];
}

export async function compareSource(
  source: PinnedSource,
  fetcher: typeof fetch,
  token?: string,
): Promise<UpstreamResult> {
  const pin = `${source.repo}@${source.commit.slice(0, 8)}`;
  const undetermined = (reason: string): UpstreamResult => ({
    commits: 0,
    problems: [`${source.label}: ${pin}: ${reason}`],
  });
  // Request one commit because the first page carries the list of changed files
  const url = `https://api.github.com/repos/${source.repo}/compare/${source.commit}...${encodeURIComponent(source.branch ?? 'HEAD')}?per_page=1`;
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'agent-commerce-support-upstream',
        'x-github-api-version': '2022-11-28',
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
    });
  } catch (error) {
    return undetermined(`GitHub unreachable: ${error instanceof Error ? error.message : error}`);
  }
  if (!response.ok) return undetermined(`GitHub answered ${response.status} for ${url}`);
  const comparison = (await response.json().catch(() => undefined)) as Comparison | undefined;
  if (typeof comparison !== 'object' || comparison === null) {
    return undetermined(`GitHub answered ${response.status} without a JSON object for ${url}`);
  }
  if (comparison.status !== 'ahead' && comparison.status !== 'identical') {
    return undetermined(
      `the pinned commit is not on ${source.branch ?? 'the default branch'} (comparison status "${comparison.status}")`,
    );
  }
  const files = comparison.files ?? [];
  if (files.length >= MAX_COMPARED_FILES) {
    return undetermined(
      `the comparison reached GitHub's ${MAX_COMPARED_FILES}-file limit; compare by hand at ${comparison.html_url}`,
    );
  }
  const problems = source.paths.flatMap((path) =>
    files
      .filter((file) =>
        [file.filename, file.previous_filename].some((name) =>
          path.endsWith('/') ? name?.startsWith(path) : name === path,
        ),
      )
      .map(
        (file) =>
          `${source.label}: ${path.endsWith('/') ? file.filename : path} ${file.status} upstream since ${pin}; review ${comparison.html_url}`,
      ),
  );
  return { commits: comparison.total_commits, problems };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sources = pinnedSources(readSupportTree().records);
  if (sources.length === 0) console.log('support upstream: no record pins upstream files');
  let failed = false;
  for (const source of sources) {
    const result = await compareSource(source, fetch, process.env['GITHUB_TOKEN']);
    if (result.problems.length === 0) {
      console.log(
        `${source.label}: ${source.paths.length} path(s) unchanged in ${result.commits} upstream commit(s) since ${source.repo}@${source.commit.slice(0, 8)}`,
      );
    }
    for (const problem of result.problems) console.error(problem);
    failed ||= result.problems.length > 0;
  }
  process.exit(failed ? 1 : 0);
}
