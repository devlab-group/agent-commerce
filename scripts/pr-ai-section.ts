// Check the "AI use" section of a PR description. CI runs this with plain Node
// before any install: import only `node:` modules and use only type syntax that
// Node can strip.
//
//   PR_BODY="$(gh pr view <number> --json body --jq .body)" node scripts/pr-ai-section.ts
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep these in sync with .github/pull_request_template.md
const NOT_USED = 'I did not use AI tools';
const USED = 'I used AI tools';
const TOOLS = 'Tools, and what they generated:';
const CHECKS = 'How I checked their output:';

const RULES =
  'https://github.com/devlab-group/agent-commerce/blob/master/CONTRIBUTING.md#ai-assisted-contributions';

const hasText = (value = ''): boolean => /[\p{L}\p{N}]/u.test(value);

/** Name what the section is missing, or return undefined when it is complete */
export function aiSectionProblem(body: string): string | undefined {
  // Find the section before removing comments: an earlier section may quote `<!--`
  const section = body
    .split(/^## /m)
    .find((part) => /^AI use\s/.test(part))
    ?.replaceAll(/<!--[\s\S]*?-->/g, '');
  if (section === undefined) return 'The "AI use" section is missing';
  const checked = (label: string): boolean =>
    section.split('\n').some((line) => /^\s*[-*] \[x\] /i.test(line) && line.includes(label));
  const used = checked(USED);
  if (used === checked(NOT_USED)) return 'Check exactly one box in the "AI use" section';
  if (!used) return undefined;
  const [tools, checks] = (section.split(TOOLS)[1] ?? '').split(CHECKS);
  if (!hasText(tools)) return `Fill in "${TOOLS}"`;
  if (!hasText(checks)) return `Fill in "${CHECKS}"`;
  return undefined;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problem = aiSectionProblem(process.env['PR_BODY'] ?? '');
  if (problem !== undefined) {
    console.log(
      `::error::${problem}. Edit the PR description to rerun this check. Rules: ${RULES}`,
    );
    process.exit(1);
  }
  console.log('The "AI use" section is complete');
}
