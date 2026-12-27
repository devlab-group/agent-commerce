// Shared validation for ACP and UCP operation mappings
import { CommerceError, type CommerceResource } from '../../core';
import { isRecord } from '../../core/is-record';

export interface OperationInput {
  /** Top-level keys present in every call to the mapped resource */
  readonly always: readonly string[];
  /** Top-level keys the adapter forwards only when the caller supplies them */
  readonly sometimes?: readonly string[];
  /** Whether the operation can be omitted from the mapping */
  readonly optional?: boolean;
}

/** Operations and resource inputs for one checkout protocol */
export interface OperationMapping {
  readonly protocol: 'acp' | 'ucp';
  /** Path to the operations block in the config */
  readonly at: string;
  /** Singular operation name for error messages */
  readonly noun: string;
  readonly operations: Readonly<Record<string, OperationInput>>;
  /** Field in `path` that holds the ID from the request URL */
  readonly idKey: string;
}

export function configInvalid(
  path: string,
  message: string,
  extra: Record<string, unknown> = {},
): CommerceError {
  return new CommerceError('CONFIG_INVALID', message, { details: { path, ...extra } });
}

/**
 * Require all five checkout operations because discovery advertises checkout
 * as a single service. Each operation needs its own resource since the HTTP
 * method, input and success status can differ.
 */
export function normalizeOperations(
  { protocol, at, noun, operations }: OperationMapping,
  configured: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  const label = protocol.toUpperCase();
  for (const key of Object.keys(configured)) {
    if (!Object.hasOwn(operations, key)) {
      throw configInvalid(
        `${at}.${key}`,
        `${at} names unknown ${noun} "${key}". Supported: ${Object.keys(operations).join(', ')}.`,
      );
    }
  }

  const mapped: Record<string, string> = {};
  const claimedBy = new Map<string, string>();
  for (const [operation, { optional }] of Object.entries(operations)) {
    const path = `${at}.${operation}`;
    const resourceId = configured[operation];
    if (resourceId === undefined) {
      if (optional === true) continue;
      throw configInvalid(
        path,
        `${path} is required when ${label} is enabled - all five checkout operations must be mapped, since ${label} discovery advertises the checkout service as a whole`,
      );
    }
    const claimed = claimedBy.get(resourceId);
    if (claimed !== undefined) {
      throw configInvalid(
        path,
        `${path} maps resource "${resourceId}", which is already mapped to "${claimed}" - each ${noun} needs its own resource`,
        { resourceId },
      );
    }
    claimedBy.set(resourceId, operation);
    mapped[operation] = resourceId;
  }
  return mapped;
}

/**
 * Check that each mapped resource exists, is free to call through the
 * protocol and declares input keys compatible with the operation
 */
export function validateOperationMapping(
  mapping: OperationMapping,
  mapped: Readonly<Record<string, string>>,
  resources: readonly CommerceResource[],
): void {
  const { protocol, at } = mapping;
  const label = protocol.toUpperCase();
  const byId = new Map(resources.map((resource) => [resource.id, resource]));

  for (const [operation, resourceId] of Object.entries(mapped)) {
    const path = `${at}.${operation}`;
    const resource = byId.get(resourceId);
    if (resource === undefined) {
      throw configInvalid(
        path,
        `${path} maps resource "${resourceId}", which is not defined under "resources"`,
        { resourceId },
      );
    }
    // The `ProtocolName` union includes `ucp` only in programs that import `./ucp`
    if (!(resource.exposedVia as readonly string[]).includes(protocol)) {
      throw configInvalid(
        path,
        `Resource "${resourceId}" implements ${label} operation "${operation}" but does not list "${protocol}" in its expose - the mapping says which resource serves the operation, expose says ${label} may invoke it, and both are required`,
        { resourceId },
      );
    }
    // The merchant handles checkout payments. Neither protocol can return
    // the gateway's payment challenge, so the resource must be free.
    if (resource.pricing.type !== 'free' || resource.paymentMethods.length > 0) {
      throw configInvalid(
        path,
        `Resource "${resourceId}" implements ${label} operation "${operation}" and must use pricing.type "free" with no "payments" - ${label} checkout carries the merchant's own purchase payment, so the gateway does not also charge for the invocation`,
        { resourceId },
      );
    }
    validateOperationInput(mapping, operation, resource);
  }
}

// Catch schema mismatches at load time before they cause INPUT_INVALID.
// The schema must allow every key the adapter can send and require only
// those it always sends. For example, ACP cancellation can omit `body`,
// but needs it when the caller supplies `intent_trace`.
//
// Check `path` and `body` too. Normalization sets `additionalProperties` to
// false by default at every level, so `body: { type: object }` rejects
// every field in a checkout document.
function validateOperationInput(
  { protocol, at, operations, idKey }: OperationMapping,
  operation: string,
  resource: CommerceResource,
): void {
  const schema = resource.inputSchema;
  if (schema === undefined) return;
  const label = protocol.toUpperCase();
  const refuse = (problem: string) =>
    configInvalid(
      `${at}.${operation}`,
      `Resource "${resource.id}" implements ${label} operation "${operation}" but ${problem}`,
      { resourceId: resource.id },
    );
  const { always = [], sometimes = [] } = operations[operation] ?? {};
  const sent = [...always, ...sometimes];

  const topLevel = closedObjectProperties(schema);
  if (topLevel !== undefined) {
    for (const key of sent) {
      if (!Object.hasOwn(topLevel, key)) {
        const when = always.includes(key) ? 'always sends' : 'sends when the caller supplies it';
        throw refuse(
          `its input schema sets additionalProperties: false without declaring "${key}", which the adapter ${when} for this operation`,
        );
      }
    }
  }

  const declared = isRecord(schema['properties']) ? schema['properties'] : {};
  const pathKeys = closedObjectProperties(declared['path']);
  if (sent.includes('path') && pathKeys !== undefined && !Object.hasOwn(pathKeys, idKey)) {
    throw refuse(
      `its "path" schema sets additionalProperties: false without declaring "${idKey}", which the adapter always sends inside "path"`,
    );
  }
  const bodyKeys = closedObjectProperties(declared['body']);
  if (sent.includes('body') && bodyKeys !== undefined && Object.keys(bodyKeys).length === 0) {
    throw refuse(
      `its "body" schema accepts no keys, so it refuses every ${label} document. Config load closes an object schema that omits additionalProperties: declare body as { type: object, additionalProperties: true }`,
    );
  }

  const required = schema['required'];
  if (Array.isArray(required)) {
    for (const entry of required) {
      if (typeof entry === 'string' && !always.includes(entry)) {
        throw refuse(
          `its input schema requires "${entry}", which that operation does not always supply (it always sends: ${always.join(', ')})`,
        );
      }
    }
  }
}

// Only a closed object schema restricts input to its declared properties
function closedObjectProperties(schema: unknown): Record<string, unknown> | undefined {
  if (!isRecord(schema) || schema['additionalProperties'] !== false) return undefined;
  return isRecord(schema['properties']) ? schema['properties'] : {};
}
