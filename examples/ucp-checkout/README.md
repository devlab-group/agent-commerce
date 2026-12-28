# Example: ucp-checkout

This example uses the experimental UCP adapter for version `2026-04-08`.
It maps five checkout operations and one order lookup to the merchant's API.

| UCP operation      | Route                                       | Resource                |
| ------------------ | ------------------------------------------- | ----------------------- |
| `createCheckout`   | `POST /ucp/checkout-sessions`               | `ucp_checkout_create`   |
| `getCheckout`      | `GET /ucp/checkout-sessions/{id}`           | `ucp_checkout_get`      |
| `updateCheckout`   | `PUT /ucp/checkout-sessions/{id}`           | `ucp_checkout_update`   |
| `completeCheckout` | `POST /ucp/checkout-sessions/{id}/complete` | `ucp_checkout_complete` |
| `cancelCheckout`   | `POST /ucp/checkout-sessions/{id}/cancel`   | `ucp_checkout_cancel`   |
| `getOrder`         | `GET /ucp/orders/{id}`                      | `ucp_order_get`         |

The demo stack has no UCP merchant API. This example uses the test suite's
flower shop. Your own backend must serve `${MERCHANT_API_BASE_URL}/checkouts`
and its subroutes, plus `${MERCHANT_API_BASE_URL}/orders/{id}`. See the
[merchant obligations](../../docs/protocols/ucp.md#merchant-obligations).

The gateway requires free UCP resources. Your backend charges the buyer
using the payment details in the checkout request.

## Run it

Run each service from the repository root in its own terminal. First,
generate a test key. This overwrites `data/order-key.pem` if it exists.
The gateway needs only the public coordinates `x` and `y`.

```bash
mkdir -p data
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out data/order-key.pem
export UCP_ORDER_KEY_X=$(node -p "crypto.createPublicKey(fs.readFileSync('data/order-key.pem')).export({ format: 'jwk' }).x")
export UCP_ORDER_KEY_Y=$(node -p "crypto.createPublicKey(fs.readFileSync('data/order-key.pem')).export({ format: 'jwk' }).y")
```

Git ignores `data/`. Never commit the private key. In the same terminal,
validate the configuration and start the gateway.

```bash
npm run agent-commerce -- validate --config examples/ucp-checkout/config.yaml
AGENT_COMMERCE_CONFIG=examples/ucp-checkout/config.yaml npm run dev:gateway
```

In a second terminal, serve the platform profile the gateway will fetch.

```bash
python3 -m http.server 8285 --bind 127.0.0.1 --directory examples/ucp-checkout
```

In a third terminal, start the flower shop. It stores checkouts in memory
and generates its own signing key. The sample profile has no webhook URL,
so the shop skips order events.

```bash
npx tsx -e "import('./tests/conformance/ucp/support/flower-shop.ts').then(({ startFlowerShop }) => startFlowerShop({ port: 3000, businessProfile: () => 'http://localhost:8080/.well-known/ucp' }))"
```

## Call it

In another terminal, fetch the public business profile.

```bash
curl -s http://localhost:8080/.well-known/ucp
```

Checkout and order requests require the platform's API key and its registered
profile URL in `UCP-Agent`. To test retries, run `uuidgen` once and paste the
result in place of `$(uuidgen)` before the first call.

```bash
curl -s http://localhost:8080/ucp/checkout-sessions \
  -H "X-API-Key: local-development-ucp-key" \
  -H 'UCP-Agent: profile="http://127.0.0.1:8285/platform-profile.json"' \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"line_items":[{"item":{"id":"bouquet_roses"},"quantity":1}]}'
```

The checkout is `incomplete` because the buyer hasn't selected a shipping
option. The same key and body return the stored response. Changing only the
body returns HTTP 409. Leaving `$(uuidgen)` in the command creates a new
checkout each time.

## Before real use

- Serve the gateway over HTTPS and set `GATEWAY_PUBLIC_BASE_URL` to its public URL.
- Replace the sample API key and register the platform's profile URLs.
- Allow only the gateway to call your backend. Check `UCP-Agent` on every
  request to enforce ownership. A direct caller could forge this header.
- Sign and send [order events](../../docs/protocols/ucp.md#order-events) from
  your backend using the private key that matches the published key.

The adapter supports UCP `2026-04-08` over REST only. It excludes carts,
catalog and the MCP and A2A bindings. Run `agent-commerce doctor` or see
[docs/protocols/ucp.md](../../docs/protocols/ucp.md) for all exclusions.
