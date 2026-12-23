/**
 * Maps a canonical `CommerceResource` to an MCP `Tool`: the tool name is the
 * resource id, the description carries a price notice for a paid resource,
 * and the input schema is the canonical JSON Schema plus the reserved
 * `_payment` and `_authorization` properties the resource accepts
 */

import type { JSONObject, Tool } from '@modelcontextprotocol/server';
import {
  AUTHORIZATION_INPUT_FIELD,
  type CommerceResource,
  PAYMENT_INPUT_FIELD,
  type PaymentMethodName,
} from '../../core';
import { publishedInputSchema } from '../../core/execution/schema-example';
import { carrierOf } from '../../payments/carriers';
import { MCP_TOOL_NAME_PATTERN } from './constants';

export function isValidToolName(id: string): boolean {
  return MCP_TOOL_NAME_PATTERN.test(id);
}

function isPaidResource(resource: CommerceResource): boolean {
  return resource.pricing.type !== 'free';
}

/** Describe the listed rails' `_meta` fields and the shared `_payment` argument */
export function proofInstructions(methods: readonly PaymentMethodName[]): string {
  const field = `the "${PAYMENT_INPUT_FIELD}" argument`;
  const metaOf = (method: PaymentMethodName | undefined) => {
    const key = carrierOf(method)?.mcp.proofMetaKey;
    return key !== undefined ? `_meta["${key}"]` : undefined;
  };
  if (methods.length > 1) {
    const carriers = methods.map((method) => `${method} in ${metaOf(method) ?? field}`);
    return `one payment proof, ${carriers.join(' or ')}, or either in ${field}`;
  }
  const [method] = methods;
  const meta = metaOf(method);
  const rail = method !== undefined ? `an ${method}` : 'a';
  return `${rail} payment proof in ${meta !== undefined ? `${meta} or ${field}` : field}`;
}

function paymentProofNote(resource: CommerceResource): string {
  return `Requires ${proofInstructions(resource.paymentMethods)}, built from the payment-required response.`;
}

// Tell callers to omit `_payment` when a wrapper supplies `_meta`
const OMIT_NOTE = 'Omit it when the client sends the proof in _meta.';

/**
 * Describe the proof formats that the resource's `_payment` argument accepts
 */
function paymentInputFieldDescription(resource: CommerceResource): string {
  const descriptions = resource.paymentMethods.flatMap(
    (method) => carrierOf(method)?.mcp.proofDescription ?? [],
  );
  return descriptions.length > 0
    ? `${descriptions.join(' Or: ')} ${OMIT_NOTE}`
    : 'Payment proof returned from a previous payment-required response.';
}

// The authorization methods the resource requires, empty when it requires none
function requiredAuthorization(resource: CommerceResource): readonly string[] {
  return resource.authorization?.required ?? [];
}

function authorizationNote(resource: CommerceResource): string {
  const methods = requiredAuthorization(resource);
  return methods.length > 0
    ? ` Also requires ${methods.join(' and ')} authorization in the "${AUTHORIZATION_INPUT_FIELD}" input field.`
    : '';
}

/**
 * Tool description. A paid resource gets a price notice appended, so an agent
 * sees the cost before calling, not only in the input schema.
 */
export function buildToolDescription(resource: CommerceResource): string {
  const base = resource.description ?? resource.name;
  switch (resource.pricing.type) {
    case 'free':
      return base;
    case 'fixed': {
      const { amount, currency } = resource.pricing;
      return `${base} Costs ${amount} ${currency} per call. ${paymentProofNote(resource)}${authorizationNote(resource)}`;
    }
    case 'dynamic':
      return `${base} Requires payment (amount determined at request time). ${paymentProofNote(resource)}${authorizationNote(resource)}`;
  }
}

/**
 * Builds the MCP `Tool.inputSchema` from the canonical `CommerceResource.inputSchema`.
 *
 * Every keyword is carried through except that `type` is forced to the
 * `'object'` MCP requires, `properties` keeps only object-valued entries and
 * `required` only strings. A paid resource gains the optional `_payment`
 * string property, and a resource requiring authorization the optional
 * `_authorization` object. Both are declared because a resource's input schema
 * is closed by default, and a client that validates arguments against it
 * would otherwise refuse to send them.
 */
export function buildInputSchema(resource: CommerceResource): Tool['inputSchema'] {
  const schema = publishedInputSchema(resource.inputSchema);
  const properties = { ...schema.properties } as Record<string, JSONObject>;

  // Both overwrite a resource-declared property of the same name; config
  // rejects that collision at load time
  if (isPaidResource(resource)) {
    properties[PAYMENT_INPUT_FIELD] = {
      type: 'string',
      description: paymentInputFieldDescription(resource),
    };
  }
  const methods = requiredAuthorization(resource);
  if (methods.length > 0) {
    properties[AUTHORIZATION_INPUT_FIELD] = {
      type: 'object',
      description:
        'Authorization this resource requires in addition to payment: the method and its serialized proof.',
      properties: {
        method: { type: 'string', enum: [...methods] },
        payload: { type: 'string', minLength: 1 },
      },
      required: ['method', 'payload'],
    };
  }

  return { ...schema, properties } as Tool['inputSchema'];
}
