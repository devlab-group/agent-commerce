# Writing adapters and payment providers

Protocol adapters and payment providers translate external protocols into the
canonical contracts in `src/core`; they must not copy protocol-specific types
into core.

A new implementation for an existing protocol or rail name needs no core
changes. Only this package may extend `ProtocolName` and `PaymentMethodName`.
Both unions are part of the frozen [public contract](contracts.md). For a new
name, get approval and update the contract before implementation.

## Registering a new protocol or rail name

A new name crosses the public contract and runtime wiring. After approval:

1. Update the type and its `_KEYS` record. `src/core/domain/common.ts` builds
   the runtime lists from these records.

   - Give each new protocol its own subpath. Augment `ProtocolNames` in the
     entry file, as in `src/ucp.ts`, so existing exhaustive checks still work
     in programs that don't import the subpath. Exclude the new name from
     the key type of `PROTOCOL_NAME_KEYS`.
   - Do not add rail names in 2.x. Each new name widens the union for every
     consumer. In a later major release, add the name to both
     `PaymentMethodName` and `PAYMENT_METHOD_NAME_KEYS`.

2. Add its strict config block to `src/config/schema/raw.ts`, and its
   normalization to a module under `src/config/schema/` that `normalize.ts`
   calls.
3. Wire a protocol adapter in `src/gateway/run.ts`, or build a payment rail in
   `src/gateway/payment-providers.ts`. Import an adapter or rail that needs an
   optional peer through `importOptionalPeer`, inside its `enabled` branch.
4. Implement `RailCarrier` under the new rail's directory and register it in
   `CARRIERS` in `src/payments/carriers.ts`. TypeScript requires a carrier for
   every `PaymentMethodName`. Keep the carrier's import graph free of optional
   peers because the main entry and `./mcp` both load the registry.

   The carrier reads proofs, formats challenges, receipts and refusals for HTTP
   and MCP, and provides MCP's proof instructions for tool discovery. The HTTP
   route handles `Cache-Control: no-store` on challenges and sends
   `PAYMENT-RESPONSE` for settled payments. For resources with several rails,
   MCP and A2A use the carrier's `claims` function to match a `_payment` string
   to exactly one rail before verification. With one rail, the adapter passes
   the string straight to the pipeline for that rail.
5. If it has distinct optional dependencies, add the narrow subpath, build
   entry, package export, optional peer and the real-package check in
   `tests/unit/cli/packaging.test.ts`.
6. Add a support record under `src/support/` and its name to
   `SUPPORT_RECORD_NAMES` in `scripts/support-record.ts`. Add a descriptor,
   and discovery and `doctor` output. Update the frozen contract and
   conformance coverage. Add a page under `docs/protocols/` with the region
   markers its record needs, list it in [protocols.md](protocols.md), and run
   `npm run support:write`. `tests/integration/support-record.test.ts` names
   any region that is missing or out of date.

   If the record or one of its features lists files in `spec.source.paths`,
   run `npm run support:upstream` before each release. The command compares
   the pinned commit with the upstream default branch through the GitHub API.
   It exits with status `1` if GitHub reports a change to a listed file or
   the comparison fails.

## Protocol adapters

Implement `ProtocolAdapter`, or `HttpProtocolAdapter` for an HTTP-mounted
protocol. `start()` receives a `ProtocolAdapterContext` containing the pipeline,
resource registry, event sink, logger, clock, id generator and public base URL.

For adapters whose protocol payload carries invocation input as an object, such
as MCP and A2A, the core flow is:

```ts
try {
  const requestId = context.ids.next(protocol);
  const resource = context.resources.get(resourceId);
  const { input, payment, authorization } = extractReservedInputFields(
    rawInput,
    resource,
    requestId,
  );
  const outcome = await context.pipeline.execute({
    requestId,
    resourceId,       // parsed from the protocol request
    input,            // reserved proof fields removed
    protocol,
    receivedAt: context.clock.nowIso(),
    ...(payment ? { payment } : {}),
    ...(authorization ? { authorization } : {}),
  });

  return mapProtocolOutcome(outcome);
} catch (error) {
  return mapProtocolError(toCommerceError(error));
}
```

The adapter owns wire parsing and response mapping. Its preliminary resource
lookup supports carrier parsing and protocol exposure checks; the pipeline
resolves the resource again for execution. MCP and A2A embed canonical
payment-required and error envelopes in their protocol results, while ACP maps
them to ACP bodies. The canonical HTTP invoke route uses headers and lives in
`src/gateway/routes.ts`; an `HttpProtocolAdapter` instead owns a protocol-specific
raw HTTP mount. The pipeline owns authoritative resource lookup, input
validation, authorization, payment, backend execution and receipts.

### Adapter rules

- Send every invocation through `pipeline.execute()`; never call a merchant
  backend directly.
- Surface `PaymentRequiredOutcome`; do not calculate prices or verify proofs.
- Import canonical types instead of redeclaring them.
- Use `toPaymentRequiredEnvelope()` and
  `toErrorEnvelope(toCommerceError(error))` where the wire contract permits.
  Protocols such as ACP map canonical outcomes and errors into their own
  response bodies. If your `HttpProtocolAdapter` uses its own error format,
  implement `refuseBusy` for requests over the concurrency limit and
  `refuseTooLarge` for bodies over the mount's size limit. The gateway
  defaults to a `GATEWAY_BUSY` envelope and a JSON-RPC 413, respectively.
  Never expose stack traces or internal errors.
- For input-object protocols, call
  `extractReservedInputFields(rawInput, resource, requestId)` to separate
  `_payment` and `_authorization` from the resource input. The helper labels
  a payment proof with the first method in `resource.paymentMethods`. If your
  adapter accepts proofs for multiple rails, identify the rail from the proof
  or its carrier and set `payment.method` before calling the pipeline. The
  canonical HTTP invoke route reads payment and authorization proofs from headers.
- Keep handler failures inside the adapter and report health through
  `health()`.
- Pin `descriptor.supportedSpec` and list implemented `capabilities`. Derive
  `status` and `unsupported` from the adapter's record in `src/support/`.
  Keep the adapter `experimental` until conformance coverage supports promotion.

### Adapter review checklist

- [ ] map `CommerceResource` schemas into the protocol's discovery format
- [ ] normalize requests into `CanonicalRequest`
- [ ] use the shared envelopes where the wire contract permits; otherwise test
      the protocol-specific mapping
- [ ] publish an accurate `AdapterDescriptor`
- [ ] pin the specification revision in fixtures
- [ ] run contract tests through a real protocol client, not only adapter
      internals
- [ ] update the support matrix in [protocols.md](protocols.md)
- [ ] keep protocol-specific dependencies and types out of `src/core`

## Payment providers

Implement `createRequirement`, `verify`, `charge` and `health`. Set
`lifecycle` to describe how the rail verifies and settles payments. Keep the
deprecated `settle` method to satisfy the 2.x `PaymentProvider` type.
[Upgrading to 3.0](migration-3.0.md#payment-providers) covers the replacements.

This sketch leaves out the rail's proof handling and challenge envelope.

```ts
const provider: PaymentProvider = {
  name,
  descriptor,
  lifecycle: {
    verification: 'separate',
    settlement: 'synchronous',
    committed: 'on-charge',
    final: 'on-settled',
    uncertainOutcomes: ['unconfirmed'],
    retryAfterRejection: false,
  },

  async createRequirement(context) {
    return {
      id: ids.next('payment'),
      requestId: context.requestId,
      resourceId: context.resource.id,
      provider: name,
      amount: context.amount,
      currency: context.currency,
      destination: options.destination, // merchant-controlled
      paymentFlow: 'upfront', // Use 'authorization' to charge after the backend succeeds
      challenge: { provider: name, version, accepts, envelope },
    };
  },

  async verify(context) {
    // Validate only. Return rejected for a bad proof and include a replayKey
    // derived only from the authorization when verification succeeds.
  },

  async charge(context) {
    // The pipeline calls this after verifying the proof and reserving its replay key.
    // Return { status: 'settled', result }, { status: 'rejected', result },
    // or an uncertain outcome listed in lifecycle.uncertainOutcomes.
  },

  async settle(context) {
    // Retain this for the 2.x type. The pipeline uses `charge` with this lifecycle.
  },

  async health() {
    return { status: 'pass', checkedAt: clock.nowIso() };
  },
};
```

### Lifecycle

| Field                 | Values                                           | Effect                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verification`        | `separate`, `atomic`                             | With `separate`, `verify` checks the proof without moving funds and `charge` submits the payment. With `atomic`, `verify` runs local checks and `charge` verifies and pays in one step. |
| `settlement`          | `synchronous`, `asynchronous`                    | List `pending` exactly when settlement is `asynchronous`. An asynchronous rail must implement `reconcile`.                                                                              |
| `committed`           | `on-charge`, `on-settled`                        | Funds commit on submission or at settlement, respectively. With `on-settled`, omit `unconfirmed` and `pending` from `uncertainOutcomes`.                                                |
| `final`               | `on-settled`, `external`                         | A settled verdict is final with `on-settled`. With `external`, finality is determined outside the request and the rail must implement `reconcile`.                                      |
| `uncertainOutcomes`   | Any of `not-submitted`, `unconfirmed`, `pending` | List the uncertain outcomes `charge` may return.                                                                                                                                        |
| `retryAfterRejection` | Boolean                                          | Set to `true` to let the pipeline reserve a rejected attempt again. The rail must still refuse a spent authorization.                                                                   |

`createGateway` calls `createExecutionPipeline`, which validates the
declaration during construction. Construction fails with `CONFIG_INVALID` for an
incomplete `lifecycle` and `charge` pair, an unknown value, an invalid outcome
list, a missing required `reconcile` hook or a scorer on an atomic rail.
`committed` and `final` are used only in construction checks.

Atomic rails charge before the backend. The pipeline rejects an initial
`authorization` requirement with `CONFIG_INVALID` before issuing a challenge.
It checks again after verifying a proof against the selected requirement.
The pipeline skips scoring and adds `data.verification: 'atomic'` to
`payment.verified`.

The built-in x402 and MPP providers declare `separate`, `synchronous`,
`on-charge` and `on-settled`. x402 lists `not-submitted` and `unconfirmed`
and enables retries after rejection. MPP lists only `unconfirmed` and leaves
`retryAfterRejection` disabled.

### Charge outcomes

| Outcome         | Payment attempt                                       | AP2 hold         | Event                                                                              | Pipeline result                                                                                     |
| --------------- | ----------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `settled`       | `settled`, with any reference                         | Consumed         | `payment.settled`                                                                  | Continues toward delivery.                                                                          |
| `rejected`      | `rejected`, with any reason and reference             | Released         | `payment.rejected`, with any reason                                                | `PAYMENT_SETTLEMENT_FAILED` (HTTP 402), with the challenge if the requirement supplies an envelope. |
| `not-submitted` | `rejected`, with the reason                           | Released         | `payment.rejected` with `reason: 'settlement-not-submitted'` and `providerReason`  | `PAYMENT_PROVIDER_UNAVAILABLE` (HTTP 503). No charge was submitted.                                 |
| `unconfirmed`   | `settlement-uncertain`, with any reference and reason | Marked uncertain | `payment.rejected` with `reason: 'settlement-uncertain'` and any `transactionHash` | `PAYMENT_SETTLEMENT_FAILED` (HTTP 502) with `details.settlementUncertain: true`.                    |
| `pending`       | `settlement-uncertain`, with the reference            | Marked uncertain | `payment.rejected` with `reason: 'settlement-pending'` and `transactionHash`       | Same error as `unconfirmed`, plus `details.settlementPending: true`.                                |

The pipeline treats a throw, an undeclared uncertain outcome or a verdict
with a mismatched `result.status` as `unconfirmed`. A `not-submitted` outcome
needs a nonempty reason, and `pending` needs a nonempty reference. Only a
`settled` charge lets the backend response reach the buyer.

### Provider rules

- Leave funds untouched during `verify`. Submit the payment in `charge`.
- Return `not-submitted` only when you know the rail sent nothing. The pipeline
  releases the hold, and the rail's retry policy determines whether it can
  reclaim the attempt. If funds may have moved, return `unconfirmed` with any
  transaction reference. Either outcome can carry the underlying error in
  `cause` for adapter logging. The pipeline keeps `cause` out of buyer-facing
  error envelopes and payment records.
- Derive `replayKey` only from the payment authorization, never from the
  request id. The same authorization must collide across requests.
- Return `rejected` for an invalid proof. If the provider cannot reach a
  verdict, throw a `CommerceError` with code `PAYMENT_PROVIDER_UNAVAILABLE` so
  clients can distinguish a bad payment from an outage. An untyped throw from
  `verify` becomes `PAYMENT_INVALID`.
- Accept decimal display-unit strings and convert to base units without
  floating point.
- Set `destination` from merchant configuration. It must never be a
  gateway-owned wallet.
- Never require a buyer or merchant production private key. If the rail uses a
  facilitator key, keep that role separate from buyer and merchant custody.
- Keep `health()` fast. Its `detail` is optional and may be dynamic; the
  framework does not sanitize it, so treat it as operator-visible and avoid
  secrets. Prefer a failed health result to throwing.

### Provider review checklist

- [ ] negative tests cover missing, malformed, expired, replayed, wrong-amount,
      wrong-recipient, wrong-network and wrong-asset proofs, plus provider
      unavailability and backend failure after successful settlement
- [ ] `charge` tests cover each outcome in `lifecycle.uncertainOutcomes` and the pipeline's handling of a throw
- [ ] settlement tests prove a real deterministic state change, not a mocked
      success
- [ ] no buyer or merchant production key is held by the gateway
- [ ] the descriptor lists supported and unsupported behavior accurately
- [ ] the rail's page under `docs/protocols/`, the support matrix in
      [protocols.md](protocols.md), and [payment-flow.md](payment-flow.md) are
      updated
