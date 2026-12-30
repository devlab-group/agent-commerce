/**
 * With `protocols.http.llmsTxt` enabled, `GET /llms.txt` lists resources,
 * prices and payment instructions in the Markdown format from llmstxt.org.
 * The route requires no authentication. Omit all handler fields because
 * backend URLs and headers can contain secrets.
 */
import type { GatewayConfig } from '../config';
import type { CommerceResource } from '../core';
import { A2A_AGENT_CARD_PATH } from '../protocols/a2a/constants';
import { ACP_WELL_KNOWN_PATH } from '../protocols/acp/constants';
import { joinUrl } from '../protocols/http';
import { UCP_WELL_KNOWN_PATH } from '../protocols/ucp/constants';

// Offer and proof headers for the HTTP invoke route (docs/protocols/http.md)
const HTTP_PAYMENT: Readonly<Record<string, string>> = {
  x402: 'x402: the offers are in the `PAYMENT-REQUIRED` header. Send the proof in `PAYMENT-SIGNATURE`.',
  mpp: 'MPP: the offer is in the `WWW-Authenticate: Payment` header. Send the proof in `Authorization: Payment`.',
};

// A newline in a name or description could start a new heading or list item
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

const link = (label: string, url: string, notes: string): string =>
  `- [${oneLine(label).replace(/[\\[\]]/g, '\\$&')}](${url}): ${notes}`;

function price(resource: CommerceResource): string {
  const { pricing } = resource;
  if (pricing.type === 'free') return 'Free.';
  const amount =
    pricing.type === 'fixed' ? `${pricing.amount} ${pricing.currency} per call` : 'Paid';
  const rails =
    resource.paymentMethods.length > 0 ? ` (${resource.paymentMethods.join(', ')})` : '';
  const required = resource.authorization?.required ?? [];
  const mandate = required.length > 0 ? `, with ${required.join(' and ')} authorization` : '';
  return `${amount}${rails}${mandate}.`;
}

/** Callers must exclude payment methods that have no registered provider */
export function buildLlmsTxt(
  config: Pick<GatewayConfig, 'merchant' | 'protocols'>,
  resources: readonly CommerceResource[],
): string {
  const { merchant, protocols } = config;
  const url = (path: string) => joinUrl(merchant.publicBaseUrl, path);

  // Skip resources exposed only as ACP or UCP checkout steps
  const items = resources.flatMap((resource) => {
    const { id, name, exposedVia } = resource;
    const notes = [price(resource), oneLine(resource.description ?? '')].filter(Boolean).join(' ');
    if (exposedVia.includes('http')) {
      return link(name, url(`/api/resources/${encodeURIComponent(id)}/invoke`), notes);
    }
    if (exposedVia.includes('mcp')) {
      return link(name, url(protocols.mcp.mountPath), `MCP tool \`${id}\`. ${notes}`);
    }
    if (exposedVia.includes('a2a')) {
      return link(name, url(protocols.a2a.mountPath), `A2A skill \`${id}\`. ${notes}`);
    }
    return [];
  });

  const overHttp = resources.filter((resource) => resource.exposedVia.includes('http'));
  const rails = new Set(
    overHttp
      .filter((resource) => resource.pricing.type !== 'free')
      .flatMap((resource) => resource.paymentMethods),
  );
  const payment = [...rails].flatMap((rail) => HTTP_PAYMENT[rail] ?? []);

  const blocks = [
    `# ${oneLine(merchant.name)}`,
    '> API resources that AI agents can call, with prices. The resource links are endpoints to call, not pages to read.',
    ...(overHttp.length > 0
      ? [
          'Call an HTTP resource with `POST` and its input as a JSON object. The resource list below has the input schemas.',
        ]
      : []),
    ...(payment.length > 0
      ? [
          'Without payment, a paid resource answers `402` with its offers. Check the amount, sign one offer and send the same request again with the proof.',
          payment.map((line) => `- ${line}`).join('\n'),
        ]
      : []),
    ...(items.length > 0 ? ['## Resources', items.join('\n')] : []),
    '## Discovery',
    [
      link('Resource list', url('/api/resources'), 'JSON, with input and output schemas.'),
      link(
        'Gateway discovery',
        url('/.well-known/agent-commerce'),
        'JSON, with payment networks, tokens and recipients.',
      ),
      ...(protocols.mcp.enabled
        ? [link('MCP server', url(protocols.mcp.mountPath), 'Streamable HTTP endpoint.')]
        : []),
      ...(protocols.a2a.enabled
        ? [link('A2A Agent Card', url(A2A_AGENT_CARD_PATH), 'A2A discovery.')]
        : []),
      ...(protocols.acp.enabled
        ? [link('ACP discovery', url(ACP_WELL_KNOWN_PATH), 'Checkout for ACP agents.')]
        : []),
      ...(protocols.ucp?.enabled === true
        ? [link('UCP profile', url(UCP_WELL_KNOWN_PATH), 'Checkout for UCP platforms.')]
        : []),
    ].join('\n'),
  ];
  return `${blocks.join('\n\n')}\n`;
}
