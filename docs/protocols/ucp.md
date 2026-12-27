# UCP

**Experimental.** To enable UCP, set `protocols.ucp.enabled` to `true` and
configure the [required settings](../configuration.md#protocolsucp).

Try the [checkout example](../../examples/ucp-checkout) for a complete configuration.

In code, import `createUcpAdapter` from `@devlab.group/agent-commerce/ucp`.
Call `createUcpAdapter(options)` and pass the resulting adapter to
`createGateway` in the `protocolAdapters` array.

| Property       | Value                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Binding        | REST over HTTP(S)                                                                                                      |
| Version        | `2026-04-08` only                                                                                                      |
| Profile        | `GET /.well-known/ucp`                                                                                                 |
| Default mount  | `/ucp`                                                                                                                 |
| Capabilities   | `checkout` by default, plus `order`, `discount` and `fulfillment` when configured                                      |
| Authentication | One API key per platform in `Authorization: Bearer <key>` or `X-API-Key`, plus a registered profile URL in `UCP-Agent` |
| Idempotency    | Optional `Idempotency-Key` on POST and PUT. Keys default to 48 hours from the time of the claim (minimum 24 hours).    |

## Operations

| Operation          | Route                                          | Resource input   |
| ------------------ | ---------------------------------------------- | ---------------- |
| `createCheckout`   | `POST {mount}/checkout-sessions`               | `{ body }`       |
| `getCheckout`      | `GET {mount}/checkout-sessions/{id}`           | `{ path }`       |
| `updateCheckout`   | `PUT {mount}/checkout-sessions/{id}`           | `{ path, body }` |
| `completeCheckout` | `POST {mount}/checkout-sessions/{id}/complete` | `{ path, body }` |
| `cancelCheckout`   | `POST {mount}/checkout-sessions/{id}/cancel`   | `{ path }`       |
| `getOrder`         | `GET {mount}/orders/{id}`                      | `{ path }`       |

Map each checkout operation to a separate resource. To offer order retrieval,
also map `getOrder` and configure public signing keys.

Your backend can return HTTP 200 or 201 on success. The gateway returns 201
for a newly created checkout and 200 for other successful operations.

`path.id` holds the checkout or order ID. Where shown, `body` contains the
UCP request document. Encode any `/` in an ID as `%2F`. For `gid://` checkout
IDs, [Google](https://developers.google.com/merchant/ucp/implementation/2026-04-08/native-checkout-api)
sends only the last path component. Make sure your backend accepts that form,
or use plain IDs.

## Request headers

| Header                         | Used on                     | Rule                                                                                                                  |
| ------------------------------ | --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `Authorization` or `X-API-Key` | every operation             | Send `Bearer <key>` in `Authorization` or the key in `X-API-Key`. If you send both, the keys must match.              |
| `UCP-Agent`                    | every operation             | Use `profile="<url>"` with a profile URL registered for this API key.                                                 |
| `Content-Type`                 | any POST or PUT with a body | Use `application/json` or a media type ending in `+json`.                                                             |
| `Idempotency-Key`              | POST and PUT                | Optional. Use 22 to 255 printable ASCII characters, such as a UUID. The gateway ignores this header on GET.           |

## Platforms

For each platform, register an `id`, an `apiKey` and all its profile URLs in
`protocols.ucp.platforms`. The gateway checks the API key, then verifies that
the URL in `UCP-Agent` belongs to that platform.

Keep the `id` and the first URL in `profiles` stable when you update a platform.

- The gateway looks up idempotency keys by platform `id`. Changing it can
  cause a retry to run the same operation twice.
- Your backend receives the first profile URL in `UCP-Agent`, even when the
  platform sends another registered URL. Changing the first URL can prevent
  your backend from recognizing the owner of existing checkouts and orders.

You can rotate `apiKey` without changing either value. Restart the gateway to
apply changes.

### Profile checks

The gateway compares the platform profile with the business profile. Both
must support UCP `2026-04-08` and list the relevant capability at that version.
Checkout requires `dev.ucp.shopping.checkout` and order lookup requires
`dev.ucp.shopping.order`.

The gateway checks each checkout extension separately. If either profile
lacks `discount` at that version, the gateway removes `discounts` from checkout
requests and responses. The same rule applies to `fulfillment`.

The gateway applies these rules when fetching a platform profile.

- All addresses for the host must be public. The gateway allows loopback
  only when `merchant.publicBaseUrl` also points to loopback.
- The entire fetch, including DNS, must finish within 5 seconds. The gateway
  rejects redirects and bodies over 256 KiB.
- The gateway caches each profile for its `Cache-Control` `max-age`, with a
  minimum of one minute and a maximum of one hour. It never serves an expired
  profile. If a fetch fails, the next request tries again.
- The gateway ignores proxy environment variables and connects directly.
  It blocks the standard NAT64 prefix, which can prevent IPv6-only hosts
  from reaching IPv4-only platforms.

## Headers sent to the merchant

| Header                          | Value                                                                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `UCP-Agent`                     | `profile="<url>"` with the platform's first registered URL                                                             |
| `Agent-Platform-Profile`        | The registered profile URL the platform selected for this request                                                      |
| `Accept-Language`, `Request-Id` | The platform's header value if it contains 1 to 1024 printable ASCII characters                                        |
| `Idempotency-Key`               | For keyed writes, a SHA-256 hash derived from the public base URL, platform ID, path and original key                  |

The gateway never forwards the platform's API key. You can override
`Accept-Language` and `Request-Id` in `backend.headers`. You can't override the
derived `Idempotency-Key`. The gateway rejects mappings that set `UCP-Agent`
or `Agent-Platform-Profile`.

Use `UCP-Agent` to check that the platform owns the checkout or order.
Settings such as `webhook_url` and `supports_multi_group` can vary by profile.
Read them from the profile identified by `Agent-Platform-Profile`.

A direct caller can forge both unsigned headers. Use a private network or a
shared secret in `backend.headers` so only the gateway can call these routes.

## Payment boundary

Configuration validation rejects paid UCP resources. The gateway passes
`payment.instruments` to your backend, which charges the buyer through its own
payment handler. The gateway never converts those details into an x402 or MPP
proof.

Anyone can read `protocols.ucp.paymentHandlers` in the business profile,
including each handler's `config`. Use only public values such as a merchant
ID or a publishable key.

Your backend can set `ucp.payment_handlers` for each checkout. If it omits the
field, the gateway uses the configured handlers. The gateway removes nested
and top-level `credential` fields from merchant data before returning or
storing the response.

## Idempotency

Use an `Idempotency-Key` for checkout changes. Without one, retrying
`completeCheckout` after a network failure can place a second order.

Before calling your backend, the gateway claims the key in the receipt
database for that public base URL, platform ID and operation path. A retry
must pass the usual request checks and match the original body byte for byte
to get a stored response.

| Retry with the same key                            | Gateway response                                  |
| -------------------------------------------------- | ------------------------------------------------- |
| Same body, stored response                         | Stored status and body without a backend call     |
| Different body, even one extra space               | `409 idempotency_conflict` without a backend call |
| Same body, original request still running          | `503 request_in_progress` with `Retry-After: 1`   |
| Same body, outcome unknown                         | `500 outcome_unknown` without a backend call      |
| Same body, gateway released the claim              | New attempt with the same derived key             |

The gateway releases the claim if it knows the merchant call never ran or the
merchant returned 429. A timeout, invalid UCP response or unexpected status
leaves the outcome unknown. For checkout changes, this includes HTTP errors
other than 400, 404, 409, 410, 422 and 429.

If the gateway can't save the result, it still returns the response. A claim
left in progress blocks retries. On restart, the gateway marks outstanding
claims as unresolved and logs the count.

If the outcome is unknown, read the checkout before retrying. Use a new key
only after confirming the change didn't take effect. If `createCheckout`
failed to return an ID, check with the merchant first. Another attempt could
create a second checkout.

The gateway stores completed responses unencrypted. They can include the
buyer's name, email and address. The replay window starts when the gateway
claims the key. Set `idempotency.retentionHours` in hours (default 48, minimum
24). A later claim deletes expired rows. Unresolved claims never expire.

Run one gateway per receipt database. Your backend should also store and
replay results by the derived `Idempotency-Key`, since a proxy can repeat a
request after it leaves the gateway.

## Errors

Gateway errors have the form `{ "code": "...", "content": "..." }`.

| Status | `code`                                     | Cause                                                                                             |
| ------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| 400    | `invalid_request`                          | Invalid JSON, request body or idempotency key, or the merchant returned 400 or 422                |
| 400    | `invalid_profile_url`                      | Missing or invalid `UCP-Agent`, unknown profile host or disallowed address                        |
| 401    | `unauthorized`                             | Missing, invalid or conflicting API keys                                                          |
| 403    | `profile_not_trusted`                      | The profile URL is not registered for this key                                                    |
| 404    | `not_found`                                | Unknown path or no mapping for `getOrder`                                                         |
| 405    | `method_not_allowed`                       | Unsupported method. The `Allow` header lists valid methods.                                       |
| 409    | `idempotency_conflict`                     | The same key already identifies a request with a different body                                   |
| 413    | `request_too_large`                        | The request body exceeds 256 KiB                                                                  |
| 415    | `unsupported_media_type`                   | The request requires a JSON media type                                                            |
| 422    | `profile_malformed`, `version_unsupported` | The platform profile is invalid or specifies an unsupported UCP version                           |
| 424    | `profile_unreachable`                      | The gateway could not fetch the platform profile                                                  |
| 429    | `rate_limited`                             | The merchant returned 429                                                                         |
| 500    | `merchant_error`                           | The gateway received no usable response from the merchant                                         |
| 500    | `outcome_unknown`                          | The gateway cannot tell whether a previous request with this key took effect                      |
| 500    | `internal_error`                           | The gateway or a resource mapping failed                                                          |
| 503    | `request_in_progress`                      | The original request with this key is still running                                               |
| 503    | `service_unavailable`                      | 20 UCP requests are running, the store could not claim a key or the merchant returned 503 on GET  |

Every 429 and 503 includes `Retry-After`. For a merchant 429 or a 503 on a
read, the gateway trims whitespace and accepts one to nine decimal digits.
It limits the delay to 1 through 300 seconds and uses 5 seconds if the header
is missing or invalid. A merchant 503 on a checkout change becomes
`500 merchant_error` because the change may have taken effect.

UCP reports business errors in the `messages` array of an HTTP 200 response.
The gateway passes through the merchant's UCP messages and discards HTTP
error bodies. It maps a merchant 404 or 410 to `not_found`, a 409 to
`conflict` and a 403 on GET to `unauthorized`. If either profile lacks the
required capability, the gateway returns `capabilities_incompatible`.

A merchant 403 on a checkout change leaves the outcome unknown. The gateway
returns `500 merchant_error`.

For a merchant 409, the gateway marks `conflict` as `unrecoverable` on
`createCheckout` and `recoverable` on all other operations. If the checkout
already exists, read it before retrying. Starting over could duplicate an
order.

## Order events

If you map `getOrder`, your backend must sign and send the platform an event
when it creates an order and whenever the order changes. The gateway publishes
the public key and sends no events.

### Create the signing key

Generate a P-256 key and print the public key as a JWK.

```bash
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out order-key.pem
node -p "crypto.createPublicKey(fs.readFileSync('order-key.pem')).export({ format: 'jwk' })"
```

Keep `order-key.pem` on the backend that signs events. Copy the public
coordinates `x` and `y` into `protocols.ucp.signingKeys` and choose a `kid`.
The gateway rejects keys that contain private fields.

### Send an event

1. When you process `completeCheckout`, save the URL from `Agent-Platform-Profile`
   with the order. Fetch that profile and find `config.webhook_url` under
   `dev.ucp.shopping.order`. The platform controls the webhook URL, so require
   HTTPS and reject private addresses.
2. Build the full order as it would appear in a `getOrder` response. Set
   `ucp` to
   `{"version":"2026-04-08","capabilities":{"dev.ucp.shopping.order":[{"version":"2026-04-08"}]}}`.
3. Sign the exact bytes you'll send. Follow
   [RFC 9421](https://www.rfc-editor.org/rfc/rfc9421) and UCP's
   [Message Signatures](https://github.com/Universal-Commerce-Protocol/ucp/blob/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/docs/specification/signatures.md).
4. POST the body and signed headers to the webhook URL. Retry failed
   deliveries until the platform returns a 2xx status. Reuse the body and
   headers so the platform can detect duplicates by `Webhook-Id`.

This example signs one event with a P-256 key and returns the HTTP headers.

```ts
import { createHash, type KeyObject, sign } from 'node:crypto';

export interface OrderEvent {
  webhookUrl: string;
  rawBody: string;
  eventId: string; // unique per event, unchanged on retries
  unixSeconds: number; // when the event happened
}

export interface Signer {
  profileUrl: string; // https://<your gateway>/.well-known/ucp
  kid: string; // as in protocols.ucp.signingKeys
  privateKey: KeyObject; // createPrivateKey(pem)
}

export function signOrderEvent(event: OrderEvent, signer: Signer): Record<string, string> {
  const url = new URL(event.webhookUrl);
  const digest = createHash('sha256').update(event.rawBody).digest('base64');
  const headers = {
    'ucp-agent': `profile="${signer.profileUrl}"`,
    'webhook-id': event.eventId,
    'webhook-timestamp': String(event.unixSeconds),
    'content-type': 'application/json',
    'content-digest': `sha-256=:${digest}:`,
  };
  const components = Object.entries({
    '@method': 'POST',
    '@authority': url.host,
    '@path': url.pathname,
    ...(url.search !== '' ? { '@query': url.search } : {}),
    ...headers,
  });
  const names = components.map(([name]) => `"${name}"`).join(' ');
  const parameters = `(${names});keyid="${signer.kid}"`;
  const base = [
    ...components.map(([name, value]) => `"${name}": ${value}`),
    `"@signature-params": ${parameters}`,
  ].join('\n');
  // UCP requires the fixed-width r||s form, not Node's DER default
  const signature = sign('sha256', Buffer.from(base), {
    key: signer.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return {
    ...headers,
    'signature-input': `sig1=${parameters}`,
    signature: `sig1=:${signature.toString('base64')}:`,
  };
}
```

### Rotate the key

1. Add the new public key to `signingKeys` with a different `kid`. Keep the old
   key in the list and restart the gateway.
2. Wait at least five minutes before signing with the new key. Platforms may
   cache the previous business profile for that long.
3. Keep the old public key in the profile for at least seven more days, as
   UCP requires. Then remove it and restart the gateway.

If a private key leaks, remove its public key and restart the gateway
immediately. Platforms may still accept signatures from the compromised key
until their cached profiles expire.

## Merchant obligations

<!-- support-record:begin obligations -->

- **Checkout REST, Transport Security; Overview, Hosting**: Serve the business profile and all UCP routes over HTTPS with TLS 1.3 or later. The gateway listens on HTTP, so terminate TLS in front of it.
- **Order, Authorization**: Check `UCP-Agent` before granting access. A platform may read or change only its own checkouts and retrieve only orders it originated. The gateway authenticates the platform and puts its first registered profile URL in `UCP-Agent`. If the checkout or order belongs to another platform, return 404. For GET requests, you can also return 403.
- **Checkout, Rendering Contract and Sub-Lines; Order, Operations**: Return the full checkout or order on success. Use integers in minor currency units. Include exactly one `subtotal` and one `total`. Add `display_text` for any total type UCP doesn't define. If a total has `lines`, their amounts must add up to that total. The gateway fills in `ucp` and validates the result against the bundled schemas. If the amounts disagree, it logs a warning and still returns the checkout.
- **`ucp_request` marks in the checkout schema**: Ignore platform values for fields you control, such as `id`, `status` and `totals`. The gateway passes these fields through to your backend.
- **Checkout REST, Business Outcomes**: Return HTTP 200 or 201 on success. For business errors such as an out-of-stock item, return HTTP 200 with a `messages` array. The platform receives 201 for a newly created checkout and 200 for other successful operations. The gateway converts 404, 409 and 410 responses to HTTP 200 with a generic UCP message. It handles 403 the same way on GET only. It never forwards HTTP error bodies.
- **Checkout, Continue URL and Guidelines**: When `status` is `requires_escalation`, supply an absolute HTTPS `continue_url` and at least one message with severity `requires_buyer_input` or `requires_buyer_review`. If a checkout passes schema validation but fails these checks, the gateway logs a warning and returns it.
- **Checkout, Eligibility Verification at Completion; Discount, Eligibility Claims**: Before completing checkout, verify every accepted `context.eligibility` claim the platform hasn't withdrawn. If verification fails, return `eligibility_invalid` with severity `recoverable`. Unknown or inapplicable claims must never block checkout.
- **Checkout, Context; Overview, Attribution**: Treat `context` as a hint. Enforce policies such as export controls using the final transaction data. Keep `attribution` from affecting the response or negotiation.
- **Overview, Payment Handlers and Data Privacy**: Process payments with your own handler. List only handlers that apply to the current cart in `ucp.payment_handlers`. Follow PCI-DSS and GDPR guidelines for payment and personal data. The gateway forwards credentials in the request body, keeps them out of logs and strips `credential` fields before returning or storing the response. If you omit `ucp.payment_handlers` at checkout, it uses the configured handlers.
- **Checkout, Guidelines**: Email the buyer a confirmation after checkout completes.
- **Checkout, Warning Presentation**: Set `presentation: disclosure` for warnings that buyers must see alongside the affected item.
- **Fulfillment, Business Response Behavior and Business Responsibilities**: Return one group per fulfillment method unless the platform sets `supports_multi_group` to `true`. Give each option a distinct title. Descriptions must add information without repeating the title or total. Read `supports_multi_group` from the profile identified by `Agent-Platform-Profile`. The gateway doesn't forward this setting.
- **Order, Key Concepts**: Include every line item the order has ever contained, even after edits or exchanges.
- **Order, Events; Message Signatures**: Send a signed event containing the full order when you create it and after every update. Retry failed deliveries. Save the `Agent-Platform-Profile` URL from `completeCheckout` with the order. Send events to the `webhook_url` in that profile. The gateway publishes the public keys in `protocols.ucp.signingKeys`. See [Order events](#order-events).

<!-- support-record:end -->

## Pins

<!-- support-record:begin pins -->

| Pin                                 | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pinned revision                     | version `2026-04-08`, commit `9c9d6fc`; REST binding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Upstream source                     | [`Universal-Commerce-Protocol/ucp@9c9d6fce`](https://github.com/Universal-Commerce-Protocol/ucp/tree/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Upstream files                      | [`source/discovery/`](https://github.com/Universal-Commerce-Protocol/ucp/tree/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/source/discovery/), [`source/schemas/`](https://github.com/Universal-Commerce-Protocol/ucp/tree/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/source/schemas/), [`source/services/shopping/rest.openapi.json`](https://github.com/Universal-Commerce-Protocol/ucp/blob/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/source/services/shopping/rest.openapi.json), [`docs/specification/overview.md`](https://github.com/Universal-Commerce-Protocol/ucp/blob/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/docs/specification/overview.md), [`docs/specification/checkout.md`](https://github.com/Universal-Commerce-Protocol/ucp/blob/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/docs/specification/checkout.md), [`docs/specification/checkout-rest.md`](https://github.com/Universal-Commerce-Protocol/ucp/blob/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/docs/specification/checkout-rest.md), [`docs/specification/order.md`](https://github.com/Universal-Commerce-Protocol/ucp/blob/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/docs/specification/order.md), [`docs/specification/order-rest.md`](https://github.com/Universal-Commerce-Protocol/ucp/blob/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/docs/specification/order-rest.md), [`docs/specification/fulfillment.md`](https://github.com/Universal-Commerce-Protocol/ucp/blob/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/docs/specification/fulfillment.md), [`docs/specification/discount.md`](https://github.com/Universal-Commerce-Protocol/ucp/blob/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/docs/specification/discount.md), [`docs/specification/signatures.md`](https://github.com/Universal-Commerce-Protocol/ucp/blob/9c9d6fce39ffa8bf7cb66309c378b79fb75b5382/docs/specification/signatures.md) |
| Declared stable upstream            | yes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Upstream wording                    | "Stable spec release version 2026-04-08." (read 2026-12-26)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `src/protocols/ucp/spec/2026-04-08` | vendored from `9c9d6fce`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

<!-- support-record:end -->

## Deviations

The gateway departs from the pinned UCP specification for some retries and
for store pickup validation.

<!-- support-record:begin deviations -->

- **Checkout REST, Specific Header Requirements; Message Signatures, Replay Protection**: For a completed request, a retry with the same `Idempotency-Key` and identical body bytes gets the stored status and body. The gateway releases the key if it knows the merchant call never ran or the merchant returned 429. A retry can then run again. If the outcome remains unresolved because the merchant may have acted, matching retries get HTTP 500 with `outcome_unknown`. Tests: `tests/conformance/ucp/idempotency.test.ts`.
- **Fulfillment, `types/fulfillment_destination.json`**: A pickup location can match both the retail location and shipping destination schemas. UCP's `oneOf` rejects that overlap. The gateway uses `anyOf` so a destination can match either schema or both. Tests: `tests/conformance/ucp/operations.test.ts`, `tests/unit/protocols-ucp/validation.test.ts`.

<!-- support-record:end -->

## UCP exclusions

When UCP is enabled, `agent-commerce doctor` lists the exclusions below.
They also appear in the UCP descriptor's `unsupported` field at
`GET /.well-known/agent-commerce`.

<!-- support-record:begin exclusions -->

- `order webhooks sent by the gateway (the merchant backend signs and sends order events)`: [Order events](#order-events) shows how to sign and send a webhook.
- `order reads authorized by the buyer through OAuth`: The merchant must restrict each platform to orders it originated.
- `cart capability`
- `catalog capability`
- `identity linking`
- `loyalty extension`
- `buyer consent extension`
- `UCP AP2 mandates extension`: UCP mandates differ from the mandates the [AP2](ap2.md) adapter verifies.
- `MCP binding`
- `A2A binding`
- `embedded binding`
- `HTTP message signatures (RFC 9421)`: The gateway skips request signature verification and leaves responses unsigned.
- `OAuth and mutual TLS platform authentication`: Each platform authenticates with its own API key.
- `multiple UCP versions`

<!-- support-record:end -->
