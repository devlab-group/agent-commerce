# Vendored UCP schemas - snapshot `2026-04-08`

The adapter validates UCP documents against a bundle built from this snapshot.
The JSON files keep their paths relative to `source/` in the upstream repository.
Schema changes require code review.

|                                |                                                                                                                                   |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| UCP version                    | `2026-04-08`                                                                                                                      |
| Upstream repository            | https://github.com/Universal-Commerce-Protocol/ucp                                                                                |
| Upstream commit                | `9c9d6fce39ffa8bf7cb66309c378b79fb75b5382` (2026-10-22), on branch `release/2026-04-08`                                           |
| Contents                       | Schemas for checkout, the `discount` and `fulfillment` extensions, orders, error responses and discovery profiles                 |
| Specification (reference only) | `docs/specification/` at the same commit                                                                                          |
| Date vendored                  | 2026-12-26                                                                                                                        |
| License                        | Apache-2.0, copyright UCP Authors (see the upstream `LICENSE`)                                                                    |

`tests/conformance/ucp/snapshot.test.ts` checks each file against its upstream
Git blob ID. Even whitespace changes would break that check, so `biome.json`
excludes the snapshot from formatting.

The snapshot omits two files referenced by definitions the adapter doesn't use.

- `discount.json` needs `cart.json` only for carts. The adapter uses the
  checkout definition.
- `fulfillment.json` needs `types/platform_fulfillment_config.json` only for
  platform settings. The adapter validates the merchant's settings against
  the business schema.

## The bundle

Run `npm run ucp:schemas` to rebuild `../2026-04-08.bundle.json`, the file the
adapter imports. The snapshot test fails if the generated output differs from
the committed bundle.

The generator reads each field's `ucp_request` annotation to derive separate
request schemas for `create`, `update` and `complete`. The URLs under
`https://ucp.dev/requests/` are local schema IDs. The adapter resolves them
from the bundle.

In `types/fulfillment_destination.json`, `oneOf` rejects pickup locations
that match both the retail location and shipping destination schemas.
The generator uses `anyOf` in the bundle to accept these locations.
[UCP `2026-08-25`](https://github.com/Universal-Commerce-Protocol/ucp/blob/release/2026-08-25/source/schemas/shopping/types/fulfillment_destination.json)
uses a `type` field to distinguish destinations.

## Amended after release

Upstream revised the schemas after release but kept the version date.
The commit pinned here includes later changes to UCP `2026-04-08`.

- 2026-05-20 (`fcf48d00`) changed `service.json` and `profile_schema.json`.
- 2026-05-22 (`a2d8bf0b`) added `attribution` to checkouts and orders.
- 2026-09-30 (`f021fcb2`) revised the profile's signing key schema.

## Updating

Keep the snapshot pinned to a single commit. Do not track `main` or the
release branch, and do not update files individually.

For a new UCP version, create a directory beside this one, update
`UCP_SPEC_VERSION` and decide which versions the adapter will accept.
