// Report enabled protocols and check the A2A, ACP and UCP settings

// Read protocol constants and support metadata directly to keep protocol SDKs
// out of the static CLI imports
import {
  A2A_AGENT_CARD_PATH,
  A2A_PROTOCOL_BINDING,
  A2A_PROTOCOL_VERSION,
  A2A_SPEC_VERSION,
} from '../../../protocols/a2a/constants';
import {
  ACP_API_VERSION,
  ACP_SPEC_VERSION,
  ACP_WELL_KNOWN_PATH,
} from '../../../protocols/acp/constants';
import {
  UCP_EXTENSIONS,
  UCP_SPEC_VERSION,
  UCP_WELL_KNOWN_PATH,
} from '../../../protocols/ucp/constants';
import a2aRecord from '../../../support/a2a.json' with { type: 'json' };
import acpRecord from '../../../support/acp.json' with { type: 'json' };
import { exclusionNames } from '../../../support/claims';
import ucpRecord from '../../../support/ucp.json' with { type: 'json' };
import type { GatewayConfig } from '../../lib/config-client';
import { type LegacyState, legacyStoreCheck } from './storage';
import {
  type DoctorCheck,
  SKIPPED_CONFIG_INVALID,
  type Undetermined,
  undeterminedField,
  type WellKnownResult,
} from './types';

// Return the host of a non-loopback HTTP base URL; config accepts these URLs
// for 2.x compatibility
function unencryptedPublicHost(publicBaseUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(publicBaseUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:') return undefined;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const loopback =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    /^127\.\d+\.\d+\.\d+$/.test(host);
  return loopback ? undefined : host;
}

/**
 * Recheck that each mapped resource exists, allows calls through the
 * protocol and is free to invoke. Include the resource IDs so operators
 * can find and fix incorrect mappings.
 */
function mappingCheck(
  name: string,
  protocol: 'acp' | 'ucp',
  config: GatewayConfig,
  operations: Readonly<Record<string, string>>,
): DoctorCheck {
  const byId = new Map(config.resources.map((resource) => [resource.id, resource]));
  const problems: string[] = [];

  for (const [operation, resourceId] of Object.entries(operations)) {
    const resource = byId.get(resourceId);
    if (resource === undefined) {
      problems.push(`${operation} -> "${resourceId}" does not exist`);
      continue;
    }
    if (!resource.exposedVia.includes(protocol)) {
      problems.push(`${operation} -> "${resourceId}" is not exposed via ${protocol}`);
    }
    // The merchant handles checkout payments. A gateway fee would charge
    // the buyer separately for the same call.
    if (resource.pricing.type !== 'free' || resource.paymentMethods.length > 0) {
      problems.push(`${operation} -> "${resourceId}" is not free to invoke`);
    }
  }

  if (problems.length > 0) {
    return { name, status: 'FAIL', detail: problems.join('; ') };
  }
  const resourceIds = Object.values(operations);
  return {
    name,
    status: 'PASS',
    detail: `${resourceIds.length} operations mapped to free ${protocol}-exposed resources (${resourceIds.join(', ')})`,
  };
}

/** Check protocol availability, then report details for A2A, ACP and UCP */
export function protocolChecks(
  config: GatewayConfig | undefined,
  wellKnown: WellKnownResult | undefined,
  legacy: LegacyState,
  // Why the well-known document was not obtained; absent after a response
  liveCause?: Undetermined,
): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  // 5. Protocols
  if (config === undefined) {
    checks.push({ name: 'Protocols', status: 'WARN', ...SKIPPED_CONFIG_INVALID });
  } else if (wellKnown === undefined || !wellKnown.ok) {
    checks.push({
      name: 'Protocols',
      status: 'FAIL',
      detail:
        wellKnown === undefined || wellKnown.status === 0
          ? 'well-known document unreachable'
          : `well-known document unavailable (HTTP ${wellKnown.status})`,
      ...undeterminedField(liveCause),
    });
  } else {
    const mcpMountPath = config.protocols.mcp.enabled ? config.protocols.mcp.mountPath : undefined;
    const a2aMountPath = config.protocols.a2a.enabled ? config.protocols.a2a.mountPath : undefined;
    checks.push({
      name: 'Protocols',
      status: 'PASS',
      detail: `http=${config.protocols.http.enabled ? 'on' : 'off'} mcp=${config.protocols.mcp.enabled ? `on (${mcpMountPath})` : 'off'} a2a=${config.protocols.a2a.enabled ? `on (${a2aMountPath})` : 'off'} acp=${config.protocols.acp.enabled ? `on (${config.protocols.acp.mountPath})` : 'off'}${config.protocols.ucp !== undefined ? ` ucp=on (${config.protocols.ucp.mountPath})` : ''}`,
    });
  }

  // 5b. A2A specifics, from the pins rather than the live gateway. The spec
  // revision and the negotiation version look alike, so each is named.
  if (config === undefined) {
    checks.push({ name: 'A2A', status: 'WARN', ...SKIPPED_CONFIG_INVALID });
  } else if (!config.protocols.a2a.enabled) {
    checks.push({ name: 'A2A', status: 'INFO', detail: 'disabled' });
  } else {
    checks.push({
      name: 'A2A',
      status: 'PASS',
      detail: `${a2aRecord.status} · spec ${A2A_SPEC_VERSION} · protocol ${A2A_PROTOCOL_VERSION} · binding ${A2A_PROTOCOL_BINDING} · mount ${config.protocols.a2a.mountPath} · card ${A2A_AGENT_CARD_PATH}`,
    });
    // Listed in full, as are ACP's and AP2's below: a count does not tell an
    // operator whether the one feature their client needs is missing
    checks.push({
      name: 'A2A unsupported',
      status: 'INFO',
      detail: exclusionNames(a2aRecord).join(', '),
    });
    // Check the base used for the Agent Card endpoint; A2A 1.0.1 section 7.1
    // requires encrypted transport in production
    const host = unencryptedPublicHost(config.merchant.publicBaseUrl);
    if (host !== undefined) {
      checks.push({
        name: 'A2A transport',
        status: 'WARN',
        detail: `merchant.publicBaseUrl uses http:// on ${host}, which is not a loopback host: the Agent Card publishes an unencrypted endpoint, and A2A requires encryption in production (spec section 7.1). Serve the gateway at an https:// URL.`,
      });
    }
  }

  // 5c. ACP specifics, from config and the pins: the well-known document omits
  // the bearer token, the idempotency path and the operation mapping. This
  // report prints the path and the mapping, never the token.
  if (config === undefined) {
    checks.push({ name: 'ACP', status: 'WARN', ...SKIPPED_CONFIG_INVALID });
  } else if (!config.protocols.acp.enabled) {
    checks.push({ name: 'ACP', status: 'INFO', detail: 'disabled' });
  } else {
    const acp = config.protocols.acp;
    checks.push({
      name: 'ACP',
      status: 'PASS',
      detail: `${acpRecord.status} · spec ${ACP_SPEC_VERSION} · API-Version ${ACP_API_VERSION} · service checkout · mount ${acp.mountPath} · discovery ${ACP_WELL_KNOWN_PATH}`,
    });

    // Whether a token is configured and its length, never the token. Config
    // refuses an empty one.
    checks.push({
      name: 'ACP auth',
      status: 'PASS',
      detail: `bearer token configured (${acp.auth.token.length} characters, not shown)`,
    });

    checks.push(
      legacyStoreCheck(
        'ACP idempotency',
        'acp-idempotency',
        acp.idempotency.path,
        legacy,
        `claims in the receipt database (retention ${acp.idempotency.retentionHours}h)`,
        ` (retention ${acp.idempotency.retentionHours}h)`,
      ),
    );
    checks.push(mappingCheck('ACP checkout mapping', 'acp', config, acp.checkout.operations));

    checks.push({
      name: 'ACP unsupported',
      status: 'INFO',
      detail: exclusionNames(acpRecord).join(', '),
    });
  }

  // 5d. Report UCP settings and the pinned revision only when UCP is enabled.
  // Show platform IDs and profile counts, never API keys.
  const ucp = config?.protocols.ucp;
  if (config !== undefined && ucp !== undefined) {
    const extensions = UCP_EXTENSIONS.filter((name) => (ucp[name] ?? false) !== false);
    const capabilities = [
      'checkout',
      ...(ucp.operations.getOrder !== undefined ? ['order'] : []),
      ...extensions,
    ];
    checks.push(
      {
        name: 'UCP',
        status: 'PASS',
        detail: `${ucpRecord.status} · spec ${UCP_SPEC_VERSION} · capabilities ${capabilities.join(', ')} · mount ${ucp.mountPath} · profile ${UCP_WELL_KNOWN_PATH}`,
      },
      {
        name: 'UCP platforms',
        status: 'PASS',
        detail: `${ucp.platforms.map(({ id, profiles }) => `${id} (${profiles.length} profile URL(s))`).join(', ')}; API keys not shown`,
      },
      {
        name: 'UCP idempotency',
        status: 'PASS',
        detail: `claims in the receipt database (retention ${ucp.idempotency.retentionHours}h)`,
      },
      mappingCheck('UCP operation mapping', 'ucp', config, ucp.operations),
      { name: 'UCP unsupported', status: 'INFO', detail: exclusionNames(ucpRecord).join(', ') },
    );
  }
  return checks;
}
