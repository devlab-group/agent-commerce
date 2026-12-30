# Protocol support

This page lists each protocol's status, pinned revision and implemented
subset. Each protocol's page describes that subset in detail.

## Support matrix

<!-- support-record:begin matrix -->

| Protocol               | Status       | Role                                                                                                                                                                              | Revision                                                                                                          | Implemented subset                                                                                                                                                    |
| ---------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **HTTP**               | Supported    | Transport that carries x402 and MPP payments on each resource's invoke route.                                                                                                     | native                                                                                                            | resource routes and rail-specific payment headers                                                                                                                     |
| **MCP**                | Supported    | Transport that carries x402 and MPP payments in tool calls.                                                                                                                       | MCP `2026-07-28` and `2025-11-25`; `@modelcontextprotocol/server@2.3.0`                                           | tool discovery, invocation, payment-required and error mapping                                                                                                        |
| **x402**               | Supported    | Payment rail, carried by HTTP, MCP and A2A.                                                                                                                                       | x402 v2; `@x402/core@2.30.0`, `@x402/evm@2.30.0`, `@x402/svm@2.30.0`, `@x402/near@2.30.0`                         | `exact` on EVM through EIP-3009 or Permit2, on Solana, and on NEAR (partial): challenge, verification, settlement and replay binding; Nano send blocks (experimental) |
| **MPP**                | Experimental | Payment rail, carried by HTTP, MCP and A2A.                                                                                                                                       | drafts at `tempoxyz/mpp-specs@806fdb8`; `mppx@0.23.5`                                                             | `charge`/`evm`/EIP-3009 with USDC on Base Sepolia and Base, over HTTP, MCP and A2A                                                                                    |
| **A2A**                | Supported    | Transport that carries x402 and MPP payments in `SendMessage`, including through the x402 extension.                                                                              | v1.0.1; negotiation `1.0`; `JSONRPC` binding                                                                      | Agent Card, `SendMessage` with `returnImmediately`, `GetTask`, `ListTasks`, `CancelTask` and the paid flow                                                            |
| **ACP**                | Experimental | Checkout API that forwards checkout operations to the merchant, whose payment handler receives `payment_data`. Gateway checkout routes are free and carry no x402 or MPP payment. | stable snapshot `2026-04-17`; REST binding                                                                        | discovery and the five checkout operations                                                                                                                            |
| **UCP**                | Experimental | Forwards checkout and order requests to the merchant, whose payment handler receives the buyer's credentials. UCP routes are free and carry no x402 or MPP payments.              | version `2026-04-08`, commit `9c9d6fc`; REST binding                                                              | business profile, five checkout operations, order retrieval and the `discount` and `fulfillment` extensions                                                           |
| **AP2**                | Experimental | Authorization method, not a payment rail: a paid resource can require a verified mandate in addition to its x402 or MPP payment, never instead of it.                             | v0.2.0, tag 2026-04-28, commit `b4587ac`; Direct mode; `jose@6.2.12`, `@sd-jwt/core@0.20.1`, `canonicalize@5.0.0` | closed Checkout Mandate verification before settlement and optional Checkout Receipts                                                                                 |
| **ERC-8409**           | Experimental | x402 feature: EIP-712 signed quotes on the EVM offers of a challenge.                                                                                                             | draft `SergeevDmitry/ERCs@0ee33230`                                                                               | signed quotes on x402 EVM offers; issuer published in `/.well-known/agent-commerce`                                                                                   |
| **A2A x402 extension** | Experimental | A2A feature: x402 payment inside a task, through status message metadata and a follow-up payment message.                                                                         | v0.1.0, commit `a5590226`                                                                                         | `TASK_STATE_INPUT_REQUIRED` with x402 v2 requirements, payment by a follow-up message on the task, receipts in the final status; A2A 1.0 wire forms, x402 only        |

<!-- support-record:end -->

Experimental components are disabled unless configured and support only the
subsets their pages describe.

AP2 is an authorization method, not a transport or payment rail. It appears in
`authorizationProviders` in gateway discovery and has no AP2-specific mount or
discovery endpoint. See [AP2](protocols/ap2.md).

An AP2-gated resource still requires its configured payment proof. A mandate
authorizes the purchase but does not settle it.

If a resource offers both x402 and MPP, the buyer selects a rail by sending
its proof. See [Choosing a rail](payment-flow.md#choosing-a-rail).

`GET /.well-known/agent-commerce` reports descriptors for registered adapters
and providers, including `supportedSpec`, `capabilities`, `unsupported` and
`status`. For each enabled A2A, ACP, UCP or AP2 component,
`agent-commerce doctor` lists the features it doesn't support.

## Tested combinations

Each row names the test that covers a rail over a surface. E2E rows settle on
a local Anvil chain. Integration rows mock the facilitator and run no chain.
Public testnet and mainnet rows are smoke tests that spend funds and run only
on the wallet holder's machine, never in CI.

<!-- support-record:begin combinations -->

| Rail | Surface | Authorization | Tested at             | Test                                             |
| ---- | ------- | ------------- | --------------------- | ------------------------------------------------ |
| x402 | HTTP    | -             | E2E, local chain      | `tests/e2e/payment/x402-settlement.e2e.test.ts`  |
| x402 | A2A     | -             | E2E, local chain      | `tests/e2e/payment/x402-settlement.e2e.test.ts`  |
| x402 | HTTP    | AP2           | E2E, local chain      | `tests/e2e/authorization/ap2-x402.e2e.test.ts`   |
| x402 | MCP     | -             | E2E, local chain      | `tests/e2e/payment/x402-bazaar.e2e.test.ts`      |
| x402 | MCP     | -             | integration, no chain | `tests/integration/mcp-payment-bindings.test.ts` |
| x402 | HTTP    | -             | public testnet        | `tests/testnet/x402.smoke.test.ts`               |
| x402 | HTTP    | -             | mainnet               | `tests/mainnet/x402.smoke.test.ts`               |
| MPP  | HTTP    | -             | E2E, local chain      | `tests/e2e/payment/mpp-settlement.e2e.test.ts`   |
| MPP  | HTTP    | AP2           | E2E, local chain      | `tests/e2e/authorization/ap2-mpp.e2e.test.ts`    |
| MPP  | MCP     | -             | integration, no chain | `tests/integration/mcp-payment-bindings.test.ts` |
| MPP  | A2A     | -             | integration, no chain | `tests/integration/mpp-carriers.test.ts`         |
| MPP  | HTTP    | -             | public testnet        | `tests/testnet/mpp-base-sepolia.smoke.test.ts`   |
| MPP  | HTTP    | -             | mainnet               | `tests/mainnet/mpp-base.smoke.test.ts`           |

<!-- support-record:end -->

## Promotion criteria

A profile moves from experimental to supported when all four criteria hold.
Each reads fields of the profile's record in `src/support/`:

1. Upstream declares the pinned revision stable (`spec.stable`).
2. Every MUST-level gap against that revision is closed, or the profile
   excludes the feature and lists it (`gaps`, `exclusions`).
3. Conformance evidence exists: the upstream suite where there is one,
   otherwise our tests against the specification's requirements and examples
   (`conformance`). Every MUST test that runs passes, and each skipped test is
   named with its reason. A test that fails only because it contradicts the
   specification, or assumes an input mode the profile does not declare, is
   recorded the same way, with the specification section and the upstream
   report.
4. Operational docs exist, with crash and replay coverage (`docs`,
   `combinations`).

"Supported" covers the recorded subset, never the whole specification. HTTP,
MCP and x402 were supported before 2.8.0 introduced these criteria, and keep
that status. Upstream does not label x402 v2 stable, and its record states that.

Each protocol page draws its **Merchant obligations** section from the
support record's `obligations` field when present. It lists requirements
merchants must meet, such as serving ACP routes over HTTPS or configuring
x402 with a `payTo` account they control. The four criteria above govern
promotion.

For other supported profiles, `npm test` fails if `spec.stable` is not `true`,
a gap is open, `conformance` is missing or `docs` is empty.

A feature with its own pinned revision, such as the A2A x402 extension or
ERC-8409 quotes, needs a supported parent profile and must meet the same
promotion criteria. Checks use the feature's own `spec`, `conformance`
and `docs`, along with gaps tagged with its name. These checks also apply
to features in HTTP, MCP and x402.

A tagged gap counts only toward the named feature. Start its `requirement`
with the feature's title followed by a space, then cite the relevant section
of its specification.

A2A is the first profile promoted under these criteria (2.9.0). CI runs the
A2A TCK at MUST level and compares failures and skips with the record.

## Protocol pages

- [HTTP surface](protocols/http.md): routes, and the payment headers each rail
  uses on the invoke route
- [MCP](protocols/mcp.md): tools, payment over MCP, MCP Registry listings,
  and exclusions
- [A2A](protocols/a2a.md): invocation and payment, the x402 extension, results,
  and exclusions
- [ACP](protocols/acp.md): headers, checkout operations, the payment boundary,
  idempotency, errors, discovery, and exclusions
- [UCP](protocols/ucp.md) covers platform registration, checkout, order lookup,
  payment handling, idempotency, errors, signed order events and exclusions
- [x402](protocols/x402.md): the `exact` scheme on EVM, Solana and NEAR,
  offer configuration, payment flows, the public resource URL, Bazaar metadata
  and mainnet guardrails
- [MPP](protocols/mpp.md): the pinned drafts, the `charge` profile, payment
  flow, problem documents, and exclusions
- [AP2](protocols/ap2.md): mandate verification before a paid resource settles

## Adding a protocol or payment rail

See [contributing-adapters.md](contributing-adapters.md). Adapter and provider
implementations keep protocol-specific logic outside `src/core`; new protocol
or rail names require an approved frozen-contract change.
