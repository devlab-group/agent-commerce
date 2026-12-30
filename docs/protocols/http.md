# HTTP surface

| Route                                                            | Purpose                                                       |
| ---------------------------------------------------------------- | ------------------------------------------------------------- |
| `GET /health`                                                    | liveness                                                      |
| `GET /ready`                                                     | readiness for the store, adapters and configured providers    |
| `GET /.well-known/agent-commerce`                                | merchant, protocol and provider discovery                     |
| `GET /api/resources`                                             | canonical resource list                                       |
| `GET /llms.txt`                                                  | [guide for AI agents](#llmstxt) when enabled                  |
| `POST /api/resources/:id/invoke`                                 | invoke; returns 402 when proof is absent                      |
| `GET /api/receipts`, `GET /api/events`                           | operator audit                                                |
| `GET /api/payment-attempts`                                      | operator payment ledger; `?uncertain=true` for reconciliation |
| `/mcp`                                                           | MCP Streamable HTTP when enabled                              |
| `/.well-known/agent-card.json`, `/a2a`                           | A2A discovery and JSON-RPC when enabled                       |
| `/.well-known/acp.json`, `/acp/checkout_sessions…`               | ACP discovery and checkout when enabled                       |
| `/.well-known/ucp`, `/ucp/checkout-sessions…`, `/ucp/orders/:id` | UCP business profile, checkout and optional order lookup      |

The invoke route uses the selected rail's headers:

| Rail | Proof                        | Challenge on 402                | Refused proof or spent authorization (402) | Refused settlement (402)                                                | Delivered response                       | Backend error after settlement |
| ---- | ---------------------------- | ------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------- | ---------------------------------------- | ------------------------------ |
| x402 | `PAYMENT-SIGNATURE`          | `PAYMENT-REQUIRED`              | a fresh `PAYMENT-REQUIRED` with `error`    | `PAYMENT-RESPONSE` with `success: false`                                | `PAYMENT-RESPONSE`                       | `PAYMENT-RESPONSE`             |
| MPP  | `Authorization: Payment ...` | `WWW-Authenticate: Payment ...` | a fresh `WWW-Authenticate`                 | a fresh `WWW-Authenticate` and `PAYMENT-RESPONSE` with `success: false` | `Payment-Receipt` and `PAYMENT-RESPONSE` | `PAYMENT-RESPONSE`             |

When the gateway builds several offers, the 402 lists them in `offers` and
includes each rail's challenge header. Offers follow the resource's `payments`
order by default. The first offer determines the body format and content type.
An [`Accept-Payment`](mpp.md#accept-payment) header can move MPP to the front.

To choose a rail, send its proof in the header shown above. Payment responses
use that rail's headers and format. Any retry challenge in a refusal comes
from the selected rail.

In one measured 402 with one offer per rail, `PAYMENT-REQUIRED` and
`WWW-Authenticate` took about 0.6 KB each. The full response headers took about
1.5 KB. Extra x402 offers, quotes, and Bazaar metadata can grow
`PAYMENT-REQUIRED`. Size the reverse proxy's response header buffer for the
largest challenge it will serve. See [quote header sizing](../configuration.md#erc-8409-quotes).

The error body carries `details.challenge` when the pipeline supplies a
retry challenge. Other outcomes:

- If a paid resource receives only a proof for an unoffered rail, the route
  returns the available challenges in a 402 with
  `reason: payment_method_not_offered`. The pipeline skips verification. If the
  request also includes a single proof for an offered rail, the gateway uses
  that proof.
- The gateway ignores an empty or whitespace-only `PAYMENT-SIGNATURE` header.
- If the route recognizes more than one proof for offered rails, it returns
  400 `INPUT_INVALID` with `details.reason: multiple_payment_credentials`
  before verification. This includes two MPP `Payment` credentials.
- A replay returns 409 without a challenge if the first attempt is unfinished,
  has the legacy `failed` status, or its status is unavailable. Issuing another
  challenge could lead to a second payment for the same request.
- Replay `details.network` identifies the paid offer's network. A fresh x402
  challenge on 402 uses that family's replay `error`:
  `invalid_exact_evm_nonce_already_used` on EVM,
  `invalid_exact_near_payload_delegate_action_nonce_already_used` on NEAR, and
  `duplicate_settlement` on Solana, whose SDK has no replay code of its own.
- A missing Permit2 token allowance (`permit2_allowance_required`) returns
  412 Precondition Failed with a fresh `PAYMENT-REQUIRED`, per the `exact`
  EVM scheme. The buyer approves Permit2 and retries.
  `x402HTTPClient.parsePaymentResult` decodes that header only on 402;
  for 412, call `getPaymentRequiredResponse` or read `details.challenge`
  in the response body.
- A settlement without a verdict returns 502 with `PAYMENT-RESPONSE`. Its
  reason is `settlement_pending` when a transaction hash is available, or
  `unexpected_settle_error` otherwise.
- A settled `PAYMENT-RESPONSE` includes `amount` in base units when the
  provider supplies it. Paid deliveries use `Cache-Control: private`; fresh
  402 challenges use `no-store`.
- On a resource with [`idempotency.redelivery`](../configuration.md#resources)
  (experimental), clients supply a retry key through the x402
  [`payment-identifier`](x402.md#payment-identifier) `id` or the MPP
  [`Idempotency-Key`](mpp.md#idempotency-key) header. Redelivery returns the
  stored status and body, relays the stored `Content-Type` under the
  [backend response relay rules](../security.md#backend-response-relay), and
  includes `PAYMENT-RESPONSE`, `Cache-Control: private`
  and `Idempotent-Replayed: true`. MPP also includes `Payment-Receipt` on 2xx
  redeliveries. Retry-key refusals omit challenges. Reusing a key with other
  input or another payer returns 409 on x402 and 422 on MPP. On either rail,
  in-flight claims return 409 with `Retry-After: 1`; unresolved claims return
  409 without it. Matching exact resends are answered before verification;
  other proofs are verified first. See
  [retry after a lost response](../payment-flow.md#retry-after-a-lost-response).
- When [`idempotency.uniquePurchase`](../configuration.md#resources)
  (experimental) blocks a [second payment](../payment-flow.md#one-payment-per-purchase),
  the gateway returns 409 without a challenge or `Retry-After`. Check
  `details.reason` for `purchase_already_paid` or `purchase_payment_pending`.

## llms.txt

Set [`protocols.http.llmsTxt`](../configuration.md#protocolshttpllmstxt) to
`true` to serve a plain-text [llms.txt](https://llmstxt.org/) guide for AI
agents at `GET /llms.txt`. This experimental route is off by default.

Each entry lists the resource name, price and optional description. Paid
entries show any required authorization and only the payment methods with
a registered provider.

The gateway checks `expose` in the following order and uses the first match.

1. `http` links to the resource's invoke URL.
2. `mcp` links to the MCP server and gives the tool ID.
3. `a2a` links to the A2A endpoint and gives the skill ID.

The guide skips checkout operations exposed only through ACP or UCP.

For HTTP resources, the guide explains how to call the endpoint and send
x402 or MPP proofs. Check the 402 challenge for the actual payment terms.

The gateway builds the guide once at startup from the same resources as
`/api/resources`. It omits backend URLs and headers. All links start with
`merchant.publicBaseUrl`. The discovery section links to `/api/resources`,
`/.well-known/agent-commerce` and the discovery documents or endpoints of
enabled protocols.
