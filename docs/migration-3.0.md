# Upgrading from 2.x to 3.0

This guide describes the planned 3.0.0 migration: removing forms deprecated in
2.x, making optional fields required and changing defaults. Review these
changes before upgrading.

## Transactions

The 2.5.0 API adds optional transaction IDs to purchase records and optional
journal methods to `ReceiptStore`. The 3.0.0 plan changes these contracts:

- `transactionId` will be required on `CommerceEvent`, `CommerceReceipt`,
  `PaymentAttempt`, `DeliveredOutcome` and `PaymentRequiredOutcome`. For rows
  written before 2.5.0, the built-in store is planned to supply
  `legacy_<requestId>` when reading, without rewriting its tables.
- The `ReceiptStore` journal methods will be required: `recordTransactionStep`,
  `getTransaction`, `listTransactions`, `getPaymentAttempt` and
  `resolvePaymentAttempt`. Custom stores must implement them.
- `DeliverySummary.receiptId` will become optional. Under the 2.5.0 contract,
  a failed receipt write keeps the ID with `receiptCommitted: false`; 3.0.0
  will omit the ID. If your client requires `receiptId`, update it to handle a
  summary without one.

## Store methods added in 2.6.0

The optional `ReceiptStore` methods added in 2.6.0 are planned to become
required in 3.0.0. Custom stores will need to implement:

- Idempotency claims: `claimIdempotencyKey`, `updateIdempotencyKey` and
  `recoverIdempotencyKeys`.
- Authorization holds: `reserveAuthorizationHold`,
  `transitionAuthorizationHold`, `getAuthorizationHoldState` and
  `listOrphanAuthorizationHolds`.
- Pending tasks: `putPendingTask`, `getPendingTask` and `takePendingTask`.
- Payment attempts: `findPaymentAttemptByReplayKey`.

The 3.0.0 plan also requires `getIdempotencyKey`, added in 2.7.0. Custom stores
implementing it should follow these 2.7.0 rules, checked by the
`@devlab.group/agent-commerce/testing` conformance cases:

- `claimIdempotencyKey` takes an optional `owner` tag, which both it and
  `getIdempotencyKey` return on `in-flight` and `unresolved` results. A store
  that omits it forces verification of every proof before the gateway refuses
  an unfinished payment key.
- `unresolved` claims on `payment:` endpoints expire at `expiresAt`, as
  `completed` claims do. Apply this rule in both the claim sweep and
  `getIdempotencyKey`. Other `unresolved` claims never expire.

The 3.0.0 plan removes these store settings deprecated in 2.6.0:

- `authorization.ap2.replay.path` and `protocols.acp.idempotency.path`.
  Import these files by starting 2.6.x with the keys still set, then remove
  each key after its import succeeds. The 3.0.0 plan includes no import for
  these files. See
  [Deprecated store files](storage.md#deprecated-store-files).
- `Ap2AuthorizationProviderOptions.replayStore` and
  `AcpAdapterOptions.idempotency.path`. Pass `store` with a `ReceiptStore`
  that implements the authorization-hold or idempotency methods.

## Envelopes

2.1.0 deprecated `destination`, `network` and `asset` in
`PaymentRequiredEnvelope.payment`; 3.0.0 will remove them. This envelope is
the HTTP 402 body, MCP `structuredContent` and the A2A task's data part, so the
change affects both TypeScript consumers and wire clients.

Read the corresponding fields from each offer in `accepts`:

| Deprecated field | x402 offer | MPP challenge                   |
| ---------------- | ---------- | ------------------------------- |
| `destination`    | `payTo`    | `request.recipient`             |
| `network`        | `network`  | `request.methodDetails.chainId` |
| `asset`          | `asset`    | `request.currency`              |

MPP's `chainId` is a number; the deprecated `network` uses the string
`eip155:<chainId>`. Multi-offer x402 challenges already omit all three
deprecated fields in 2.x.

## Payment providers

`PaymentProvider.lifecycle` and `charge` are optional in 2.13.0. The 3.0.0
plan makes both required and removes the forms in the left column.

| 2.x form | 3.0.0 replacement |
| --- | --- |
| `settle()` returning a verdict | Return `{ status: 'settled', result }` or `{ status: 'rejected', result }` from `charge()`. Match `result.status` to the outcome. |
| `settle()` throwing a `CommerceError` with `details.settlementNotSubmitted: true` | Return `{ status: 'not-submitted', reason }` and list `not-submitted` in `lifecycle.uncertainOutcomes`. |
| `settle()` throwing for an unknown outcome | Return an `unconfirmed` outcome. Include `reason`, `externalReference` and the error as `cause` when known. |
| `metadata.settleAfterBackend: true` on the requirement | `paymentFlow: 'authorization'` |
| `metadata.reuseRejectedAuthorization: true` on the requirement | `lifecycle.retryAfterRejection: true` |

You can migrate in 2.13.0. During gateway construction, `createGateway` warns
once for each provider that omits `lifecycle`. The built-in x402 and MPP
providers already declare one. For a custom provider, start with the
pipeline's legacy defaults and adjust them to match how your provider charges.

```ts
lifecycle: {
  verification: 'separate',
  settlement: 'synchronous',
  committed: 'on-charge',
  final: 'on-settled',
  uncertainOutcomes: ['not-submitted', 'unconfirmed'],
  retryAfterRejection: false,
},
```

Add `lifecycle` and `charge` together. `createGateway` rejects a provider
that supplies just one. Keep `settle` to satisfy the 2.x type. The pipeline
uses `charge` once both new members are present.

Return `not-submitted` when you know the provider sent nothing. The pipeline
treats a throw from `charge` as `unconfirmed` even if the error carries
`settlementNotSubmitted`. Either outcome can carry the error behind it in
`cause`, which reaches operator logs and nothing else.

## AP2 Checkout Receipt issuers

RFC 7519 requires a Checkout Receipt's `iss` to be an RFC 3986 URI if it
contains `:`. Version 2.12.0 accepts and warns about issuers such as
`https://bücher.example` or a URL with a raw `|` or `{` in its path. The
3.0.0 plan is to reject those issuers during config loading and when
constructing a provider with `createAp2AuthorizationProvider`.

Update `authorization.ap2.receipts.issuer`, or `merchant.publicBaseUrl` if
you rely on the default. Use punycode for international hostnames, such as
`https://xn--bcher-kva.example`, and percent-encode characters where URI
syntax requires it. Discovery publishes the updated issuer after you apply
the config. Previously signed receipts keep their original `iss`.
