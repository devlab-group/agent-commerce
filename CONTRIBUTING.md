# Contributing

Thanks for contributing to Agent Commerce Gateway. These rules keep protocol
support, payment behavior and area boundaries consistent.

## Ground rules

1. **Scope discipline is a release requirement.** Supported: MCP, HTTP, x402
   and A2A. A2A is off by default; its x402 extension is experimental.
   MPP, ACP, UCP and AP2 are experimental and off by default. The OpenAPI
   import CLI command is experimental too. New protocols and rails land after the
   adapter model survives real use. Maintainers set the priority of each
   proposal, and new capabilities are deferred by default.
2. **Never make the gateway custodial.** No PR may introduce storage of a
   merchant or buyer private key, seed phrase or fund custody. See
   [`SECURITY.md`](SECURITY.md).
3. **Paid resources fail closed.** No PR may add a path that delivers a paid
   resource without a successful verify + replay reservation + settle.
4. **Canonical model first.** Protocol- or chain-specific types must not appear
   in `src/core`. Map at adapter boundaries.
5. **Tests ship with implementation.** Code without a happy path *and* a
   negative path is not a complete change.
6. **Accurate support claims.** Label partial support `experimental`,
   `partial` or `planned`. Back wider compatibility claims with tests.

## AI-assisted contributions

You may use AI tools. You are responsible for everything you submit, whichever
tool wrote it.

1. **Disclose it.** If AI generated any code, tests, docs or text in your issue,
   PR or comment, name the tool and what it generated. The issue and PR
   templates have a section for this, and CI fails a PR from a fork until it is
   filled in. Spelling fixes, translation, search and single-line completions do
   not count.
2. **Check it yourself.** Read every line and run the code and its tests.
   Reproduce a bug before you report it. Never submit output, logs or
   benchmarks you did not produce.
3. **Understand it.** You must be able to explain every change. Answer review
   comments yourself instead of pasting a tool's reply.
4. **Keep a person in charge.** Bots and agents may not open issues or PRs, or
   comment, on their own unless a maintainer set them up.
5. **Cut the noise.** Remove filler, repeated tests and unrelated edits before
   you ask for review.

Maintainers, the people with write access to this repository, do not have to
disclose AI use. The other rules apply to them too.

Disclosure does not count against you. Hidden AI use or unchecked output does:
maintainers may close the issue or PR without review and block repeat
offenders.

## Security rules for PRs

1. **Report vulnerabilities privately**, as [`SECURITY.md`](SECURITY.md)
   describes. Do not open a public issue or PR for one, even with a fix.
2. **No secrets.** Keep private keys, tokens, `.env` files and customer data out
   of code, tests, logs and screenshots. A development key must be a well-known
   public one, labeled `LOCAL DEVELOPMENT ONLY - DO NOT FUND`.
3. **Justify dependencies.** Explain every added or upgraded package. A new
   runtime dependency needs an agreed issue first.
4. **Leave `.github/` and `deploy/` alone** unless an agreed issue covers the
   change. Pin actions to a commit SHA, give each job the fewest permissions it
   needs, and never use `pull_request_target`.
5. **Keep tests offline.** `npm test` and `npm run test:e2e` must not call
   public RPCs, hosted facilitators or AI services. Never add a CI job that
   spends funds.
6. **No hidden behavior.** Do not add telemetry, install scripts, obfuscated
   code or prebuilt binaries.

## Getting set up

```bash
git clone <repo> && cd agent-commerce
npm install
docker compose up -d # Anvil + MockUSDC + merchant API + gateway + dashboard
npm run agent-commerce -- doctor --config config-demo.yaml
npm run demo:agent
```

Requirements: Node >= 22, npm 10, Docker, and [Foundry](https://getfoundry.sh)
(`anvil`, `forge`, `cast`) for the chain work. `npm run build` uses tsup 9,
which supports Node 22.18 or later, 24.11 or later, and 26 and up. On Linux, if your user is not
UID/GID 1000, see the note in the [README](README.md#quickstart) before
`docker compose up`.

## The loop

```bash
npm run verify # contract + lint + typecheck + test - run this before opening a PR
npm run test:e2e # deterministic end-to-end (boots its own chain)
npm run lint:fix
```

Scope a run to one area with `npx vitest run tests/unit/<area>`.

A change is not mergeable if the contract surface changed unannounced,
TypeScript fails, lint fails, required tests fail, or the deterministic E2E
fails.

### A2A TCK

The `tck` CI job runs the [A2A TCK](https://github.com/a2aproject/a2a-tck) at
MUST level against the gateway configured by `tests/tck/config.yaml`. It
compares failures and skips with `conformance.upstream` in
`src/support/a2a.json` and fails on a mismatch. The record lists individual
outcomes and shared skip messages, with a reason for each. Update it in the
same commit when these outcomes change.

To run locally, check out the TCK at the recorded commit and install Python
3.15 and [uv](https://docs.astral.sh/uv/). Run the comparison even if the TCK
command exits non-zero:

```bash
npm run demo:merchant &
AGENT_COMMERCE_CONFIG=tests/tck/config.yaml npx tsx src/gateway/main.ts &
# in the TCK checkout
uv sync --frozen
uv run --frozen ./run_tck.py --sut-host http://127.0.0.1:8099 --transport jsonrpc --level must
# back in this repository
npx tsx scripts/tck-compare.ts <tck checkout>/reports/junitreport.xml
```

### UCP conformance suite

The `ucp-suite` CI job runs the
[UCP conformance suite](https://github.com/Universal-Commerce-Protocol/conformance)
against a local gateway. `tests/ucp-suite/serve.ts` starts the gateway, a stub
merchant and a proxy that supplies the platform's API key.

CI compares failures, skips and shared skip messages in the JUnit report
with `conformance.upstream` in `src/support/ucp.json`. A mismatch fails the
job, as does a missing report or one with no test cases. Update the record
in the same commit as any change to the expected results.

To run locally, install [uv](https://docs.astral.sh/uv/) and check out the
suite at the commit in that record. The merchant uses port 3100, the proxy
8180 and the gateway 8181. The suite receives order events on port 8284
and serves platform profiles on port 8285.

Replace `<this repository>` and `<suite checkout>` with absolute paths.
Run the comparison even if pytest exits with a nonzero status.

The suite's repository has no lockfile. `tests/ucp-suite/uv.lock` pins its
Python packages instead. The lockfile needs Python 3.11 or later, because
`dnspython` has no patched release for 3.10. The `sed` command below raises the
suite's minimum version to match. If `uv sync --locked` fails after you change
the pinned commit, run `uv lock` in the suite checkout after `sed` and copy the
result back.

```bash
SIMULATION_SECRET=local npx tsx tests/ucp-suite/serve.ts &
# in the suite checkout
sed -i.bak 's/^requires-python = .*/requires-python = ">=3.11"/' pyproject.toml
cp <this repository>/tests/ucp-suite/uv.lock .
uv sync --locked
SERVER_URL=http://localhost:8180 SIMULATION_SECRET=local \
  FLAGS_conformance_input=<this repository>/tests/ucp-suite/conformance_input.json \
  FLAGS_fixture_config=<this repository>/tests/ucp-suite/test_fixtures.json \
  uv run --frozen pytest --junitxml=report.xml
# back in this repository
npx tsx scripts/tck-compare.ts <suite checkout>/report.xml ucp
```

## Architecture you need to know before writing code

Read, in order:

1. [`docs/architecture.md`](docs/architecture.md) - the shape of the system.
2. [`docs/contracts.md`](docs/contracts.md) - the frozen cross-area contract.

Every protocol adapter calls `ExecutionPipeline.execute`. Adapters map protocol
requests and responses; the pipeline handles backend calls and payment.

## Adding a protocol adapter

See [`docs/contributing-adapters.md`](docs/contributing-adapters.md). Checklist:

- [ ] schema mapping from `CommerceResource`
- [ ] request normalization into `CanonicalRequest`
- [ ] deterministic mapping of `CommerceError` and `PaymentRequiredEnvelope`
- [ ] an honest `AdapterDescriptor` (`supportedSpec`, `capabilities`,
      `unsupported`, `status`)
- [ ] conformance fixtures pinning the spec revision
- [ ] contract tests driven through a real client of that protocol
- [ ] documentation and a support-matrix row

## Adding a payment rail

Implement `PaymentProvider`. Required before review:

- [ ] `verify` has no fund-moving side effects
- [ ] a `replayKey` derived only from the payment authorization
- [ ] negative tests: no payment, malformed, wrong amount, wrong recipient,
      wrong network, wrong asset, replay, provider unavailable
- [ ] a deterministic settlement proof - real state change, not a mocked success
- [ ] no buyer or merchant private key required; keep a local facilitator's
      gas signer separate

## Adding an authorization method

Implement `AuthorizationProvider`. Authorization gates settlement; it never
moves money and never unlocks a resource on its own. Required before review:

- [ ] verification and reservation are one atomic step, before settlement
- [ ] a replay identity that survives re-presentation of the same proof
- [ ] binding to the resolved resource, input and price, not just to a signature
- [ ] `consume` / `release` / `markUncertain` finalizers, with release reserved
      for failures that provably moved no money
- [ ] static trust only: no key discovery, no outbound request from a proof
- [ ] `AUTHORIZATION_*` error codes, never a payment code, and a coarse
      rejection reason that is not an oracle for trust policy
- [ ] nothing of the proof itself in a receipt, an event or a log

AP2 is the worked example: [`docs/protocols/ap2.md`](docs/protocols/ap2.md).

## Publishing

The repository has one `package.json` and publishes
**`@devlab.group/agent-commerce`**. The package includes the `agent-commerce`
binary and five library paths - `.`, `./ap2`, `./mcp`, `./mpp` and `./x402` -
built from `src/` into `dist/`.

The main entry and CLI must not statically import optional peers. Load peers
through the subpaths that use them; see
[published entry points](docs/contracts.md#published-entry-points) for the import map.
Architectural boundaries are directories under `src/`, not package manifests.
The packaging tests enforce both, and reject a `pnpm-workspace.yaml` file or a
`packages/` directory.

```bash
npm run build # bundle -> dist/index.js + dist/cli/index.js
npm run test:cli:dist # run the built binary under plain node
npm run pack:dry # inspect what would be published
```

The tarball includes `package.json`, `dist/`, `README.md` and `LICENSE`.
Source, tests, demos, scripts and docs stay in the repository. Sourcemaps in
`dist/` embed the public TypeScript source for stack traces.

Never run `npm publish` without explicit maintainer approval.

## Commits and PRs

Conventional commits: `type(scope): subject`, lower case, no trailing full stop.
Types in use are `feat`, `fix`, `docs`, `test`, `chore` and `refactor`; the
scope is the area you touched (`core`, `config`, `pipeline`, `gateway`,
`runtime`, `ap2`, `acp`, `openapi`, `cli`, `payment`), and repo-wide changes
drop it. Keep commits small and coherent.

```text
feat(pipeline): enforce authorization before payment settlement
test(acp): add stable checkout conformance coverage
```

A PR should say what changed, why, how you tested it, and what it does **not**
cover. Fill in every section of the PR template. A feature or behavior change
needs an issue where a maintainer agreed to it; bug fixes and doc corrections
can go straight to a PR.

## Reporting bugs

Use the bug report form. Include the version or commit, your
`agent-commerce doctor --json` output (it contains no secrets), what you
expected, and what happened. For security issues, follow
[`SECURITY.md`](SECURITY.md) instead - do not open a public issue.

## Code of conduct

Be straightforward and civil. Assume good faith, disagree with the argument
rather than the person, and keep reviews about the code.

## License

By contributing you agree that your contributions are licensed under the
Apache License 2.0.
