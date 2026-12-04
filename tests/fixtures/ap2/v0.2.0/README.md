# AP2 v0.2.0 fixtures

`vectors.json` holds Checkout Mandates minted by the AP2 reference Python SDK
at tag `v0.2.0`, commit `b4587ac1d055888a73b4b21750973cffba961793`, with
`sd-jwt` 0.10.4, `jwcrypto` 1.5.6 and `pydantic` 2.12.5. `mint.py` produced
them and checks that the SDK's own verifier accepts both closed mandates.
`tests/unit/authorization-ap2/sdk-vectors.test.ts` verifies them here.

| Vector                    | Minted as                                                                                                       | Expected here                       |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `closedMandate`           | `MandateClient.create`: a Trusted Agent Provider mandate with no top-level `iss`, `aud`, `iat` or `exp`         | accepted                            |
| `closedMandateWithIssuer` | the same mandate content under top-level `iss`, `vct` and `iat`, as in the spec's example, plus `aud` and `exp` | accepted                            |
| `openMandate`             | an open Checkout Mandate, `mandate.checkout.open.1`                                                             | refused, `unsupported_mandate_type` |
| `delegatedChain`          | `MandateClient.present` on the open mandate: a `~~`-joined chain ending in a KB-SD-JWT                          | refused, `unsupported_mandate_type` |

The checkout JWT uses this gateway's checkout profile; AP2 leaves its payload
to the implementation. The tests use the minting time,
`2026-09-14T12:00:00Z`, as their clock.

`vectors.json` contains only public JWKs. The minting script generates
private keys for each run and discards them. To regenerate the vectors,
check out the AP2 tag, install the SDK's pinned dependencies, and run:

```bash
PYTHONPATH=code/sdk/python python mint.py > vectors.json
```

Each run creates new keys and signatures. Replace the entire file with the
new output.

## Checkout Receipts

`receipts.json` contains the gateway's signed Checkout Receipts and the
Python SDK's verification result for each one. `sign-receipts.ts` used
the gateway's receipt builder and the P-256 test key in the fixture,
which carries the label `LOCAL DEVELOPMENT ONLY - DO NOT FUND`.
`verify_receipts.py` ran `ReceiptClient.verify_receipt` at the SDK commit
above in a `python:3.12` container with the pinned dependencies and
`cryptography` 46.0.5.

| Receipt                | Claims                                                          | SDK verdict |
| ---------------------- | --------------------------------------------------------------- | ----------- |
| `success`              | `Success` with `order_id`                                       | verified    |
| `successUndelivered`   | `Success` with `order_id` and `agent_commerce.delivered: false` | verified    |
| `invalidCredential`    | `Error`, `invalid_credential` (reason `expired`)                | verified    |
| `invalidMandate`       | `Error`, `invalid_mandate` (`checkout_binding_failed`)          | verified    |
| `unresolvedConstraint` | `Error`, `unresolved_constraint` (`unsupported_mandate_type`)   | verified    |

The outcomes are synthetic so the fixture covers each receipt shape. Each
entry names a mandate in `vectors.json` and uses it to compute `reference`.
The verifier builds its lookup set by hashing the JWT returned by
`MandateClient.get_closed_mandate_jwt` for each vector, including the
delegation chain, with SHA-256 and encoding the digest as base64url.
`sdk.controls` records the SDK's refusals for an altered signature,
a different verification key and an unknown reference.

Pass a public JWK to `verify_receipt` because it forwards the key to
jwcrypto. Supply the reference callback explicitly because the SDK calls
it even though it defaults to `None`. [AP2 #360](https://github.com/google-agentic-commerce/AP2/issues/360), [AP2 #367](https://github.com/google-agentic-commerce/AP2/issues/367)

The SDK accepts extra claims and returns a verification verdict. Read
`agent_commerce.delivered` from the JWT payload after verification.

`tests/unit/authorization-ap2/sdk-vectors.test.ts` verifies each receipt with
the public key and compares its header and claims with the current builder's
output. If the builder changes, regenerate the fixture and record fresh SDK
verdicts. Copy `verify_receipts.py`, `signed.json` and `vectors.json` into
the AP2 checkout root before running the second command. Copy the resulting
`receipts.json` back into this fixture directory.

```bash
# In this repository
npx tsx tests/fixtures/ap2/v0.2.0/sign-receipts.ts > signed.json
# In the AP2 checkout, with signed.json and vectors.json beside the script
PYTHONPATH=code/sdk/python python verify_receipts.py signed.json vectors.json > receipts.json
```

## Receipt schemas

`schemas/checkout_receipt.json` and `schemas/types/receipt_status.json` come
from `code/sdk/schemas/ap2/` at the SDK commit above. Biome excludes
`schemas/` to preserve the upstream bytes.

When compiling the receipt schema with Ajv, register the status schema under
`https://ap2-protocol.org/schemas/types/receipt_status.json`. The relative
`$ref` resolves to that URL, while the status schema declares its `$id` as
`https://ap2-protocol.org/schemas/receipt-status.json`.

The `error` description reserves that field for `Error` receipts. The
validation rules still accept `error` on a `Success` receipt.
