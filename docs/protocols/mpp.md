# MPP

**Experimental.** Enable with `payments.mpp.enabled: true`.

The gateway targets `draft-httpauth-payment-01`,
`draft-payment-intent-charge-00`, and `draft-evm-charge-00` at
`tempoxyz/mpp-specs@806fdb8`. It uses the pre-1.0 `mppx`, an optional peer
pinned to the version under [Pins](#pins). For EIP-3009, the gateway follows
`mppx`: it hashes `JSON.stringify([id, realm])` with keccak256 to derive the
nonce. The EVM draft instead hashes `abi.encodePacked(id, realm)`. Credentials
using the draft nonce, including those produced by `mppx` 0.12 or earlier, fail
verification with `wrong_nonce`.

Later drafts or `mppx` releases may change the wire format again, so MPP
remains experimental.

The implemented profile is `charge` intent, `evm` method and EIP-3009
`authorization` credential, using USDC on Base Sepolia or Base. The challenge
is HMAC-bound to the resource, a per-request `_mpp_nonce` (so concurrent
challenges issued in the same millisecond get distinct IDs), and the payment
terms. It includes the canonical Permit2
address in `methodDetails.permit2Address`, as `draft-evm-charge-00` requires
for every credential type. The credential is verified locally,
then checked by the x402 settlement provider. Both checks run in `verify`,
before replay reservation; settlement broadcasts later.

For an HTTP request with a body, the challenge includes an RFC 9530
`sha-256` digest of the original body bytes. During credential verification,
the paid request must send the same bytes: equivalent JSON with different
spacing returns `body_digest_mismatch`. MCP and A2A challenges omit the digest
because their payment proof travels in the request body.

For a string credential, send `Payment`, one or more ASCII spaces, and the
credential JSON encoded as unpadded base64url. The echoed challenge's `method`
must use only lowercase ASCII letters. `mppx` 0.23.5 caps the full `Payment`
value at 64 KiB. The same limit applies to MCP credential objects after the
gateway serializes them to that format. The provider reports decoding failures
as `malformed_credential`.

Over HTTP, Node's default 16 KiB limit applies to the request headers as a
whole. Node can reject the request before the gateway reads `Authorization`.
[Node.js HTTP header limits](https://nodejs.org/api/http.html#httpmaxheadersize)

MPP and x402 derive the same replay identity for the same EIP-3009
authorization, so reuse across rails collides in one receipt store.

`payments.mpp.paymentFlow` takes the [x402 flow values](x402.md), but defaults to
`upfront`: the payment settles before the backend runs. The `charge` intent
forbids partial access before payment verification, which for the EVM method
includes the transfer, and counts a backend call as partial access. Choosing
`authorization` departs from that rule: the backend runs first, and a refused
or unconfirmed settlement withholds its response but leaves its work unpaid.
Under `authorization`, backend time also counts toward the challenge lifetime,
`challengeTtlSeconds` (default 300), because `mppx` signs `validBefore` equal
to the challenge's `expires`. Because MPP conformance evidence covers only
`upfront`, `agent-commerce doctor` emits a `Payments (MPP flow)` warning
whenever `payments.mpp.paymentFlow` or `payments.mpp.resourcePaymentFlows`
selects `authorization`.

Over HTTP, the unpaid 402 and MPP verification, replay, settlement, and
provider errors use `application/problem+json` and the core draft's problem
types; the unpaid one is `payment-required`. Envelope members such as `code`,
`message`, and `details` stay as extension members, and `status` is the numeric
HTTP status. `detail` is a sentence; the reason token stays in `message` and
`details.reason`. A successful `Payment-Receipt` includes `challengeId` and
`chainId`.

A credential whose challenge already paid for a request is `invalid-challenge`
with reason `challenge_already_used`. For the same payer, the gateway learns
this from the facilitator's reason or the token's `authorizationState` (or
reports the facilitator's reason under `verification-failed` when neither shows
it, including when that read fails). To prevent a second payer from settling the
same challenge, the pipeline claims the verified challenge ID before settlement.
The pipeline keeps the claim in the receipt store if it supports idempotency
claims, otherwise in memory. Completed claims expire 10 minutes after the
challenge expires.

A second payer normally gets 402 `invalid-challenge` (`challenge_already_used`)
with a fresh challenge. If the store finds an unfinished attempt for that
payer's replay key, the gateway returns 409 without a challenge because the
earlier payment may still settle.

Terminate TLS in front of deployed MPP endpoints. The core draft forbids
issuing challenges over plain HTTP.

Base mainnet deployments must satisfy the
[mainnet guardrails](../configuration.md#mainnet-guardrails).

## Accept-Payment

On HTTP, `Accept-Payment` can move MPP to the front of a 402 with several
offers. With MPP first, the gateway returns a Problem Details body. The `mppx`
fetch client can send the header automatically. See `draft-httpauth-payment-01`
§7.4.

- MPP uses `evm/charge`. The ranges `evm/*`, `*/charge`, and `*/*` also match.
  The most specific match wins. Among equally specific matches, the highest
  `q` wins.
- A winning range with `q > 0` puts MPP first and keeps every offer. The gateway
  uses the resource's order if the winning range has `q=0`, no range matches,
  or any range is malformed.

## Idempotency-Key

Experimental and disabled by default. On a resource with
[`idempotency.redelivery`](../configuration.md#resources), the HTTP invoke
route reads the buyer's `Idempotency-Key` header. Quoted values follow RFC 9651
String syntax: `"abc"` and `abc` are the same key, and `\"` and `\\` are
unescaped. Bare keys, as sent by ACP clients, are also accepted. The decoded
key must contain 1 to 255 printable ASCII characters, as in ACP; invalid keys
return HTTP 400 `bad-request` with reason `payment_identifier_invalid`. When
paying with x402, send the retry key in the payment proof.

After delivery, reuse the key and input to retrieve the stored response without
another charge. An exact resend of `Authorization` skips verification, so an
expired challenge still works while the response is retained. A new credential
must answer a fresh challenge and verify as the same payer; it is not settled
again. Invalid credentials get the usual 402 without revealing whether the key
exists. See
[retry after a lost response](../payment-flow.md#retry-after-a-lost-response).

Make the key random and keep it secret: with the original credential, it
unlocks the stored response. The gateway's logger redacts the header; keep it
out of proxy, APM and access logs too. The MCP and A2A adapters do not extract
this header, and `redelivery.required` does not apply to MPP.

Conflict, in-flight and unresolved refusals use Problem Details with
`type: about:blank` and the HTTP status phrase as `title`. An `invalid-challenge`
response could prompt another payment. Reusing a key with other input or
another payer returns 422 `Unprocessable Content`, following section 2.7 of
`draft-ietf-httpapi-idempotency-key-header-08`. A client may interpret 409 as
"retry unchanged" and keep retrying a request that cannot succeed. x402 uses
409 for this case. `details.reason` identifies the state:

- `payment_identifier_conflict` (422): the key belongs to different input or another payer.
- `payment_identifier_in_flight` (409 `Conflict`, with `Retry-After`): a request with the key is still running.
- `payment_identifier_unresolved` (409 `Conflict`): the earlier request may have been charged but has no
  usable stored response.

A blocked [second payment](../payment-flow.md#one-payment-per-purchase) also
returns 409 `Conflict` with `type: about:blank`. The reason is
`purchase_already_paid` or `purchase_payment_pending`.

[http.md](http.md) lists the redelivery headers.

## Merchant obligations

<!-- support-record:begin obligations -->

- **draft-payment-intent-charge-00, `recipient`**: Set `recipient` to an EVM address the merchant controls. Settlement pays that address directly. The merchant keeps custody of the recipient account.
- **draft-httpauth-payment-01 §11.2; draft-payment-intent-charge-00 §8.5; draft-evm-charge-00 §10.1**: Serve MPP endpoints over HTTPS with TLS 1.2 or later (TLS 1.3 recommended), and never issue Payment challenges or accept Payment credentials over unencrypted HTTP. The gateway listens on HTTP, so terminate TLS in front of deployed endpoints.
- **draft-evm-charge-00 §5.2, §6.3, §6.5**: Use an EIP-3009 token contract for `asset` and ensure the settlement facilitator maintains native gas balance to submit `transferWithAuthorization` transactions. Canonical USDC on Base and Base Sepolia implements EIP-3009; local development chains require an EIP-3009 token.

<!-- support-record:end -->

## Pins

<!-- support-record:begin pins -->

| Pin                      | Value                                                                                                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pinned revision          | drafts at `tempoxyz/mpp-specs@806fdb8`                                                                                                                               |
| Upstream source          | [`tempoxyz/mpp-specs@806fdb8b`](https://github.com/tempoxyz/mpp-specs/tree/806fdb8b8c92cda5c84b8660558921b6bbeef7e0)                                                 |
| Declared stable upstream | no                                                                                                                                                                   |
| Upstream wording         | "Internet-Drafts are draft documents valid for a maximum of six months and may be updated, replaced, or obsoleted by other documents at any time." (read 2026-11-17) |
| `mppx`                   | `0.23.5`, optional peer                                                                                                                                              |

<!-- support-record:end -->

## Deviations

Each entry names the section of the pinned revision the gateway departs from
and the tests that hold the behavior.

<!-- support-record:begin deviations -->

- **draft-evm-charge-00**: The gateway follows the pinned `mppx` release and hashes `JSON.stringify([id, realm])` with keccak256 to get the EIP-3009 nonce. A credential using the draft's `abi.encodePacked(id, realm)` hash input fails with `wrong_nonce`. Tests: `tests/unit/payments-mpp/provider.test.ts`.
- **draft-payment-transport-mcp-00**: The MPP draft maps payment errors to JSON-RPC codes `-32042`, `-32043`, `-32602`, and `-32603`. The gateway returns MCP tool results with `isError` and puts challenges in `_meta`. MCP `2026-07-28` reserves `-32020` through `-32099` for its own codes, explicitly bars `-32042`, and leaves `-32043` undefined. See [MCP error codes](https://modelcontextprotocol.io/specification/2026-07-28/basic#error-codes). Tests: `tests/integration/mcp-payment-bindings.test.ts`.
- **draft-httpauth-payment-01 §8.1**: When x402 comes first in a two-rail HTTP challenge, the 402 uses the gateway's JSON envelope. The MPP challenge is in `WWW-Authenticate`. A matching `Accept-Payment` preference for `evm/charge` with positive `q` moves MPP first and selects a Problem Details body. Tests: `tests/unit/gateway/rail-selection.test.ts`.
- **draft-httpauth-payment-01 §4.2; §4.4.2**: The draft requires a `WWW-Authenticate: Payment` challenge on a 402. On a resource with both rails, a 402 refusing an x402 proof uses only x402 payment headers. To get each available rail's challenge, send the request without a proof. Tests: `tests/unit/gateway/rail-selection.test.ts`.
- **draft-httpauth-payment-01 §11.4**: An unpaid request that gets a 402 also stores a `resource.requested` event beside the challenge. Tests: `tests/unit/core/execution/pipeline.test.ts`.
- **draft-httpauth-payment-01 §4.2; draft-evm-charge-00**: A credential whose attempt is reserved or settlement-uncertain gets 409 without a fresh challenge, because a second challenge could lead to a second payment. Tests: `tests/integration/mpp-carriers.test.ts`.
- **draft-payment-intent-charge-00**: With `paymentFlow: authorization`, the backend runs before the transfer, which the charge intent counts as partial access before payment. The default, `upfront`, settles first. Tests: `tests/e2e/payment/mpp-settlement.e2e.test.ts`.

<!-- support-record:end -->

## Conformance

MPP remains **experimental** regardless of conformance evidence: its upstream
specifications are Internet-Drafts, `mppx` is pre-1.0, and one MUST-level gap
remains open (on-chain receipt and `Transfer` log verification).

The conformance claim covers the `charge`/`evm`/EIP-3009 `authorization`
profile under `paymentFlow: upfront`. Configuring `authorization` on
`payments.mpp.paymentFlow` or any entry in `payments.mpp.resourcePaymentFlows`
falls outside this claim and triggers a `Payments (MPP flow)` warning in
`agent-commerce doctor`.

### Mandatory requirements matrix

Every applicable server `MUST`, `MUST NOT`, and `REQUIRED` requirement from the
pinned drafts (`tempoxyz/mpp-specs@806fdb8`):

| Draft & section | Requirement | Status | Evidence / notes |
| --- | --- | --- | --- |
| `draft-httpauth-payment-01` §4.1, §4.2 | Return 402 with `WWW-Authenticate: Payment` when unpaid or credential fails; map failure classes to Problem Details types; return 403 without a Payment challenge on policy denial; never return 402 without a Payment challenge | Met (with deviations) | `tests/conformance/mpp/http-auth.test.ts`, `tests/unit/payments-mpp/problems.test.ts`; see [Deviations](#deviations) for dual-rail x402 refusals and 409 on reserved/uncertain attempts |
| `draft-httpauth-payment-01` §5.1 | Emit required challenge params (`id` non-empty, `realm`, lowercase ASCII `method`, `intent`, JCS unpadded base64url `request`), flat string-map JCS `opaque`, RFC 3339 `expires`, RFC 9530 `digest` | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/unit/payments-mpp/provider.test.ts` |
| `draft-httpauth-payment-01` §5.1 | Bind challenge `id` to `realm`, `method`, `intent`, `request`, `expires`, `digest`, `opaque`, `header` and reject any tampered echoed parameter | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/unit/payments-mpp/provider.test.ts` |
| `draft-httpauth-payment-01` §5.1 | Recompute RFC 9530 body digest on paid request and reject mismatches | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/unit/payments-mpp/provider.test.ts` |
| `draft-httpauth-payment-01` §5.2 | Accept a Payment credential only from the field selected by the challenge (`Authorization` when `header` is omitted) | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/integration/mpp-carriers.test.ts` |
| `draft-httpauth-payment-01` §5.3 | Emit unpadded base64url `Payment-Receipt` with `status: "success"` on 200; never emit `Payment-Receipt` on error responses | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/integration/rail-wire-goldens.test.ts` |
| `draft-httpauth-payment-01` §7.4 | Treat absent `Accept-Payment` as accepting any method/intent | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/unit/gateway/rail-selection.test.ts` |
| `draft-httpauth-payment-01` §9.2, §9.4 | Ignore unknown credential fields; accept credentials of at least 4 KiB (up to 64 KiB in `mppx`) | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/unit/payments-mpp/provider.test.ts` |
| `draft-httpauth-payment-01` §11.2 | Serve challenges and accept credentials only over TLS 1.2+ | Merchant obligation | See [Merchant obligations](#merchant-obligations) |
| `draft-httpauth-payment-01` §11.2.1, §11.2.2 | Never log or disclose Payment credentials or HMAC challenge secret | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/unit/gateway/logger.test.ts`, `tests/unit/cli/doctor.test.ts` |
| `draft-httpauth-payment-01` §11.3, §11.5 | Enforce single-use proofs and ensure concurrent identical credentials settle and deliver at most once | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/integration/mpp-carriers.test.ts`, `tests/e2e/payment/mpp-settlement.e2e.test.ts` |
| `draft-httpauth-payment-01` §11.4 | Perform no backend side effects on unpaid or refused requests | Met (with deviation) | `tests/conformance/mpp/http-auth.test.ts`; see [Deviations](#deviations) for recording a `resource.requested` event on unpaid 402s |
| `draft-httpauth-payment-01` §11.7 | Require no user account for payment | Met | `tests/conformance/mpp/http-auth.test.ts` |
| `draft-httpauth-payment-01` §11.10 | Send `Cache-Control: no-store` on 402 responses and `Cache-Control: private` on responses carrying `Payment-Receipt` | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/integration/rail-wire-goldens.test.ts` |
| `draft-payment-intent-charge-00` §4.4 | No partial access before payment verification/settlement completes | Met (`upfront`) / Deviation (`authorization`) | `tests/conformance/mpp/charge-evm.test.ts`, `tests/e2e/payment/mpp-settlement.e2e.test.ts`; see [Deviations](#deviations) |
| `draft-payment-intent-charge-00` §5 | JCS-encoded `request` with `amount` and `currency`; do not duplicate `expires` inside `request` | Met | `tests/conformance/mpp/charge-evm.test.ts` |
| `draft-payment-intent-charge-00` §6.2, §7.1, §8.3 | Verify challenge binding, expiry, proof, amount, recipient; enforce single-use challenge `id` across same and distinct payers | Met | `tests/conformance/mpp/charge-evm.test.ts`, `tests/integration/mpp-carriers.test.ts`, `tests/e2e/payment/mpp-settlement.e2e.test.ts` |
| `draft-evm-charge-00` §5.1, §5.2 | Emit base-unit `amount`, EIP-55 `currency`/`recipient` compared by 20-byte decoded value, numeric `chainId`, canonical `permit2Address`, `credentialTypes: ["authorization"]` | Met | `tests/conformance/mpp/charge-evm.test.ts`, `tests/unit/payments-mpp/provider.test.ts` |
| `draft-evm-charge-00` §5.2, §6.3, §6.5 | Advertise `"authorization"` only for EIP-3009 tokens; maintain facilitator gas balance | Merchant obligation | See [Merchant obligations](#merchant-obligations) |
| `draft-evm-charge-00` §5.2, §6.3, §7 | Reject unsupported credential types (`permit2`, `transaction`, `hash`) and split requests | Met | `tests/conformance/mpp/charge-evm.test.ts`, `tests/unit/payments-mpp/provider.test.ts` |
| `draft-evm-charge-00` §6.3 | Derive EIP-3009 `nonce` from `challenge.id` and `challenge.realm` | Deviation | Follows pinned `mppx` (`JSON.stringify([id, realm])`) instead of `abi.encodePacked(id, realm)`; see [Deviations](#deviations) |
| `draft-evm-charge-00` §7.2 (steps 1–8) | Verify EIP-712 signature, `from`/`to`/`value`/`nonce`, `validAfter`/`validBefore`, and balance before submitting `transferWithAuthorization` | Met | `tests/conformance/mpp/charge-evm.test.ts`, `tests/unit/payments-mpp/provider.test.ts`, `tests/e2e/payment/mpp-settlement.e2e.test.ts` |
| `draft-evm-charge-00` §7.2 (steps 9–10), §7.5 | Emit `Payment-Receipt` only after verifying an on-chain transaction receipt and matching `Transfer` log | Open gap | Recorded as open gap in `src/support/mpp.json`: the gateway trusts the facilitator's settle result |
| `draft-evm-charge-00` §7.6 | Include `method`, `challengeId`, `reference`, `status: "success"`, RFC 3339 `timestamp`, `chainId` in `Payment-Receipt` | Met | `tests/conformance/mpp/http-auth.test.ts`, `tests/conformance/mpp/mppx-validator.test.ts` |
| `draft-evm-charge-00` §8 | Maintain consumed replay tokens (`from` + EIP-3009 `nonce`) and block cross-rail replay | Met | `tests/conformance/mpp/charge-evm.test.ts`, `tests/unit/payments-mpp/provider.test.ts` |
| `draft-evm-charge-00` §9 | Reject invalid credentials with HTTP 402, fresh challenge, and RFC 9457 Problem Details | Met (with deviation) | `tests/conformance/mpp/http-auth.test.ts`; see [Deviations](#deviations) for 409 on reserved/uncertain attempts |

### `mppx` validator

`tests/conformance/mpp/mppx-validator.test.ts` runs `mppx@0.23.5`'s validator
(`mppx/validation`) against the listening HTTP gateway on every `npm test` run
(both MPP-only and dual-rail `x402` + `mpp` endpoints):

| Phase | Outcome | Details |
| --- | --- | --- |
| Discovery | 1 fail, 1 suggested (excluded) | `Document found` (`/openapi.json` with `x-payment-info`) fails and `llms.txt found and nonempty` is suggested because the gateway excludes `discovery extension`. |
| Challenge | 11/11 pass | `Returns 402 without credentials`, `WWW-Authenticate header present`, `Challenge parseable`, `Challenge has id`, `Challenge has realm`, `Challenge expires in the future`, `Realm matches server hostname`, `Valid recipient address`, `Valid currency address`, `Amount is valid integer string`, `Has chainId` (plus `x402 payment challenge` on dual-rail endpoints). |
| Error handling | 2/2 pass | `Malformed credential returns 402`, `Error response includes fresh challenge`. |
| Payment | 2/2 pass | `Payment: successful` and `Payment-Receipt valid` using `mppx/client` (`charge` EVM client) and `Receipt.fromResponse`. |

## MPP exclusions

The MPP descriptor in `GET /.well-known/agent-commerce` lists these names in
`unsupported`:

<!-- support-record:begin exclusions -->

- `methods other than evm`
- `credential=permit2`: The profile accepts only the EIP-3009 authorization credential.
- `credential=transaction`
- `credential=hash`
- `splits`: The draft allows splits only with `permit2` credentials.
- `intent=subscription`
- `evm sessions`: A separate EVM draft, not an option of charge.
- `discovery extension`

<!-- support-record:end -->
