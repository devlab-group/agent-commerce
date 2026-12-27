// Validate UCP settings and map operations to gateway resources
import { CommerceError, type CommerceResource, isCommerceError } from '../../core';
import { isRecord } from '../../core/is-record';
import {
  UCP_DEFAULT_RETENTION_HOURS,
  UCP_MIN_RETENTION_HOURS,
  UCP_OPERATIONS,
} from '../../protocols/ucp/constants';
import { createPlatformCheck } from '../../protocols/ucp/platforms';
import { buildUcpProfile } from '../../protocols/ucp/profile';
import { setsPlatformIdentity } from '../../protocols/ucp/requests';
import {
  configInvalid,
  normalizeOperations,
  type OperationMapping,
  validateOperationMapping,
} from './operations';
import type { RawConfig } from './raw';
import type { UcpProtocolConfig } from './types';
import { toBoolean, toNumber } from './values';

// Use this mount when UCP is enabled without an explicit `mountPath`
const DEFAULT_UCP_MOUNT_PATH = '/ucp';

const UCP_MAPPING: OperationMapping = {
  protocol: 'ucp',
  at: 'protocols.ucp.operations',
  noun: 'UCP operation',
  operations: Object.fromEntries(
    Object.entries(UCP_OPERATIONS).map(([operation, { input }]) => [
      operation,
      { always: input, optional: operation === 'getOrder' },
    ]),
  ),
  idKey: 'id',
};

/** Normalize `protocols.ucp` or return `undefined` when UCP is disabled */
export function normalizeUcp(
  raw: RawConfig['protocols']['ucp'],
  publicBaseUrl: string,
): UcpProtocolConfig | undefined {
  if (raw === undefined || !toBoolean(raw.enabled, 'protocols.ucp.enabled')) return undefined;
  const { platforms = [], paymentHandlers, discount, fulfillment, signingKeys } = raw;
  if (platforms.length === 0) {
    throw configInvalid(
      'protocols.ucp.platforms',
      'protocols.ucp.platforms needs at least one platform when UCP is enabled - the gateway refuses every platform it does not list',
    );
  }
  if (paymentHandlers === undefined) {
    throw configInvalid(
      'protocols.ucp.paymentHandlers',
      'protocols.ucp.paymentHandlers is required when UCP is enabled - it tells platforms how the merchant takes payment',
    );
  }
  const operations = normalizeOperations(
    UCP_MAPPING,
    raw.operations,
  ) as UcpProtocolConfig['operations'];
  const ucp: UcpProtocolConfig = {
    enabled: true,
    mountPath: raw.mountPath ?? DEFAULT_UCP_MOUNT_PATH,
    platforms,
    operations,
    paymentHandlers,
    ...(discount !== undefined ? { discount: toBoolean(discount, 'protocols.ucp.discount') } : {}),
    ...(fulfillment !== undefined
      ? {
          fulfillment: isRecord(fulfillment)
            ? fulfillment
            : toBoolean(fulfillment, 'protocols.ucp.fulfillment'),
        }
      : {}),
    ...(signingKeys !== undefined ? { signingKeys } : {}),
    idempotency: {
      retentionHours: toNumber(
        raw.idempotency?.retentionHours ?? UCP_DEFAULT_RETENTION_HOURS,
        'protocols.ucp.idempotency.retentionHours',
        { min: UCP_MIN_RETENTION_HOURS },
      ),
    },
  };

  // The gateway can start even if UCP fails. Run the adapter's profile and
  // platform checks now so invalid settings fail config loading.
  try {
    buildUcpProfile({ ...ucp, publicBaseUrl, orders: operations.getOrder !== undefined });
    createPlatformCheck(platforms, publicBaseUrl);
  } catch (error) {
    throw withConfigPath(error);
  }
  return ucp;
}

// Translate adapter option names to the config paths operators can edit
function withConfigPath(error: unknown): unknown {
  if (!isCommerceError(error)) return error;
  const option = String(error.details?.['path']);
  const path =
    option === 'publicBaseUrl'
      ? 'merchant.publicBaseUrl'
      : option === 'orders'
        ? 'protocols.ucp.signingKeys'
        : option.startsWith('$')
          ? 'protocols.ucp'
          : `protocols.ucp.${option}`;
  return new CommerceError(error.code, `${path}: ${error.message}`, { details: { path } });
}

export function validateUcpMapping(
  { operations }: UcpProtocolConfig,
  resources: readonly CommerceResource[],
): void {
  validateOperationMapping(UCP_MAPPING, operations, resources);
  for (const [operation, resourceId] of Object.entries(operations)) {
    const resource = resources.find(({ id }) => id === resourceId);
    if (resource !== undefined && setsPlatformIdentity(resource)) {
      throw configInvalid(
        `resources.${resourceId}.backend.headers`,
        `Resource "${resourceId}" implements UCP operation "${operation}" and must not set UCP-Agent or Agent-Platform-Profile - the gateway fills them in with the platform that called`,
        { resourceId },
      );
    }
  }
}
