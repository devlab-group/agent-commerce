/**
 * This shop keeps checkouts and orders in memory, checks stock, calculates
 * prices, discounts and shipping, and signs order events. Each platform can
 * access only its own checkouts and orders.
 *
 * Keep the catalog and codes in sync with `tests/ucp-suite/test_fixtures.json`.
 * See `src/support/ucp.json` for the merchant's responsibilities.
 */
import { createHash, generateKeyPairSync, type KeyObject, randomUUID, sign } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { UcpSigningKey } from '../../../../src/protocols/ucp/profile';
import { capability } from '../../../unit/protocols-ucp/fixtures';

interface Product {
  readonly title: string;
  readonly price: number;
  readonly stock: number;
  readonly shipsFree?: boolean;
  // Add these charges once per line item, regardless of quantity
  readonly extras?: readonly Total[];
  readonly allergens?: string;
}

interface Total {
  readonly type: string;
  readonly amount: number;
  readonly display_text?: string;
  readonly lines?: readonly { readonly display_text: string; readonly amount: number }[];
}

const CATALOG: Readonly<Record<string, Product>> = {
  bouquet_roses: { title: 'Bouquet of Red Roses', price: 3500, stock: 1000, shipsFree: true },
  pot_ceramic: { title: 'Ceramic Pot', price: 1500, stock: 2000 },
  gardenias: { title: 'Gardenias', price: 2000, stock: 0 },
  chocolate_box: {
    title: 'Chocolate Box',
    price: 1200,
    stock: 50,
    allergens: 'Contains milk and hazelnuts.',
  },
  vase_rental: {
    title: 'Vase Rental',
    price: 900,
    stock: 20,
    extras: [
      {
        type: 'fee',
        amount: 300,
        display_text: 'Rental fees',
        lines: [
          { display_text: 'Cleaning', amount: 200 },
          { display_text: 'Handling', amount: 100 },
        ],
      },
      { type: 'deposit', amount: 2000, display_text: 'Refundable deposit' },
    ],
  },
};

const DISCOUNTS: Readonly<Record<string, { title: string; off: (amount: number) => number }>> = {
  '10OFF': { title: '10% Off', off: (amount) => Math.floor(amount / 10) },
  WELCOME20: { title: '20% Off', off: (amount) => Math.floor(amount / 5) },
  FIXED500: { title: '$5.00 Off', off: (amount) => Math.min(500, amount) },
};

const FREE_SHIPPING_FROM = 10_000;
const DELIVERY_ATTEMPTS = 5;
const RETRY_DELAY_MS = 100;

interface Line {
  readonly id: string;
  readonly itemId: string;
  readonly quantity: number;
}

interface Destination {
  readonly id: string;
  readonly address_country?: string;
  readonly [field: string]: unknown;
}

// Fields the shop reads after the gateway validates a checkout request
interface CheckoutRequest {
  readonly line_items?: readonly {
    readonly id?: string;
    readonly item: { readonly id: string };
    readonly quantity: number;
  }[];
  readonly buyer?: Readonly<Record<string, unknown>>;
  readonly discounts?: { readonly codes?: readonly string[] };
  readonly fulfillment?: {
    readonly methods?: readonly {
      readonly id?: string;
      readonly destinations?: readonly (Omit<Destination, 'id'> & { readonly id?: string })[];
      readonly selected_destination_id?: string | null;
      readonly groups?: readonly { readonly selected_option_id?: string | null }[];
    }[];
  };
  readonly payment?: {
    readonly instruments?: readonly { readonly credential?: { readonly token?: string } }[];
  };
}

interface Checkout {
  readonly id: string;
  // `UCP-Agent` identifies the platform that opened the checkout
  readonly owner: string;
  status: 'open' | 'completed' | 'canceled';
  lines: readonly Line[];
  request: CheckoutRequest;
  order?: { readonly id: string; readonly permalink_url: string };
}

interface Order {
  readonly owner: string;
  // Send events to the webhook in the profile used at checkout completion
  readonly profileUrl: string;
  document: Record<string, unknown> & { readonly id: string };
}

type Message = Readonly<Record<string, string>>;
interface Reply {
  readonly status: number;
  readonly body: unknown;
}

export interface FlowerShopOptions {
  readonly port?: number;
  /** URL of the gateway's `/.well-known/ucp` profile, sent in each event's `UCP-Agent` */
  readonly businessProfile: () => string;
  /** Enable `POST /testing/simulate-shipping/{order_id}` and require this `Simulation-Secret` */
  readonly simulationSecret?: string;
  /** Run after processing the request and wait for the hook before replying */
  readonly beforeReply?: (path: string) => Promise<unknown> | undefined;
}

export interface FlowerShop {
  readonly origin: string;
  /** Public key to publish in `protocols.ucp.signingKeys` for event verification */
  readonly signingKey: UcpSigningKey;
  /** Requests in the order the shop recorded them, each as `METHOD path` */
  readonly calls: readonly string[];
  readonly orderIds: () => readonly string[];
  /** Mark every item as shipped and notify the platform that placed the order */
  ship(orderId: string): void;
  close(): Promise<void>;
}

const error = (
  code: string,
  content: string,
  path?: string,
  severity = 'recoverable',
): Message => ({
  type: 'error',
  code,
  content,
  severity,
  ...(path !== undefined ? { path } : {}),
});

const refusal = (...messages: readonly Message[]): Reply => ({
  status: 200,
  body: { ucp: { version: '2026-04-08', status: 'error' }, messages },
});

const NOT_FOUND: Reply = { status: 404, body: { error: 'not found' } };
const sum = (amounts: readonly number[]) => amounts.reduce((total, amount) => total + amount, 0);
const product = (itemId: string) => CATALOG[itemId] as Product;
const lineTotals = (amount: number): Total[] => [
  { type: 'subtotal', amount },
  { type: 'total', amount },
];

function shippingOptions(country: string | undefined, isFree: boolean) {
  const option = (id: string, title: string, description: string, amount: number) => ({
    id,
    title,
    description,
    totals: [{ type: 'total', amount }],
  });
  return [
    option('std-ship', 'Standard Shipping', 'Arrives in 5 to 8 days', isFree ? 0 : 500),
    country === 'US'
      ? option('exp-ship-us', 'Express Shipping (US)', 'Arrives in 1 to 2 days', 1500)
      : option('exp-ship-intl', 'International Express', 'Arrives in 3 to 5 days', 2500),
  ];
}

// Use the shop's catalog and discount rules even if the platform sends prices or totals
function price({ lines, request, status }: Checkout) {
  const messages: Message[] = [];
  const line_items = lines.map(({ id, itemId, quantity }, index) => {
    const { title, price: unit, allergens } = product(itemId);
    if (allergens !== undefined) {
      messages.push({
        type: 'warning',
        code: 'allergens',
        path: `$.line_items[${index}]`,
        content: allergens,
        presentation: 'disclosure',
      });
    }
    return {
      id,
      item: { id: itemId, title, price: unit },
      quantity,
      totals: lineTotals(unit * quantity),
    };
  });
  const subtotal = sum(lines.map(({ itemId, quantity }) => product(itemId).price * quantity));

  const codes = request.discounts?.codes ?? [];
  const applied: { code: string; title: string; amount: number; allocations: unknown[] }[] = [];
  codes.forEach((submitted, index) => {
    const code = submitted.toUpperCase();
    const discount = DISCOUNTS[code];
    if (discount === undefined || applied.some((entry) => entry.code === code)) {
      messages.push({
        type: 'warning',
        code: discount === undefined ? 'discount_code_invalid' : 'discount_code_already_applied',
        path: `$.discounts.codes[${index}]`,
        content: `The code ${submitted} was not applied.`,
      });
      return;
    }
    const amount = discount.off(subtotal - sum(applied.map((entry) => entry.amount)));
    const allocations = [{ path: "$.totals[?@.type=='subtotal']", amount }];
    applied.push({ code, title: discount.title, amount, allocations });
  });

  // Use one group for the first method. These profiles omit `supports_multi_group`
  const [method] = request.fulfillment?.methods ?? [];
  const destinations = (method?.destinations ?? []).map(
    (destination, index): Destination => ({
      ...destination,
      id: destination.id ?? `dest_${index + 1}`,
    }),
  );
  const destination = destinations.find(({ id }) => id === method?.selected_destination_id);
  const isFree =
    subtotal > FREE_SHIPPING_FROM || lines.some(({ itemId }) => product(itemId).shipsFree === true);
  const options =
    destination === undefined ? [] : shippingOptions(destination.address_country, isFree);
  const option = options.find(({ id }) => id === method?.groups?.[0]?.selected_option_id);
  const line_item_ids = lines.map(({ id }) => id);

  if (option === undefined) {
    messages.push(error('missing', 'Choose a fulfillment option.', '$.fulfillment'));
  }

  const totals: Total[] = [
    { type: 'subtotal', amount: subtotal },
    ...applied.map(({ title, amount }) => ({
      type: 'discount',
      amount: -amount,
      display_text: title,
    })),
    ...(option === undefined
      ? []
      : [
          {
            type: 'fulfillment',
            amount: sum(option.totals.map(({ amount }) => amount)),
            display_text: option.title,
          },
        ]),
    ...lines.flatMap(({ itemId }) => product(itemId).extras ?? []),
  ].filter(({ type, amount }) => type !== 'discount' || amount < 0);
  totals.push({ type: 'total', amount: sum(totals.map(({ amount }) => amount)) });

  const isReady = !messages.some(({ type }) => type === 'error');
  return {
    isReady,
    destination,
    option,
    document: {
      status: status === 'open' ? (isReady ? 'ready_for_complete' : 'incomplete') : status,
      currency: 'USD',
      line_items,
      ...(request.buyer !== undefined ? { buyer: request.buyer } : {}),
      ...(codes.length > 0 ? { discounts: { codes, applied } } : {}),
      ...(method !== undefined
        ? {
            fulfillment: {
              methods: [
                {
                  id: method.id ?? 'method_1',
                  type: 'shipping',
                  line_item_ids,
                  destinations,
                  ...(destination !== undefined
                    ? {
                        selected_destination_id: destination.id,
                        groups: [
                          {
                            id: 'group_1',
                            line_item_ids,
                            options,
                            ...(option !== undefined ? { selected_option_id: option.id } : {}),
                          },
                        ],
                      }
                    : {}),
                },
              ],
            },
          }
        : {}),
      totals,
      messages,
    },
  };
}

function render(checkout: Checkout, ...problems: readonly Message[]): Reply {
  const { messages, ...document } = price(checkout).document;
  const isOpen = checkout.status === 'open';
  return {
    status: 200,
    body: {
      id: checkout.id,
      ...document,
      messages: [...problems, ...(isOpen ? messages : [])],
      links: [{ type: 'terms_of_service', url: 'https://flowers.example/terms' }],
      ...(isOpen ? { continue_url: `https://flowers.example/checkout/${checkout.id}` } : {}),
      ...(checkout.order !== undefined ? { order: checkout.order } : {}),
    },
  };
}

// Reject unknown items and quantities above available stock before changing the checkout
function stockProblems(request: CheckoutRequest): Message[] {
  return (request.line_items ?? []).flatMap(({ item, quantity }, index) => {
    const path = `$.line_items[${index}]`;
    const found = CATALOG[item.id];
    if (found === undefined) return [error('not_found', `Product ${item.id} not found.`, path)];
    return quantity > found.stock
      ? [error('out_of_stock', `Only ${found.stock} of ${found.title} in stock.`, path)]
      : [];
  });
}

// Sign the order event with the body digest and headers described in UCP's `signatures.md`
function signEvent(
  url: URL,
  body: string,
  headers: Readonly<Record<string, string>>,
  key: { readonly kid: string; readonly privateKey: KeyObject },
): Record<string, string> {
  const signed: Record<string, string> = {
    ...headers,
    'content-type': 'application/json',
    'content-digest': `sha-256=:${createHash('sha256').update(body).digest('base64')}:`,
  };
  const components: [string, string][] = [
    ['@method', 'POST'],
    ['@authority', url.host],
    ['@path', url.pathname],
    ...Object.entries(signed),
  ];
  const parameters = `(${components.map(([name]) => `"${name}"`).join(' ')});keyid="${key.kid}"`;
  const base = [
    ...components.map(([name, value]) => `"${name}": ${value}`),
    `"@signature-params": ${parameters}`,
  ].join('\n');
  // Override Node's DER default because UCP requires fixed-width `r||s` signatures
  const signature = sign('sha256', Buffer.from(base), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return {
    ...signed,
    'signature-input': `sig1=${parameters}`,
    signature: `sig1=:${signature.toString('base64')}:`,
  };
}

export async function startFlowerShop(options: FlowerShopOptions): Promise<FlowerShop> {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x = '', y = '' } = publicKey.export({ format: 'jwk' });
  const signingKey = { kid: 'orders-1', kty: 'EC', crv: 'P-256', x, y };

  const checkouts = new Map<string, Checkout>();
  const orders = new Map<string, Order>();
  const calls: string[] = [];
  const closed = new AbortController();

  // Send the full order to the platform's webhook. Reuse the event ID and timestamp on retries
  async function notify({ profileUrl, document }: Order): Promise<void> {
    const profile = (await (await fetch(profileUrl, { signal: closed.signal })).json()) as {
      ucp: { capabilities: Record<string, { config?: { webhook_url?: string } }[]> };
    };
    const [order] = profile.ucp.capabilities['dev.ucp.shopping.order'] ?? [];
    if (order?.config?.webhook_url === undefined) return;
    const url = new URL(order.config.webhook_url);
    const version = '2026-04-08';
    const body = JSON.stringify({
      ucp: { version, capabilities: { 'dev.ucp.shopping.order': [{ version }] } },
      ...document,
    });
    const headers = signEvent(
      url,
      body,
      {
        'ucp-agent': `profile="${options.businessProfile()}"`,
        'webhook-id': randomUUID(),
        'webhook-timestamp': String(Math.floor(Date.now() / 1000)),
      },
      { kid: signingKey.kid, privateKey },
    );
    for (let attempt = 0; attempt < DELIVERY_ATTEMPTS && !closed.signal.aborted; attempt++) {
      const isDelivered = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: closed.signal,
      }).then(
        (response) => response.ok,
        () => false,
      );
      if (isDelivered) return;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }

  // A failed notification must leave the order intact
  const announce = (order: Order) => void notify(order).catch(() => {});

  function ship(orderId: string): void {
    const order = orders.get(orderId);
    if (order === undefined) throw new Error(`no order ${orderId}`);
    const lines = order.document['line_items'] as { id: string; quantity: { total: number } }[];
    const { expectations } = order.document['fulfillment'] as { expectations: unknown[] };
    order.document = {
      ...order.document,
      line_items: lines.map((line) => ({
        ...line,
        quantity: { ...line.quantity, fulfilled: line.quantity.total },
        status: 'fulfilled',
      })),
      fulfillment: {
        expectations,
        events: [
          {
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            type: 'shipped',
            line_items: lines.map(({ id, quantity }) => ({ id, quantity: quantity.total })),
            tracking_number: '123456789',
            tracking_url: 'https://carrier.example/track/123456789',
          },
        ],
      },
    };
    announce(order);
  }

  function setLines(request: CheckoutRequest, known: readonly Line[]): Line[] {
    return (request.line_items ?? []).map(({ id, item, quantity }) => ({
      id: known.find((line) => line.id === id)?.id ?? randomUUID(),
      itemId: item.id,
      quantity,
    }));
  }

  function complete(checkout: Checkout, { payment }: CheckoutRequest, profileUrl: string): Reply {
    const { isReady, destination, option, document } = price(checkout);
    const token = payment?.instruments?.[0]?.credential;
    if (!isReady || destination === undefined || option === undefined) return render(checkout);
    if (token === undefined || token.token === 'fail_token') {
      return render(checkout, error('payment_failed', 'The payment was declined.', '$.payment'));
    }
    const id = `order_${randomUUID()}`;
    const { id: _id, ...address } = destination;
    checkout.status = 'completed';
    checkout.order = { id, permalink_url: `https://flowers.example/orders/${id}` };
    const order: Order = {
      owner: checkout.owner,
      profileUrl,
      document: {
        ...checkout.order,
        checkout_id: checkout.id,
        currency: document.currency,
        line_items: document.line_items.map(({ quantity, ...line }) => ({
          ...line,
          quantity: { original: quantity, total: quantity, fulfilled: 0 },
          status: 'processing',
        })),
        fulfillment: {
          expectations: [
            {
              id: 'exp_1',
              line_items: document.line_items.map((line) => ({
                id: line.id,
                quantity: line.quantity,
              })),
              method_type: 'shipping',
              destination: address,
              description: option.title,
            },
          ],
          events: [],
        },
        totals: document.totals,
      },
    };
    orders.set(id, order);
    announce(order);
    return render(checkout);
  }

  function answer(
    method: string,
    path: string,
    headers: IncomingHttpHeaders,
    request: CheckoutRequest,
  ): Reply {
    const [, root, id = '', action] = path.split('/');
    if (root === 'testing' && options.simulationSecret !== undefined) {
      if (headers['simulation-secret'] !== options.simulationSecret) {
        return { status: 403, body: { error: 'wrong simulation secret' } };
      }
      if (action === undefined || !orders.has(action)) return NOT_FOUND;
      ship(action);
      return { status: 200, body: {} };
    }

    const owner = String(headers['ucp-agent']);
    if (root === 'orders') {
      const order = orders.get(id);
      return order?.owner === owner ? { status: 200, body: order.document } : NOT_FOUND;
    }
    if (method === 'POST' && id === '') {
      const problems = stockProblems(request);
      if (problems.length > 0) return refusal(...problems);
      const lines = setLines(request, []);
      const checkout: Checkout = { id: randomUUID(), owner, status: 'open', lines, request };
      checkouts.set(checkout.id, checkout);
      return { ...render(checkout), status: 201 };
    }

    const checkout = checkouts.get(id);
    // Return the same 404 for missing checkouts and those owned by another platform
    if (checkout === undefined || checkout.owner !== owner) return NOT_FOUND;
    if (method === 'GET') return render(checkout);
    if (checkout.status !== 'open') {
      return render(
        checkout,
        error('not_allowed', `This checkout is ${checkout.status}.`, '$.status', 'unrecoverable'),
      );
    }
    if (action === 'complete') {
      return complete(checkout, request, String(headers['agent-platform-profile']));
    }
    if (action === 'cancel') {
      checkout.status = 'canceled';
      return render(checkout);
    }
    const problems = stockProblems(request);
    if (problems.length > 0) return render(checkout, ...problems);
    checkout.lines = setLines(request, checkout.lines);
    checkout.request = request;
    return render(checkout);
  }

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const { method = '', url: path = '', headers } = req;
    calls.push(`${method} ${path}`);
    const reply = answer(method, path, headers, raw === '' ? {} : JSON.parse(raw));
    await options.beforeReply?.(path);
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));

  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    signingKey,
    calls,
    orderIds: () => [...orders.keys()],
    ship,
    async close() {
      closed.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Build a platform's order capability with `webhookUrl` as the event destination */
export const orderCapability = (webhookUrl: string) => ({
  ...capability('order'),
  config: { webhook_url: webhookUrl },
});
