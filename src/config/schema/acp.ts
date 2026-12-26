// The ACP checkout adapter's settings and its operation-to-resource mapping
import type { CommerceResource } from '../../core';
import {
  ACP_CHECKOUT_OPERATIONS,
  ACP_OPERATION_INPUT_KEYS,
  ACP_OPERATION_OPTIONAL_INPUT_KEYS,
  ACP_SESSION_ID_INPUT_KEY,
  type AcpCheckoutOperation,
} from '../../protocols/acp/constants';
import {
  configInvalid,
  normalizeOperations,
  type OperationMapping,
  validateOperationMapping,
} from './operations';
import type { RawConfig } from './raw';
import type { AcpProtocolConfig } from './types';
import { toBoolean, toNumber } from './values';

// Applied when `protocols.acp` is absent or names no mount
const DEFAULT_ACP_MOUNT_PATH = '/acp';

// Idempotency records must outlive ACP's 24-hour retry window, or a replayed
// key could pass an expired record and run a checkout side effect twice. It is
// both the default and the floor.
const ACP_RETENTION_HOURS = 24;

type RawAcp = NonNullable<RawConfig['protocols']['acp']>;

type EnabledAcpConfig = Extract<AcpProtocolConfig, { enabled: true }>;

const ACP_MAPPING: OperationMapping = {
  protocol: 'acp',
  at: 'protocols.acp.checkout.operations',
  noun: 'ACP checkout operation',
  operations: Object.fromEntries(
    ACP_CHECKOUT_OPERATIONS.map((operation) => [
      operation,
      {
        always: ACP_OPERATION_INPUT_KEYS[operation],
        sometimes: ACP_OPERATION_OPTIONAL_INPUT_KEYS[operation] ?? [],
      },
    ]),
  ),
  idKey: ACP_SESSION_ID_INPUT_KEY,
};

export function normalizeAcp(raw: RawAcp | undefined): AcpProtocolConfig {
  const mountPath = raw?.mountPath ?? DEFAULT_ACP_MOUNT_PATH;
  if (raw === undefined || !toBoolean(raw.enabled, 'protocols.acp.enabled')) {
    return { enabled: false, mountPath };
  }

  if (raw.auth === undefined) {
    throw configInvalid(
      'protocols.acp.auth',
      'protocols.acp.auth is required when ACP is enabled - every ACP checkout endpoint is authenticated, and "bearer" is the only scheme supported in this release',
    );
  }
  const idempotency = raw.idempotency ?? {};
  if (idempotency.path !== undefined) {
    console.warn(
      '[agent-commerce] protocols.acp.idempotency.path is deprecated: the receipt database holds ACP idempotency claims. The first start imports this file and keeps it locked while the gateway runs. Remove the key once no 2.5.x gateway uses the file; 3.0.0 stops reading it.',
    );
  }
  const discovery = raw.discovery;

  return {
    enabled: true,
    mountPath,
    auth: raw.auth,
    idempotency: {
      ...(idempotency.path !== undefined ? { path: idempotency.path } : {}),
      retentionHours: toNumber(
        idempotency.retentionHours ?? ACP_RETENTION_HOURS,
        'protocols.acp.idempotency.retentionHours',
        { min: ACP_RETENTION_HOURS },
      ),
      merchantIdempotent: idempotency.merchantIdempotent ?? false,
    },
    checkout: {
      operations: normalizeOperations(ACP_MAPPING, raw.checkout?.operations) as Readonly<
        Record<AcpCheckoutOperation, string>
      >,
    },
    // Built key by key so absent metadata stays absent rather than `undefined`
    ...(discovery !== undefined
      ? {
          discovery: {
            ...(discovery.documentationUrl !== undefined
              ? { documentationUrl: discovery.documentationUrl }
              : {}),
            ...(discovery.supportedCurrencies !== undefined
              ? { supportedCurrencies: discovery.supportedCurrencies }
              : {}),
            ...(discovery.supportedLocales !== undefined
              ? { supportedLocales: discovery.supportedLocales }
              : {}),
            ...(discovery.interventionTypes !== undefined
              ? { interventionTypes: discovery.interventionTypes }
              : {}),
          },
        }
      : {}),
  };
}

export function validateAcpCheckoutMapping(
  acp: EnabledAcpConfig,
  resources: readonly CommerceResource[],
): void {
  validateOperationMapping(ACP_MAPPING, acp.checkout.operations, resources);
}
