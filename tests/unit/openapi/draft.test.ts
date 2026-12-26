import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { parseConfig } from '../../../src/config/schema';
import {
  buildResourceDrafts,
  type ImportPolicy,
  type ImportResult,
  type LoadedOpenApiDocument,
  loadOpenApiDocument,
  renderResourcesYaml,
} from '../../../src/openapi';
import { validRawConfig } from '../config/fixtures';

const fixture = (name: string): string =>
  join(fileURLToPath(new URL('./fixtures/', import.meta.url)), name);

let loaded: LoadedOpenApiDocument;
let result: ImportResult;

beforeAll(async () => {
  loaded = await loadOpenApiDocument(fixture('responses-3.1.yaml'));
  result = buildResourceDrafts(loaded);
});

const draft = (id: string) => result.drafts.find((entry) => entry.id === id);
const diagnostics = (id: string) => result.diagnostics.filter((d) => d.operation === id);
const resource = (id: string) => draft(id)?.resource as Record<string, unknown>;

describe('buildResourceDrafts', () => {
  it('takes the 200 JSON response as the output schema', () => {
    expect(resource('getOrder')['output']).toEqual({
      type: 'object',
      properties: { id: { type: 'string' }, total: { type: 'number' } },
      required: ['id'],
      additionalProperties: false,
    });
  });

  it('warns when several 2xx responses carry a body, naming the one it used', () => {
    const warning = diagnostics('getOrder').find((d) => d.code === 'multiple-success-responses');
    expect(warning?.message).toContain('used 200');
  });

  it('falls back to 201 and accepts a vendor +json response', () => {
    expect(resource('createOrder')['output']).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      additionalProperties: false,
    });
  });

  it('omits output for a 204 response', () => {
    expect(resource('cancelOrder')).not.toHaveProperty('output');
  });

  it('omits output when the success response is not JSON', () => {
    expect(resource('ping')).not.toHaveProperty('output');
  });

  it('dereferences OpenAPI 3.2 response and media-type objects', async () => {
    const referenced = buildResourceDrafts(
      await loadOpenApiDocument(fixture('referenced-media-3.2.yaml')),
    );

    expect(referenced.drafts[0]?.resource['output']).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      additionalProperties: false,
    });
  });

  it('warns when the selected JSON response has no schema', () => {
    const withoutSchema = buildResourceDrafts({
      version: '3.1',
      sourcePath: '/tmp/no-schema.yaml',
      document: {
        openapi: '3.1.0',
        info: { title: 'No output schema', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          '/status': {
            get: {
              operationId: 'status',
              responses: {
                '200': { description: 'ok', content: { 'application/json': {} } },
              },
            },
          },
        },
      },
    });

    expect(withoutSchema.drafts[0]?.resource).not.toHaveProperty('output');
    expect(withoutSchema.diagnostics.map(({ code }) => code)).toContain('missing-output-schema');
  });

  it('omits an output schema it cannot represent, and keeps the operation', () => {
    expect(draft('union')).toBeDefined();
    expect(resource('union')).not.toHaveProperty('output');
    expect(diagnostics('union').map((d) => d.code)).toContain('unsupported-output-schema');
  });

  it('reports dropped constraints from input and output together', () => {
    const warning = diagnostics('getOrder').find((d) => d.code === 'unenforced-schema-constraints');
    expect(warning?.message).toContain('minimum');
  });

  it('warns about backend authentication without importing any credential', () => {
    const warning = diagnostics('getOrder').find(
      (d) => d.code === 'backend-authentication-required',
    );
    expect(warning?.message).toContain('credentials were not imported');
    // The API key scheme names an X-Api-Key header; it must not become input
    expect(JSON.stringify(resource('getOrder'))).not.toContain('X-Api-Key');
    expect(JSON.stringify(resource('getOrder'))).not.toContain('apiKey');
  });

  it('does not warn for an operation that opts out of security', () => {
    expect(diagnostics('createOrder').map((d) => d.code)).not.toContain(
      'backend-authentication-required',
    );
    // `security: [{}]` means optional, not required
    expect(diagnostics('ping').map((d) => d.code)).not.toContain('backend-authentication-required');
  });

  it('never infers pricing, exposure or payments', () => {
    for (const entry of result.drafts) {
      expect(entry.resource).not.toHaveProperty('pricing');
      expect(entry.resource).not.toHaveProperty('expose');
      expect(entry.resource).not.toHaveProperty('payments');
      expect(entry.review.join(' ')).toContain('REVIEW');
    }
  });

  it('writes policy only when the operator supplied it', () => {
    const withPolicy = buildResourceDrafts(loaded, {
      policy: { pricing: { type: 'free' }, expose: ['http', 'mcp'] },
    });
    const order = withPolicy.drafts.find((entry) => entry.id === 'getOrder');
    expect(order?.resource['pricing']).toEqual({ type: 'free' });
    expect(order?.resource['expose']).toEqual(['http', 'mcp']);
    expect(order?.review.join(' ')).not.toContain('REVIEW');

    // --free alone still leaves exposure to decide
    const pricingOnly = buildResourceDrafts(loaded, { policy: { pricing: { type: 'free' } } });
    expect(pricingOnly.drafts[0]?.review.join(' ')).toContain('REVIEW');
  });

  it('sends a vendor +json body with its own Content-Type', async () => {
    const shapes = buildResourceDrafts(
      await loadOpenApiDocument(fixture('request-shapes-3.1.yaml')),
      {
        include: { operationIds: ['createReport'] },
      },
    );
    expect(shapes.drafts[0]?.resource['backend']).toMatchObject({
      headers: { 'Content-Type': 'application/vnd.acme.report+json' },
      inputBindings: { body: 'body' },
    });
  });

  it('ignores vendor extensions instead of letting them alter the resource', () => {
    expect(JSON.stringify(resource('getOrder'))).not.toContain('x-internal-cost');
  });

  it('filters by operation id and reports one that matched nothing', () => {
    const filtered = buildResourceDrafts(loaded, {
      include: { operationIds: ['getOrder', 'nope'] },
    });
    expect(filtered.drafts.map((entry) => entry.id)).toEqual(['getOrder']);
    expect(filtered.unmatchedOperationIds).toEqual(['nope']);
  });

  it('keeps discovery warnings about unselected operations out of a filtered result', async () => {
    const petstore = await loadOpenApiDocument(fixture('petstore-3.0.yaml'));
    const all = buildResourceDrafts(petstore);
    expect(all.diagnostics.map((d) => d.code)).toContain('unsupported-method');
    const filtered = buildResourceDrafts(petstore, { include: { operationIds: ['listPets'] } });
    expect(filtered.diagnostics.map((d) => d.code)).not.toContain('unsupported-method');
  });

  it('filters by tag, OR-ing several', () => {
    const filtered = buildResourceDrafts(loaded, { include: { tags: ['read', 'write'] } });
    expect(filtered.drafts.map((entry) => entry.id)).toEqual(['getOrder', 'cancelOrder']);
  });
});

describe('renderResourcesYaml', () => {
  it('is byte-identical across runs of the same document', async () => {
    const again = buildResourceDrafts(await loadOpenApiDocument(fixture('responses-3.1.yaml')));
    expect(renderResourcesYaml(again)).toBe(renderResourcesYaml(result));
  });

  it('names only the source file, whichever separator its path uses', () => {
    const yaml = renderResourcesYaml({ ...result, sourcePath: 'C:\\specs\\shop.yaml' });
    expect(yaml).toContain('# Source: shop.yaml (OpenAPI');
  });

  it('writes a reviewable fragment with the review comments above each resource', () => {
    const yaml = renderResourcesYaml(result);
    expect(yaml).toContain('# Generated by agent-commerce import openapi');
    expect(yaml).toContain('resources:');
    const commentIndex = yaml.indexOf('REVIEW: pricing and exposure are not inferred');
    expect(commentIndex).toBeGreaterThan(-1);
    expect(commentIndex).toBeLessThan(yaml.indexOf('getOrder:'));
    expect(yaml).toContain('#   pricing: { type: free }');
    expect(yaml).toContain('#   expose: [http]           # http | mcp | a2a | acp');
    // Fixed pricing without payments fails config validation
    expect(yaml).toContain('with payments: [x402]');
    expect(yaml).toContain('backend authentication');
  });

  it('produces a fragment that loads once pricing and exposure are chosen', () => {
    const load = (policy?: ImportPolicy) => {
      const raw = validRawConfig();
      const fragment = parseYaml(
        renderResourcesYaml(buildResourceDrafts(loaded, policy ? { policy } : {})),
      ) as { resources: Record<string, unknown> };
      raw['resources'] = fragment.resources;
      return parseConfig(raw, {});
    };

    // Deliberately incomplete: nothing loads until a human chooses the policy
    expect(() => load()).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));

    const config = load({ pricing: { type: 'free' }, expose: ['http'] });
    expect(config.resources.map((r) => r.id)).toEqual(result.drafts.map((d) => d.id));
    const order = config.resources.find((r) => r.id === 'getOrder');
    expect(order?.handler.url).toBe('https://api.example.com/orders/{orderId}');
    expect(order?.handler.inputBindings).toEqual({ path: 'path' });
  });

  it('shows the source API operation above each resource, with or without operationId and policy', async () => {
    const petstore = buildResourceDrafts(await loadOpenApiDocument(fixture('petstore-3.0.yaml')), {
      policy: { pricing: { type: 'free' }, expose: ['http'] },
    });
    const yaml = renderResourcesYaml(petstore);

    expect(yaml).toContain('# Operation: GET /pets (operationId: listPets)\n  listPets:');
    expect(yaml).toContain('# Operation: POST /pets\n  post_pets:');
    expect(yaml).toContain('# Operation: GET /pets/{petId} (operationId: getPet)\n  getPet:');
    expect(yaml).not.toContain('REVIEW:');

    // Normalized operationId still names the original OpenAPI operationId
    const minimal = buildResourceDrafts(await loadOpenApiDocument(fixture('minimal-3.1.json')));
    expect(renderResourcesYaml(minimal)).toContain(
      '# Operation: GET /things (operationId: list things!)',
    );
  });

  it('places each warning beside the resource it concerns without duplicating auth guidance', async () => {
    const yaml = renderResourcesYaml(result);

    // getOrder warnings sit directly above getOrder, not above createOrder
    const getOrderSection = yaml.slice(yaml.indexOf('resources:'), yaml.indexOf('  getOrder:'));
    expect(getOrderSection).toContain('# Operation: GET /orders/{orderId} (operationId: getOrder)');
    expect(getOrderSection).toContain(
      '# Warning: responses 200, 201 all carry a JSON body; used 200',
    );
    expect(getOrderSection).toContain(
      '# Warning: dropped minimum - this gateway validates structure only',
    );
    expect(getOrderSection.match(/backend authentication/g)).toHaveLength(1);

    // createOrder has no warnings
    const createOrderSection = yaml.slice(
      yaml.indexOf('  getOrder:'),
      yaml.indexOf('  createOrder:'),
    );
    expect(createOrderSection).not.toContain('# Warning:');

    // union carries its omitted-output warning directly above union
    const unionSection = yaml.slice(yaml.indexOf('  ping:'), yaml.indexOf('  union:'));
    expect(unionSection).toContain('# Operation: GET /unions (operationId: union)');
    expect(unionSection).toContain('# Warning: omitted the output schema');

    // Discovery-stage warnings (server variable defaults) also sit beside their resource
    const vars = buildResourceDrafts(await loadOpenApiDocument(fixture('variables-3.2.yaml')));
    const varsYaml = renderResourcesYaml(vars);
    const healthSection = varsYaml.slice(
      varsYaml.indexOf('  createReport:'),
      varsYaml.indexOf('  health:'),
    );
    expect(healthSection).toContain('# Warning: Server URL for GET /health uses declared defaults');
  });

  it('lists every skipped operation and its reason in the header, and omits the section when none were skipped', async () => {
    // responses-3.1.yaml skips nothing
    expect(renderResourcesYaml(result)).not.toContain('Skipped operations');

    // Warning-severity skipped method (HEAD)
    const petstore = buildResourceDrafts(await loadOpenApiDocument(fixture('petstore-3.0.yaml')));
    const petstoreYaml = renderResourcesYaml(petstore);
    expect(petstoreYaml).toContain('# Skipped operations (1):');
    expect(petstoreYaml).toContain(
      '#   - HEAD /pets/{petId}: only GET, POST, PUT, PATCH and DELETE are supported',
    );

    // Error-severity skips, invalid path keys, and suppression of warnings from skipped operations
    const mixed = buildResourceDrafts({
      version: '3.1',
      sourcePath: '/tmp/mixed.yaml',
      document: {
        openapi: '3.1.0',
        info: { title: 'Mixed', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          'not-leading-slash': { get: { operationId: 'badPath' } },
          '/ok': {
            get: {
              operationId: 'ok',
              responses: { '200': { description: 'ok' } },
            },
          },
          '/broken': {
            post: {
              operationId: 'broken',
              parameters: [
                { name: 'X-Optional', in: 'header', schema: { type: 'string' } },
                { name: 'X-Required', in: 'header', required: true, schema: { type: 'string' } },
              ],
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      },
    });
    const mixedYaml = renderResourcesYaml(mixed);
    expect(mixedYaml).toContain('# Skipped operations (2):');
    expect(mixedYaml).toContain('#   - "not-leading-slash": a Paths key must start with "/"');
    expect(mixedYaml).toContain('#   - POST /broken: header parameter "X-Required" is required');
    // Warnings on the skipped operation itself do not leak as orphaned warnings
    expect(mixedYaml).not.toContain('X-Optional');
    expect(mixedYaml).not.toContain('# Warnings (');
    expect(parseYaml(mixedYaml)).toMatchObject({
      resources: { ok: expect.any(Object) },
    });
  });

  it('produces identical output across runs with skipped operations and sorted dropped constraints', () => {
    const doc = {
      version: '3.1' as const,
      sourcePath: '/tmp/deterministic.yaml',
      document: {
        openapi: '3.1.0',
        info: { title: 'Deterministic', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          '/items': {
            post: {
              operationId: 'createItem',
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        name: { type: 'string', pattern: '^[a-z]+$', minLength: 2 },
                        count: { type: 'integer', minimum: 1, maximum: 10 },
                      },
                    },
                  },
                },
              },
              responses: { '200': { description: 'ok' } },
            },
            head: { responses: { '200': { description: 'ok' } } },
          },
        },
      },
    };
    const first = renderResourcesYaml(buildResourceDrafts(doc));
    const second = renderResourcesYaml(buildResourceDrafts(doc));
    expect(first).toBe(second);
    expect(first).toContain('dropped maximum, minLength, minimum, pattern');
  });

  it('sanitizes newlines in OpenAPI-derived strings so comments cannot inject YAML keys', () => {
    const adversarial = buildResourceDrafts({
      version: '3.1',
      sourcePath: '/tmp/evil.yaml',
      document: {
        openapi: '3.1.0',
        info: { title: 'Adversarial', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          'bad\n  injected: true': { get: { operationId: 'bad' } },
          '/safe': {
            get: {
              operationId: 'safe\n  pricing:\n    type: free',
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      },
    });
    const yaml = renderResourcesYaml(adversarial);
    const parsed = parseYaml(yaml) as {
      injected?: unknown;
      resources: Record<string, Record<string, unknown>>;
    };
    expect(parsed.injected).toBeUndefined();
    expect(Object.keys(parsed.resources)).toEqual(['safe_pricing_type_free']);
    expect(parsed.resources['safe_pricing_type_free']).not.toHaveProperty('pricing');
    expect(yaml).toContain('#   - "bad   injected: true": a Paths key must start with "/"');
  });

  it('renders document-level warnings that are not tied to a resource or skipped operation', () => {
    const yaml = renderResourcesYaml({
      ...result,
      diagnostics: [
        ...result.diagnostics,
        { severity: 'warning', code: 'doc-note', message: 'Document-level note' },
      ],
    });
    expect(yaml).toContain('# Warnings (1):\n#   - Document-level note');
  });
});
