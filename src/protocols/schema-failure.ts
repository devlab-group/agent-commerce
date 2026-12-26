import type { ValidateFunction } from 'ajv';

/**
 * Details an adapter can use in a protocol error. Leave out Ajv's messages
 * and schema paths because they describe the adapter's compiled schema.
 */
export interface SchemaFailure {
  /** The failed JSON Schema keyword or a fallback code */
  readonly code: string;
  /** Path to the invalid field, such as `$.buyer.email`. Omitted for root errors */
  readonly path?: string;
}

/**
 * Read the first error from the last call to `validate` and convert Ajv's
 * JSON Pointer to the `$.a.b[0]` format used by ACP and UCP. For `required`
 * and `additionalProperties`, Ajv points to the parent object. Append the
 * missing or unexpected key so the path identifies the field.
 */
export function firstFailure(validate: ValidateFunction): SchemaFailure {
  const error = validate.errors?.[0];
  if (error === undefined) return { code: 'invalid' };

  const segments = error.instancePath
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'));

  const params = error.params as { missingProperty?: unknown; additionalProperty?: unknown };
  const key = params.missingProperty ?? params.additionalProperty;
  if (typeof key === 'string') segments.push(key);

  if (segments.length === 0) return { code: error.keyword };
  const path = segments.reduce(
    (joined, segment) => (/^\d+$/.test(segment) ? `${joined}[${segment}]` : `${joined}.${segment}`),
    '$',
  );
  return { code: error.keyword, path };
}
