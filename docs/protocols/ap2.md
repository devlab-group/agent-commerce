# AP2 mandate verification

**Experimental.** The gateway can require an AP2 v0.2.0 Direct Checkout
Mandate before a paid resource settles. AP2 is disabled unless configured with
`enabled: true`.

The gateway verifies closed mandates from configured trusted issuers.
Enable `authorization.ap2.receipts` to sign
[Checkout Receipts](#checkout-receipts) for eligible outcomes.

| Property      | Supported value                                           |
| ------------- | --------------------------------------------------------- |
| Specification | AP2 v0.2.0, tag 2026-04-28, commit `b4587ac`              |
| Mode          | Direct (Human-Present)                                    |
| Delegation    | Trusted Agent Provider: the mandate in `delegate_payload` |
| Mandate type  | closed Checkout Mandate, `vct: mandate.checkout.1`        |
| Signature     | ES256 with P-256                                          |
| Trust         | static public keys in `config.yaml`                       |

## What verification establishes

A successful verify-and-reserve call shows that, immediately before its
reservation:

1. a configured mandate issuer signed it with the named configured key;
2. each time claim it carries is valid, and any `aud` names the configured
   audience;
3. it binds a checkout JWT signed by a configured checkout issuer;
4. that checkout JWT matches the resolved resource, validated input, price,
   payment method and settlement coordinates;
5. the mandate identity had no `reserved`, `consumed` or `uncertain` replay
   record, and no other non-released mandate held the checkout JWT `jti`.

The call then reserves the mandate identity and checkout `jti` atomically.

Authorization does not move money or unlock a paid resource by itself. The
request still needs a valid payment proof.

## Pipeline position

```text
CanonicalRequest
  -> resolve resource, validate input, resolve price
  -> no payment proof? return the payment and AP2 requirements
  -> verify payment proof
  -> verify and reserve mandate        AUTHORIZATION_*
  -> reserve payment replay key        PAYMENT_REPLAYED
       reservation failure -> release mandate
  -> settle payment, then call merchant backend     (upfront)
     or call merchant backend, then settle payment  (authorization)
       backend failure before settlement -> release mandate
  -> finalize mandate from the payment or backend outcome
  -> store receipt with mandate digest
```

Payment verification runs before mandate reservation and must not move funds.
The mandate is reserved before settlement to block concurrent reuse. If
recording the payment attempt fails, the pipeline releases the mandate before
settlement. A backend failure under the `authorization` flow also releases the
mandate because settlement has not started. Otherwise the settlement outcome
determines its final state.

On a resource with [`idempotency.redelivery`](../configuration.md#resources), a
retry with the purchase's client key and original authorization submission,
byte for byte, can retrieve the stored response. The mandate is not verified
or reserved again because the purchase consumed it. A missing or different
mandate prevents redelivery, as does a purchase made before the resource
required one. See
[retry after a lost response](../payment-flow.md#retry-after-a-lost-response).

## Agent Commerce checkout profile

AP2 leaves the checkout payload to the implementation. This gateway requires:

```text
agent-commerce/ap2/checkout/v1
```

The identifier is a namespace, not a URL, and is frozen as a signed wire value.

### Closed Checkout Mandate

The mandate is an SD-JWT presentation in AP2's Trusted Agent Provider shape.
The agent provider signs the token. The verifier reads the mandate from the
single object element of `delegate_payload` after resolving disclosures. The
header must name a configured `kid`.

Claims of the issuer-signed token:

| Claim              | Required                           | Rule                                                                  |
| ------------------ | ---------------------------------- | --------------------------------------------------------------------- |
| `delegate_payload` | yes                                | exactly one object element after disclosure resolution                |
| `iss`              | no                                 | configured mandate issuer; without it, `kid` alone selects the issuer |
| `aud`              | only with `requireMandateAudience` | issuer's configured audience                                          |
| `iat`              | no                                 | no further in the future than allowed clock skew                      |
| `nbf`              | no                                 | no further in the future than allowed clock skew                      |
| `exp`              | no                                 | checked with allowed clock skew; see `requireMandateExpiry` below     |
| `_sd_alg`          | when present                       | `sha-256`                                                             |

Claims of the mandate, the disclosed element:

| Claim           | Required | Rule                                                      |
| --------------- | -------- | --------------------------------------------------------- |
| `vct`           | yes      | exactly `mandate.checkout.1`                              |
| `checkout_hash` | yes      | `base64url(SHA-256(compact checkout JWT))`                |
| `checkout_jwt`  | yes      | compact merchant checkout JWT after disclosure resolution |
| `iat`           | no       | as on the token                                           |
| `nbf`           | no       | as on the token                                           |
| `exp`           | no       | as on the token; also satisfies `requireMandateExpiry`    |

A top-level `vct`, such as `com.example.agent_mandate`, names the credential
type; the verifier reads the mandate's `vct` instead. It refuses these as
`unsupported_mandate_type`:

- top-level mandate claims without `delegate_payload`;
- presentations with a KB-JWT, and `~~`-joined delegation chains;
- a delegation hop presented alone: a header `typ` of `kb+sd-jwt`,
  `kb-sd-jwt`, `kb+sd-jwt+kb` or `kb-sd-jwt+kb`, or a top-level `sd_hash` or
  `issuer_jwt_hash`;
- mandates carrying `cnf`. The gateway cannot verify a `cnf` holder-key
  binding because it does not accept KB-JWTs;
- a closed mandate carrying `constraints`, which only open mandates use and
  the verifier does not evaluate.

AP2 makes the token's `aud`, `iat` and `exp` optional. One reference SDK vector
omits all three. The verifier checks these claims when present. Operators can
require `aud`, or require `exp` on either the token or the mandate content.
The checkout JWT independently requires an audience and expiry, and replay
protection checks reuse of the signed mandate.

`tests/fixtures/ap2/v0.2.0` contains mandates minted with the AP2 reference
SDK. The verifier tests use them.

### Merchant checkout JWT

| Claim            | Required | Rule                                                           |
| ---------------- | -------- | -------------------------------------------------------------- |
| `iss`            | yes      | configured checkout issuer                                     |
| `aud`            | yes      | issuer's configured audience                                   |
| `iat`            | yes      | no further in the future than allowed clock skew               |
| `exp`            | yes      | required and checked                                           |
| `jti`            | yes      | opaque id stored for replay defense and receipt reconciliation |
| `agent_commerce` | yes      | profile object below                                           |

### Profile fields

The first six fields are required, non-empty strings. An absent field is a
mismatch.

| Field            | Compared with                      |
| ---------------- | ---------------------------------- |
| `profile`        | `agent-commerce/ap2/checkout/v1`   |
| `resource_id`    | resolved resource id               |
| `input_hash`     | validated canonical input digest   |
| `amount`         | resolved decimal price string      |
| `currency`       | resolved currency                  |
| `payment_method` | selected payment provider          |
| `destination`    | payment requirement destination    |
| `network`        | payment requirement CAIP-2 network |
| `asset`          | payment requirement asset          |

For `destination`, `network` and `asset`, a value present on either side
must be present and equal on both. x402 and MPP requirements name all three.
EVM address comparisons ignore letter case because EIP-55 encodes the checksum
through casing. Every other field, including `network`, must match exactly.
Amounts are compared as strings, so `0.10` and `0.1` differ.

The mandate is checked against the resolved request; it does not supply values
used to construct the purchase.

### Input hash

```text
input_hash = base64url(SHA-256(RFC 8785 JCS(validated input)))
```

The hash uses RFC 8785 JSON Canonicalization Scheme, including its number
formatting and UTF-16 key ordering. It covers validated canonical input after
`_payment` and `_authorization` are stripped. It excludes request ids and
transport metadata. Backend input bindings may subsequently map that canonical
input into path, query and body values.

## Creating the checkout JWT

The merchant signs checkout JWTs outside the gateway and gives them to the
buyer. The gateway verifies them with public keys under `checkoutIssuers`; it
has no checkout-JWT issuance route.

```ts
import { createCheckoutJwt } from '@devlab.group/agent-commerce/ap2';

const jwt = await createCheckoutJwt({
  privateKey,
  kid: 'checkout-2026-01',
  issuer: 'https://merchant.example',
  audience: 'agent-commerce',
  resourceId: 'market_report',
  input: { city: 'Berlin' },
  amount: '0.01',
  currency: 'USDC',
  paymentMethod: 'x402',
  destination,
  network,
  asset,
});
```

`createCheckoutJwt` computes the RFC 8785 input digest and rejects missing
required strings, numeric amounts, public or non-P-256 JWKs, and non-PKCS#8 PEM
strings. It cannot compare its inputs with the gateway's eventual payment
requirement. Take price data from the merchant catalog and settlement
coordinates from the payment challenge.

If the challenge's `offers` lists several rails, choose one before creating the
JWT. Set `paymentMethod` to `x402` or `mpp` and use the settlement coordinates
from the matching entry. The mandate authorizes payment on the named rail only.

For a challenge with several x402 offers, choose one before creating the JWT.
Pass its `payTo`, `network` and `asset` as `destination`, `network` and
`asset`. The mandate must match the proof's selected offer: Base USDC approval
does not authorize Solana or NEAR USDC. Copy Solana and NEAR addresses exactly;
only EVM addresses compare case-insensitively. Keep `amount` and `currency`
as the resource's price, even when payment records use the settled token.

The buyer's agent or credential provider creates the mandate around this JWT.
This package does not mint mandates.

## Trust

Verification uses operator-configured public keys only:

- `trust.mandateIssuers` and `trust.checkoutIssuers` are separate;
- each issuer has a required, non-defaulted audience;
- `iss` and `kid` must select an exact configured key. A mandate without
  `iss` is matched by `kid` alone and refused when two mandate issuers share
  that `kid`;
- keys are restricted to public P-256 JWK members;
- the verifier does not fetch JWKS, issuer metadata, `jku` or `x5u`.

### Key rotation

Deploy the new public key beside the old one, switch the signer
to the new `kid`, then remove the old key after old documents expire. Removing
a key from config and restarting is the available revocation mechanism.

## Time checks

`clockSkewSeconds` defaults to 60 and cannot exceed 300. It applies to
`exp`, `nbf` and `iat` on the signed mandate token, and to time claims on the
checkout JWT. It also applies to `exp`, `nbf` and `iat` in the mandate content.
An `iat` or `nbf` beyond the permitted future skew is refused as `expired`, and
a non-numeric `exp` or `nbf`, on the token or in the content, as
`invalid_claims`. The mandate's time claims are optional; the checkout JWT
requires `iat` and `exp`.

## Replay states

The configured gateway keeps AP2 replay state in the receipt database. To
import a 2.5 file, keep `authorization.ap2.replay.path` set when running
2.6.0 `start`; see
[Deprecated store files](../storage.md#deprecated-store-files).

A mandate's replay reference hashes its issuer-signed SD-JWT token, so
selective-disclosure variants share a reference. Another valid signature can
produce a different hash for the same claims. The checkout JWT `jti` is also
reserved, preventing either variant from settling twice.

| State       | Meaning                            | Reusable?                                                     |
| ----------- | ---------------------------------- | ------------------------------------------------------------- |
| `reserved`  | settlement outcome not known yet   | no                                                            |
| `consumed`  | settlement succeeded               | no                                                            |
| `released`  | failure proved that no funds moved | only if no other non-released row has the same checkout `jti` |
| `uncertain` | settlement may have been broadcast | no                                                            |

No replay rows are swept. Deleting a `reserved`, `consumed` or `uncertain` row
could make a mandate spendable again, so a bounded deployment should archive
only released rows. A crash between settlement and the final replay-state
update leaves the row reserved, favoring a refused retry over a possible second
payment.

After payment resolution, `agent-commerce reconcile` and manual resolution
(`agent-commerce resolve` or `POST /api/payment-attempts/:id/resolve`) can move
pending `reserved` or `uncertain` holds to `consumed` for a settled payment or
`released` for a rejected one. These updates leave `consumed` and `released`
rows unchanged; a released mandate can still be reserved again. Both paths
pass the reserving request ID, so a late release cannot change a later
request's reservation.

A request that stops before reserving a payment attempt can leave a
`reserved` hold with no current or archived attempt. The pipeline reserves
an attempt before calling settlement. With AP2 enabled, `reconcile` attempts
to release these orphan holds once their last update is older than
`--min-age`. The report's `orphanHolds` lists the scanned holds and release
results; dry runs only list them, at most one page. The age threshold reduces
races with active requests; it does not prove a request has finished.

## Receipt data

A receipt stores a digest and reconciliation identifiers:

```json
{
  "authorization": {
    "method": "ap2",
    "reference": "sha256:BASE64URL",
    "metadata": {
      "mandateIssuer": "https://surface.example",
      "checkoutIssuer": "https://merchant.example",
      "checkoutId": "checkout_01K..."
    }
  }
}
```

While Checkout Receipts are enabled, the pipeline stores the signed receipt
at `authorization.metadata.signedReceipt`, with `null` if no receipt was
signed. Redelivery reuses the stored receipt and falls back to the 2.11.0
`metadata.receipt` key when `signedReceipt` is absent.

The built-in gateway stores the summary above and the optional signed
receipt. It leaves the presentation, disclosures, checkout JWT and
`Agent-Authorization` header out of storage. The gateway logger redacts
the header.

The digest identifies an accepted mandate but cannot reconstruct the buyer's
evidence. A merchant that needs dispute-grade evidence must retain it outside
this receipt store.

## Errors

| Code                                 | HTTP | Meaning                                                                                                |
| ------------------------------------ | ---- | ------------------------------------------------------------------------------------------------------ |
| `AUTHORIZATION_REQUIRED`             | 403  | after payment verification, required authorization was absent or did not satisfy every required method |
| `AUTHORIZATION_INVALID`              | 403  | malformed, untrusted, expired or mismatched proof                                                      |
| `AUTHORIZATION_REPLAYED`             | 409  | mandate or checkout JWT has a `reserved`, `consumed` or `uncertain` row                                |
| `AUTHORIZATION_PROVIDER_UNAVAILABLE` | 503  | verifier or replay store did not produce a verdict; retryable                                          |

With no payment proof, the pipeline returns a payment-required response before
checking authorization. After payment verification, missing and invalid
authorization use 403 because another payment cannot repair them. Replay uses
409, and provider unavailability uses 503. Rejection reasons are deliberately
coarse, such as `untrusted_issuer`, `invalid_signature`, `expired` and
`purchase_mismatch`; reporting field-level purchase mismatches would let a
caller read a mandate by elimination.

## Transports

HTTP, MCP and A2A carry this envelope:

```json
{ "method": "ap2", "payload": "<SD-JWT presentation>" }
```

| Surface | Carrier                                         |
| ------- | ----------------------------------------------- |
| HTTP    | base64url-encoded JSON in `Agent-Authorization` |
| MCP     | reserved `_authorization` tool argument         |
| A2A     | reserved `_authorization` input field           |

AP2 v0.2.0 defines no transport carrier, so all three are this gateway's own.
A mandate sent under another key, such as UCP's `ap2.checkout_mandate`, is not
read.

The HTTP header is limited to 8192 encoded bytes before decoding. Transport
adapters preserve `payload` byte for byte. Reserved fields are removed before
resource validation, hashing and backend execution.

With the A2A x402 extension, a payment message can carry the mandate when the
first message did not; see [x402 extension](a2a.md#x402-extension).

## Checkout Receipts

Checkout Receipts are experimental and off by default. Set
`authorization.ap2.receipts.enabled` to `true` to sign and return receipts
for eligible outcomes on resources that require AP2.

| Outcome                                                              | Receipt                                                              |
| -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| payment settled and the response was delivered                       | `Success` with `order_id`                                            |
| payment settled and delivery failed                                  | `Success` with `order_id` and `agent_commerce: { delivered: false }` |
| a refusal due to a problem with the mandate itself                   | `Error` with `error` and `error_description`                         |
| a repeat presentation with a stored receipt                          | the stored receipt, returned before mandate verification             |

The gateway skips receipt issuance for a missing or refused payment proof
(402), a missing mandate (`AUTHORIZATION_REQUIRED`), an unavailable
verifier or store (503), or a reserved or uncertain hold (409). It also
skips issuance when settlement is refused, never submitted or uncertain,
or the backend fails before settlement. If no receipt is already stored,
a refused presentation of a reserved, consumed or uncertain mandate
produces no `Error` receipt. This avoids inviting an overlapping purchase
while the mandate is held or already spent.

Some refusals leave the same mandate eligible for another request. A
purchase mismatch, a missing or extra disclosure, or a token that may
become valid later can produce a refusal without a receipt. The gateway
ignores mandates sent to resources that require none.

### Claims

The gateway signs receipts as compact JWS with ES256. This example shows
the header and claims for `Success`.

```text
{ "alg": "ES256", "typ": "JWT", "kid": "<RFC 7638 thumbprint>" }
{
  "status": "Success",
  "iss": "https://merchant.example",
  "iat": 1796216400,
  "reference": "<base64url SHA-256 of the mandate JWT>",
  "order_id": "<transactionId>"
}
```

`reference` is the base64url-encoded SHA-256 digest of the closed
mandate's issuer-signed JWT. It uses the same JWT that the AP2 SDK extracts
with `MandateClient.get_closed_mandate_jwt`, so the reference stays stable
across disclosure sets. On `Success`, `order_id` holds the gateway's
`transactionId`. An `Error` receipt carries an `error` code and the refusal's
fixed client message in `error_description`.

| `error`                 | Refusals                                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_credential`    | a malformed mandate or checkout JWT, an untrusted issuer or key, a failed signature, invalid claims, expiry or an audience mismatch                     |
| `invalid_mandate`       | a `checkout_hash` mismatch or an unsupported mandate type such as `mandate.payment.1`                                                                   |
| `unresolved_constraint` | an open mandate, `constraints`, a `cnf` binding or a chain whose final JWT is a delegation hop                                                          |

Only failures in the signed mandate or checkout JWT qualify a refusal
receipt for storage. A refusal that depends on configured trust lists,
keys or audience can carry a signed receipt while leaving the mandate
eligible for verification after a config change. SQLite keeps the first
receipt for each reference. If a later write finds that receipt, the
provider returns the stored receipt or refusal outcome.

### Carriers

| Surface | Carrier                                                                                       |
| ------- | --------------------------------------------------------------------------------------------- |
| HTTP    | `Agent-Authorization-Receipt` response header, exposed to allowed origins through CORS        |
| MCP     | `_meta["agent-commerce/authorization-receipt"]`                                               |
| A2A     | `agent-commerce/authorization-receipt` in the artifact metadata of a completed or failed task |

Delivered and redelivered results can carry a receipt, as can mandate
refusals (HTTP 403 or 409) and backend failures after `upfront` settlement
(HTTP 502). Payment-required results and HTTP 402 errors omit it. A2A
`GetTask` returns the receipt when it returns a stored task with one.

### Verifying a receipt

Read `authorization.ap2.receipts` from `GET /.well-known/agent-commerce`.
The gateway publishes the `issuer`, one public JWK in `keys` and the
feature `status`. Use the published issuer and the key that matches the
receipt header's `kid`. Config loading requires a receipt key separate
from both AP2 trust lists.

The AP2 SDK's `ReceiptClient.verify_receipt` verifies the gateway's receipt
fixtures when given a public JWK and an explicit reference callback. It
returns a verdict. Read `agent_commerce.delivered` from the verified JWT
payload.
[AP2 #360](https://github.com/google-agentic-commerce/AP2/issues/360), [AP2 #367](https://github.com/google-agentic-commerce/AP2/issues/367)

Discovery publishes the active key. After rotating it, keep the previous
public key with the receipts it signed.

### Late receipts

An uncertain settlement returns HTTP 502 without a receipt. If
`reconcile` or `resolve` consumes the hold for a settled payment, it
attempts to store a `Success` receipt. It marks the receipt undelivered
unless the journal shows `delivered` with a saved receipt ID. Any receipt
already stored for that mandate is kept.

A failed receipt write or a stop between hold consumption and receipt
issuance leaves the journal hold pending. `reconcile` retries issuance
once the transaction leaves `delivery-started`, after completion or the
backend deadline. A repeated write failure keeps the hold pending and
reports `provider_error`.

Over HTTP, a spent proof can return 402 with a fresh challenge. To retrieve
the stored receipt, present the same mandate with a fresh proof. The gateway
verifies the proof, then returns 409 `AUTHORIZATION_REPLAYED` with the
receipt before settlement. With `idempotency.redelivery`, use a new
`payment-identifier` if the prior key is still unresolved.

## Configuration and lifecycle

See [configuration.md](../configuration.md#authorizationap2) for the YAML schema
and validation rules. A free resource cannot require AP2 because authorization
gates settlement.

Install the optional AP2 peers with:

```bash
npm install @devlab.group/agent-commerce jose @sd-jwt/core canonicalize
```

`agent-commerce doctor` reports the AP2 pin, trusted issuer ids and key
counts, where holds are stored, gated resources and unsupported list.
When AP2 is enabled, `doctor` also checks whether the gateway advertises the
receipt issuer and key ID from local config. `GET /.well-known/agent-commerce`
lists the AP2 descriptor under `authorizationProviders` and publishes the
issuer and public verification key under `authorization.ap2.receipts` when
receipt signing is enabled.

Whoever creates an AP2 provider must call `close()`. The application
composition root does so after `gateway.close()`; `createGateway()` itself
does not close authorization providers.

## Pins

<!-- support-record:begin pins -->

| Pin                         | Value                                                                                                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pinned revision             | v0.2.0, tag 2026-04-28, commit `b4587ac`; Direct mode                                                                                                            |
| Upstream source             | [`google-agentic-commerce/AP2@b4587ac1`](https://github.com/google-agentic-commerce/AP2/tree/b4587ac1d055888a73b4b21750973cffba961793)                           |
| Declared stable upstream    | no                                                                                                                                                               |
| Upstream wording            | "Standardization of the specification will continue within the Agentic Authentication Technical and Payments Technical Working Groups in FIDO" (read 2026-11-17) |
| `jose`                      | `6.2.12`, optional peer                                                                                                                                          |
| `@sd-jwt/core`              | `0.20.1`, optional peer                                                                                                                                          |
| `canonicalize`              | `5.0.0`, optional peer                                                                                                                                           |
| `tests/fixtures/ap2/v0.2.0` | vendored from `b4587ac1`                                                                                                                                         |

<!-- support-record:end -->

## Deviations

Each entry identifies a difference from AP2 v0.2.0 and the tests that cover
it.

<!-- support-record:begin deviations -->

- **AP2 v0.2.0 `specification.md` §Checkout Mandate, §Verification**: AP2 requires a Checkout Receipt on every accepted or rejected mandate, including each failed verification step. Some refusals leave the mandate available for another request. The gateway releases the hold after a refused or unsubmitted settlement, a backend failure before settlement, or a resolution of `rejected`. A purchase mismatch or a token that may become valid later also leaves the mandate unspent. A final receipt in these cases could prevent a retry or conflict with a later `Success`. If no receipt is already stored, the gateway also omits refusal receipts for reserved, consumed or uncertain holds. An `Error` could imply reuse is safe or conflict with the purchase's eventual `Success`. Tests: `tests/integration/ap2-x402-conformance.test.ts`, `tests/unit/authorization-ap2/receipts.test.ts`.
- **AP2 v0.2.0 `specification.md` §Dispute; `agent_authorization.md` Mandate Receipt `reference`**: The gateway uses the base64url-encoded SHA-256 digest of the closed mandate's issuer-signed JWT. It takes the last `~~` segment up to its first `~`, matching the SDK's `MandateClient.get_closed_mandate_jwt`. The specification uses the `sd_hash` calculation, which includes the presented disclosures and can change with each selection. Reported upstream: [AP2 #405](https://github.com/google-agentic-commerce/AP2/issues/405) and [PR #406](https://github.com/google-agentic-commerce/AP2/pull/406), which proposes using the SDK calculation in §Dispute. Tests: `tests/unit/authorization-ap2/receipts.test.ts`, `tests/unit/authorization-ap2/sdk-vectors.test.ts`.
- **AP2 v0.2.0 `agent_authorization.md` Mandate Receipt `result`**: The gateway uses `status` with `Success` or `Error`, matching the v0.2.0 `checkout_receipt.json` schema and the SDK's `CheckoutReceipt` model. The specification text uses `result` with `success` or `error`. Reported upstream: [AP2 #374](https://github.com/google-agentic-commerce/AP2/issues/374). Tests: `tests/unit/authorization-ap2/receipts.test.ts`, `tests/unit/authorization-ap2/sdk-vectors.test.ts`.
- **AP2 v0.2.0 `agent_authorization.md` Errors**: The gateway uses `invalid_mandate` for unsupported mandate types such as `mandate.payment.1`. AP2 has no error specific to an unsupported type. `mandates_not_supported` means the action does not accept mandates at all. An open mandate, a constraint or an agent key binding gets `unresolved_constraint`. Tests: `tests/unit/authorization-ap2/receipts.test.ts`.
- **AP2 v0.2.0 `agent_authorization.md` Errors; `flows.md` and `specification.md` on overlapping mandates**: When payment settles and delivery fails, the gateway returns `Success` with `agent_commerce: { delivered: false }`. AP2 has no error code for this outcome. An `Error` could lead the agent to present an overlapping mandate after payment has already settled. Tests: `tests/unit/core/execution/pipeline-authorization.test.ts`, `tests/integration/ap2-x402-conformance.test.ts`, `tests/e2e/authorization/ap2-x402.e2e.test.ts`.

<!-- support-record:end -->

## Not implemented

The AP2 descriptor in `GET /.well-known/agent-commerce` lists these names in
`unsupported`, and `agent-commerce doctor` prints them when AP2 is enabled:

<!-- support-record:begin exclusions -->

- `autonomous mode`
- `open checkout mandates (mandate.checkout.open.1)`: Rejected because the provider does not evaluate spending constraints.
- `payment mandates (mandate.payment.1)`
- `spending constraint evaluation`
- `cnf-bound agent keys`
- `user credential delegation (OpenID4VP)`
- `delegation chains and key-binding JWTs`
- `JWKS and any key discovery by URL (jku, x5u)`: Operators supply all keys in config.
- `issuer metadata fetching`
- `remote revocation`
- `key rotation without a config change`
- `signature algorithms other than ES256`
- `digest algorithms other than sha-256`
- `mandate issuance`
- `AP2 transport adapter or /.well-known/ap2`: HTTP, MCP and A2A carry the mandate in the gateway's own carriers; AP2 v0.2.0 defines none.
- `AP2 as a payment rail`
- `AP2 over the ACP checkout adapter`

<!-- support-record:end -->

The descriptor includes these Checkout Receipt exclusions in `unsupported`
regardless of the receipt setting.

<!-- support-record:begin exclusions:checkout-receipts -->

- `Payment Receipts`: In AP2, the payment processor issues these receipts.
- `receipt verification`: Clients verify signed Checkout Receipts with the published public key.
- `earlier receipt keys after a rotation`: Discovery publishes the active key. Keep earlier public keys with the receipts they signed.
- `receipt key discovery outside /.well-known/agent-commerce`: The gateway publishes the key in its discovery document. AP2 v0.2.0 leaves key discovery to the integration.
- `receipts for a mandate on a resource that requires none`: The pipeline processes the purchase without applying AP2 to the supplied mandate.
- `checking checkout_hash against the merchant's latest checkout JWT`: The gateway verifies the checkout JWT in the presentation. Comparing it with the merchant's latest checkout is the merchant's responsibility.
- `the mandates_not_supported receipt error`: The gateway accepts mandates only on resources that require them.
- `presentations kept as dispute evidence`: Authorization records keep the mandate reference, issuer IDs and checkout ID. [AP2 PR #406](https://github.com/google-agentic-commerce/AP2/pull/406) proposes retaining the closed mandate's disclosures for disputes.

<!-- support-record:end -->

## Code map

| Path                                             | Responsibility                                     |
| ------------------------------------------------ | -------------------------------------------------- |
| `src/authorization/ap2/`                         | verifier, trust, purchase binding and replay store |
| `src/authorization/ap2/receipts.ts`              | Checkout Receipt signing and lookup                |
| `src/authorization/ap2/receipt-key.ts`           | signing key validation and receipt reference       |
| `src/core/domain/authorization.ts`               | generic authorization contract                     |
| `src/core/execution/pipeline/admission.ts`       | verification and reservation ordering              |
| `tests/integration/ap2-x402-conformance.test.ts` | refusal and receipt cases through the gateway      |
| `tests/e2e/authorization/`                       | on-chain gated settlement                          |
