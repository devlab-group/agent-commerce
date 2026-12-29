import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { aiSectionProblem } from '../../scripts/pr-ai-section';

// Fill in the real template to catch wording that drifts from the script
const TEMPLATE = readFileSync('.github/pull_request_template.md', 'utf8');
const ONE_BOX = 'Check exactly one box in the "AI use" section';

function fill(...replacements: [from: string, to: string][]): string {
  return replacements.reduce((body, [from, to]) => {
    expect(body).toContain(from);
    return body.replace(from, () => to);
  }, TEMPLATE);
}

const notUsed: [string, string] = ['- [ ] I did not use AI', '- [x] I did not use AI'];
const used: [string, string] = ['- [ ] I used AI', '- [x] I used AI'];
const tools: [string, string] = ['they generated:', 'they generated: Claude Code, the tests'];
const checks: [string, string] = ['checked their output:', 'checked their output: ran them'];

describe('aiSectionProblem', () => {
  it.each([
    ['no AI use', fill(notUsed)],
    ['AI use with both details', fill(used, tools, checks)],
    [
      'a capital X and CRLF line endings',
      fill(used, tools, checks).replaceAll('[x]', '[X]').replaceAll('\n', '\r\n'),
    ],
    [
      'a comment opener quoted in an earlier section',
      fill(notUsed, ['## What this does not cover', '## What this does not cover\n\n`<!--`']),
    ],
    [
      'details on their own lines',
      fill(used, ['they generated:', 'they generated:\n  - Codex: docs'], checks),
    ],
  ])('accepts %s', (_, body) => {
    expect(aiSectionProblem(body)).toBeUndefined();
  });

  it.each([
    ['an untouched template', TEMPLATE, ONE_BOX],
    ['both boxes checked', fill(notUsed, used, tools, checks), ONE_BOX],
    ['AI use without the tools', fill(used, checks), 'Fill in "Tools, and what they generated:"'],
    ['AI use without the checks', fill(used, tools), 'Fill in "How I checked their output:"'],
    [
      'a detail given only in a comment',
      fill(used, ['they generated:', 'they generated: <!-- Codex -->'], checks),
      'Fill in "Tools, and what they generated:"',
    ],
    ['an empty description', '', 'The "AI use" section is missing'],
    [
      'a deleted section',
      fill(notUsed, ['## AI use', '## Notes']),
      'The "AI use" section is missing',
    ],
  ])('refuses %s', (_, body, problem) => {
    expect(aiSectionProblem(body)).toBe(problem);
  });
});
