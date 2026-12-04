# Sharp Labs

Sharp Labs scoring is experimental and disabled by default. Enable
[`integrations.sharpLabs`](../configuration.md#integrationssharplabs) to send
eligible [x402](../protocols/x402.md) EIP-3009 payments to `POST /v2/score` using the stablecoin
rail in Sharp Trust API 2.6.0. The score is advisory. The gateway continues the
payment flow after a decline or a scoring failure.

## x402 payments

The gateway requests one score per eligible attempt after payment
verification, required authorization checks and replay reservation. It
waits up to `timeoutMs` before continuing with settlement or the backend
call. It skips scoring for missing or refused proofs, replays, redeliveries
and Permit2, Solana, NEAR or MPP payments.

Sharp enables the stablecoin rail per organization and scores tokens from
its registry. The API 2.6.0 integration targets Base Sepolia USDC, the only
token listed in the 2026-11-28 registry snapshot. The config loader and the
x402 provider reject scoring on mainnet rails before any signed authorization
can go to Sharp. A score request for an unlisted testnet token still makes
a round trip and can return HTTP 422 `unknown_asset`. The sandbox can also
return HTTP 422 for amounts above `2^53 - 1` base units, roughly 9 billion
USDC or 0.009 tokens for an asset with 18 decimals.

The request includes the exact base-unit amount, currency, network, asset,
`payTo` and the signed authorization with its signature. It uses the
gateway transaction ID as both `psp_reference` and `Idempotency-Key`.
The scoring request omits resource input. Treat the signed authorization as
sensitive payment data. See [payment security](../security.md#payment-security).

The gateway writes each score entry to `data.score` on `payment.verified`
with `scorer: "sharp-labs"` and `durationMs`. Failed requests record
`outcome: "failed"` and the corresponding `reason`.

| Result                                                       | Recorded                                                                                                                                             |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 200 with a valid score, including `fail_open` responses | `outcome: "scored"`, `score`, `decision`, `decisionId`, optional `payment`, `reasonCodes` (up to 20, truncated to 64 characters each) and `failOpen` |
| No answer within `timeoutMs`                                 | `reason: "timeout"`                                                                                                                                  |
| Connection, DNS or TLS failure                               | `reason: "network"`                                                                                                                                  |
| Redirect, left unfollowed                                    | `reason: "redirect"` and `status`                                                                                                                    |
| Other non-200 status                                         | `reason: "status"`, `status` and `error` if the body provides a string error code                                                                    |
| Body larger than 64 KiB                                      | `reason: "too-large"`                                                                                                                                |
| HTTP 200 with an invalid score body                          | `reason: "malformed"`                                                                                                                                |
| Unexpected error in the scoring hook                         | `reason: "hook-error"`                                                                                                                               |

The scorer logs the first failure and any change in failure at `warn`.
Consecutive repeats log at `debug`. Diagnostic fields include the URL origin
and any available status or error code. The scorer omits the API key and
request and response bodies from these fields.

## Outcome reports

After a successful score, the gateway tracks the payment by transaction ID.
It sends reports to `POST /v1/outcomes` in the background.

| When                                                  | `kind`                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------ |
| `payment.settled`                                     | `authorization` with `approved: true`, then `settlement`           |
| `payment.rejected` with reason `settlement-uncertain` | `authorization` with `approved: true`, then `settlement_uncertain` |
| `backend.failed` after settlement in `upfront` flow   | `paid_not_delivered`                                               |

Delivery, backend failure and payment rejection end tracking. An
`authorization` report reserves budget in Sharp (`budgetEffect: reserve`).
The gateway waits for a successful or uncertain settlement before sending
it because API 2.6.0 has no report kind to close the reservation when
settlement is skipped or fails definitively. `approved: true` means the
gateway proceeded with the payment regardless of the score.

Each report includes the decision ID, transaction ID as `psp_reference`,
amount and currency from the score request, and a timestamp. The
`authorization` report uses the time the gateway recorded the score. Other
reports use the triggering event's timestamp. Both `source_event_id` and
`Idempotency-Key` use `<transactionId>:<kind>`.

The gateway sends reports in order for each payment. Each request has a
5-second timeout. Reports live in memory and get one delivery attempt: a
crash, forced stop or failed request can lose them. On normal shutdown, the
gateway lets A2A background tasks finish before draining queued reports.
The gateway tracks up to 10,000 scored payments at once. At capacity it
drops the oldest entry and stops producing reports for that payment.

## ACP checkouts

The merchant backend owns scoring and the payment decision for ACP checkout.
The gateway's scoring applies only to
[x402 payments](#x402-payments). A backend that uses Sharp Labs for card payments calls
`POST /v2/score` on the default card rail before charging a
`completeCheckoutSession` payment. This example uses the merchant's payment
ID for both `psp_reference` and `Idempotency-Key`.

```http
POST /v2/score HTTP/1.1
Host: api.trust.sharp-labs.com
Authorization: Bearer <Sharp API key>
Content-Type: application/json
Idempotency-Key: pay_8Kq2

{"cart": {"total": {"amount_minor": 2599, "currency": "EUR"}}, "psp_reference": "pay_8Kq2"}
```

Follow Sharp's guidance to keep payment credentials out of the score request.
Whether a merchant may share a Shared Payment Token depends on its payment
provider's terms. The backend can report outcomes to `POST /v1/outcomes` or
connect its payment provider in Sharp's console to send them.

## Exclusions

When scoring is enabled, the x402 descriptor at `/.well-known/agent-commerce`
advertises `sharp-labs` in `capabilities`. Buyers can use it to tell whether
eligible signed authorizations go to Sharp Labs. The descriptor lists the
following exclusions in `unsupported` regardless of the scoring setting.

<!-- support-record:begin exclusions:sharp-labs -->

- `blocking or holding a payment on its Sharp Labs score`
- `Sharp Labs scoring of Permit2, Solana, NEAR or MPP payments`
- `Sharp Labs scoring on mainnet`: The Sharp Trust API 2.6.0 integration targets Base Sepolia USDC. Both config loading and x402 provider construction reject scoring on mainnet rails.
- `other scoring vendors and per-resource scoring`
- `Sharp Labs score retries`
- `Sharp Labs outcome reports for reconcile or a manual resolve`: Report these to Sharp Labs with the transaction id as `psp_reference`.
- `Sharp Labs fulfilment, refund and dispute outcome reports`
- `durable Sharp Labs outcome delivery`: A report lost to a crash, a forced stop or a failed request is not resent.
- `Sharp Labs scoring of ACP checkouts`: The merchant backend calls Sharp Labs itself.

<!-- support-record:end -->
