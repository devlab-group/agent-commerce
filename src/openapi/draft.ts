/**
 * Operation candidates -> Agent Commerce resource drafts.
 *
 * A draft describes the *API shape* and nothing else. Pricing, exposure and
 * payment methods are commerce policy: an OpenAPI document has no opinion on
 * whether an operation should cost money or be visible to agents, so guessing
 * one would put a merchant's endpoint on an agent network - or give it away
 * free - on the strength of a file that never mentioned either. Without
 * explicit CLI policy the generated file is deliberately incomplete: it will
 * not load until a human fills those fields in.
 */
import { win32 } from 'node:path';
import { Document, type Node, type Pair, type YAMLMap } from 'yaml';
import type { JsonSchema } from '../core/domain/common';
import { isRecord } from '../core/is-record';
import { discoverOperations } from './discover';
import { dereference } from './refs';
import { mapRequest, pickJsonMediaType } from './request';
import { convertSchema } from './schema';
import type {
  ImportDiagnostic,
  LoadedOpenApiDocument,
  OpenApiOperationCandidate,
  OpenApiVersion,
} from './types';

/** Commerce policy the operator supplied explicitly. Never inferred */
export interface ImportPolicy {
  readonly pricing?: Record<string, unknown>;
  readonly expose?: readonly string[];
}

export interface ImportOptions {
  readonly baseUrl?: string;
  readonly policy?: ImportPolicy;
  /** `--operation` / `--tag`. Applied before mapping, so unselected operations produce no noise */
  readonly include?: {
    readonly operationIds?: readonly string[];
    /** Multiple tags are OR-ed */
    readonly tags?: readonly string[];
  };
}

export interface ResourceDraft {
  readonly id: string;
  readonly operationId?: string;
  readonly tags: readonly string[];
  /** `METHOD /path`, for the console summary and draft comments */
  readonly source: string;
  /** YAML-ready, in the field order it will be written in */
  readonly resource: Record<string, unknown>;
  /** Comment lines written above this resource */
  readonly review: readonly string[];
}

export interface ImportResult {
  readonly version: OpenApiVersion;
  readonly sourcePath: string;
  readonly drafts: readonly ResourceDraft[];
  readonly diagnostics: readonly ImportDiagnostic[];
  /** `--operation` values that matched nothing. The CLI exits non-zero on these */
  readonly unmatchedOperationIds: readonly string[];
}

export function buildResourceDrafts(
  loaded: LoadedOpenApiDocument,
  options: ImportOptions = {},
): ImportResult {
  const discovery = discoverOperations(
    loaded,
    options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {},
  );
  const diagnostics: ImportDiagnostic[] = [];
  const drafts: ResourceDraft[] = [];

  const wanted = options.include?.operationIds;
  const wantedTags = options.include?.tags;
  const matched = new Set<string>();
  const selected = new Set<string>();

  for (const candidate of discovery.operations) {
    if (wanted !== undefined && !selects(wanted, candidate)) continue;
    if (wantedTags !== undefined && !candidate.tags.some((tag) => wantedTags.includes(tag))) {
      continue;
    }
    if (wanted !== undefined) {
      for (const id of wanted) if (selects([id], candidate)) matched.add(id);
    }
    selected.add(candidate.resourceId);

    const mapping = mapRequest(loaded, candidate);
    diagnostics.push(...mapping.diagnostics);
    if (!mapping.supported) continue;

    const dropped = new Set(mapping.droppedKeywords);
    const output = selectOutputSchema(loaded.document, candidate, diagnostics, dropped);
    if (dropped.size > 0) {
      diagnostics.push({
        severity: 'warning',
        code: 'unenforced-schema-constraints',
        operation: candidate.resourceId,
        message: `${candidate.resourceId}: dropped ${[...dropped].sort().join(', ')} - this gateway validates structure only, and keeping them would advertise checks it never performs`,
      });
    }

    const review: string[] = [];
    if (declaresSecurity(candidate)) {
      diagnostics.push({
        severity: 'warning',
        code: 'backend-authentication-required',
        operation: candidate.resourceId,
        message: `${candidate.resourceId} declares backend authentication. OpenAPI credentials were not imported. Configure backend.headers with environment placeholders before enabling the resource`,
      });
      review.push(
        'Warning: This operation declares backend authentication. No credential was imported.',
        '  Add it under backend.headers with an ${ENV_VAR} placeholder before enabling.',
      );
    }
    if (options.policy?.pricing === undefined || options.policy.expose === undefined) {
      review.push(
        'REVIEW: pricing and exposure are not inferred from OpenAPI. Add e.g.',
        '  pricing: { type: free }   # or { type: fixed, amount: "0.01", currency: USDC } with payments: [x402]',
        '  expose: [http]           # http | mcp | a2a | acp',
      );
    }

    drafts.push({
      id: candidate.resourceId,
      ...(candidate.operationId !== undefined ? { operationId: candidate.operationId } : {}),
      tags: candidate.tags,
      source: `${candidate.method} ${candidate.path}`,
      resource: {
        name: candidate.name,
        ...(candidate.description !== undefined ? { description: candidate.description } : {}),
        input: mapping.inputSchema,
        ...(output !== undefined ? { output } : {}),
        backend: {
          type: 'http',
          method: candidate.method,
          url: candidate.backendUrl,
          ...(mapping.contentType !== undefined
            ? { headers: { 'Content-Type': mapping.contentType } }
            : {}),
          ...(Object.keys(mapping.inputBindings).length > 0
            ? { inputBindings: mapping.inputBindings }
            : {}),
        },
        // Written only when the operator supplied it (see the file header)
        ...(options.policy?.pricing !== undefined ? { pricing: options.policy.pricing } : {}),
        ...(options.policy?.expose !== undefined ? { expose: [...options.policy.expose] } : {}),
      },
      review,
    });
  }

  return {
    version: loaded.version,
    sourcePath: loaded.sourcePath,
    drafts,
    diagnostics: [
      ...selectDiscoveryDiagnostics(discovery.diagnostics, options.include, selected),
      ...diagnostics,
    ],
    unmatchedOperationIds: (wanted ?? []).filter((id) => !matched.has(id)),
  };
}

// With a selection, a discovery finding counts only for a selected operation
// or one named by `--operation`, so an unrelated one cannot fail `--strict`
function selectDiscoveryDiagnostics(
  found: readonly ImportDiagnostic[],
  include: ImportOptions['include'],
  selected: ReadonlySet<string>,
): readonly ImportDiagnostic[] {
  if (include?.operationIds === undefined && include?.tags === undefined) return found;
  return found.filter(
    ({ operation }) =>
      operation === undefined ||
      selected.has(operation) ||
      include.operationIds?.includes(operation) === true,
  );
}

// `--operation` accepts the OpenAPI operationId or the generated resource id
function selects(ids: readonly string[], candidate: OpenApiOperationCandidate): boolean {
  return (
    ids.includes(candidate.resourceId) ||
    (candidate.operationId !== undefined && ids.includes(candidate.operationId))
  );
}

// `security: []` means "explicitly none" and `[{}]` means optional. Neither needs a credential
function declaresSecurity(candidate: OpenApiOperationCandidate): boolean {
  return candidate.security.some(
    (requirement) =>
      typeof requirement === 'object' &&
      requirement !== null &&
      Object.keys(requirement).length > 0,
  );
}

/**
 * One success response, chosen the same way every run: 200, then 201, then
 * 202, then the remaining explicit 2xx in ascending order. Status-dependent
 * unions are out of scope, so when several 2xx carry materially different
 * schemas the operator is told which one was taken rather than left to
 * discover it from the diff.
 */
function selectOutputSchema(
  document: Record<string, unknown>,
  candidate: OpenApiOperationCandidate,
  diagnostics: ImportDiagnostic[],
  dropped: Set<string>,
): JsonSchema | undefined {
  const responses = candidate.responses;
  if (!isRecord(responses)) return undefined;

  const successes = Object.keys(responses)
    .filter((status) => /^2\d\d$/.test(status))
    .sort((a, b) => rank(a) - rank(b));
  if (successes.length === 0) return undefined;

  const withBody = successes.flatMap((status) => {
    const response = dereference(document, responses[status]);
    if (!isRecord(response.value)) return [];
    const content = response.value['content'];
    if (!isRecord(content)) return [];
    const mediaType = pickJsonMediaType(Object.keys(content));
    if (mediaType === undefined) return [];
    const media = dereference(document, content[mediaType], response.stack).value;
    return isRecord(media) ? [{ status, media }] : [];
  });
  const chosen = withBody[0];
  if (chosen === undefined) return undefined; // 204, or no JSON representation

  const schemaNode = chosen.media['schema'];
  if (schemaNode === undefined) {
    diagnostics.push({
      severity: 'warning',
      code: 'missing-output-schema',
      operation: candidate.resourceId,
      message: `${candidate.resourceId}: response ${chosen.status} has JSON content without a schema; omitted the output schema`,
    });
    return undefined;
  }

  const converted = convertSchema(document, schemaNode);
  if (!converted.supported) {
    // Output schema is descriptive: omitting it costs discovery detail, not
    // request safety, so it never skips the operation
    diagnostics.push({
      severity: 'warning',
      code: 'unsupported-output-schema',
      operation: candidate.resourceId,
      message: `${candidate.resourceId}: omitted the output schema (${converted.reason})`,
    });
    return undefined;
  }
  for (const keyword of converted.dropped) dropped.add(keyword);

  if (withBody.length > 1) {
    diagnostics.push({
      severity: 'warning',
      code: 'multiple-success-responses',
      operation: candidate.resourceId,
      message: `${candidate.resourceId}: responses ${withBody.map(({ status }) => status).join(', ')} all carry a JSON body; used ${chosen.status}`,
    });
  }
  return converted.schema;
}

function rank(status: string): number {
  const preferred = ['200', '201', '202'].indexOf(status);
  return preferred === -1 ? 100 + Number(status) : preferred;
}

// Discovery findings that skip an entry while carrying warning severity so
// `--strict` still treats them as warnings without failing normal imports.
const SKIPPED_WARNING_CODES = new Set(['unsupported-method', 'invalid-path-key']);

// Already rendered with actionable `${ENV_VAR}` instructions in `draft.review`.
const REVIEW_OWNED_WARNING_CODES = new Set(['backend-authentication-required']);

function isSkippedDiagnostic(diagnostic: ImportDiagnostic): boolean {
  return diagnostic.severity === 'error' || SKIPPED_WARNING_CODES.has(diagnostic.code);
}

// Prevent line breaks in OpenAPI-derived strings from breaking out of a YAML comment.
function sanitizeComment(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ');
}

function formatOperationOrigin(draft: ResourceDraft): string {
  const source = sanitizeComment(draft.source);
  return draft.operationId !== undefined
    ? `Operation: ${source} (operationId: ${sanitizeComment(draft.operationId)})`
    : `Operation: ${source}`;
}

function formatResourceWarning(message: string, resourceId: string): string {
  const prefix = `${resourceId}: `;
  const body = message.startsWith(prefix) ? message.slice(prefix.length) : message;
  return `Warning: ${sanitizeComment(body)}`;
}

function formatSkippedEntry(diagnostic: ImportDiagnostic): string {
  const body = diagnostic.message.replace(/^Skipped\s+/, '');
  return `  - ${sanitizeComment(body)}`;
}

/**
 * Renders the drafts as a config fragment: the same `resources:` shape
 * `config.yaml` uses, so a reviewed block can be moved across whole
 */
export function renderResourcesYaml(result: ImportResult): string {
  const resources: Record<string, unknown> = {};
  const importedIds = new Set<string>();
  for (const draft of result.drafts) {
    resources[draft.id] = draft.resource;
    importedIds.add(draft.id);
  }

  const skipped: ImportDiagnostic[] = [];
  const skippedOperations = new Set<string>();
  const warningsByResource = new Map<string, ImportDiagnostic[]>();
  const otherWarnings: ImportDiagnostic[] = [];

  for (const diagnostic of result.diagnostics) {
    if (isSkippedDiagnostic(diagnostic)) {
      skipped.push(diagnostic);
      if (diagnostic.operation !== undefined) skippedOperations.add(diagnostic.operation);
    }
  }
  for (const diagnostic of result.diagnostics) {
    if (isSkippedDiagnostic(diagnostic)) continue;
    if (diagnostic.operation !== undefined && importedIds.has(diagnostic.operation)) {
      if (REVIEW_OWNED_WARNING_CODES.has(diagnostic.code)) continue;
      const list = warningsByResource.get(diagnostic.operation) ?? [];
      list.push(diagnostic);
      warningsByResource.set(diagnostic.operation, list);
      continue;
    }
    if (diagnostic.operation !== undefined && skippedOperations.has(diagnostic.operation)) {
      continue;
    }
    otherWarnings.push(diagnostic);
  }

  const headerLines = [
    ' Generated by agent-commerce import openapi. Review before use.',
    // win32.basename splits on both / and \
    ` Source: ${sanitizeComment(win32.basename(result.sourcePath))} (OpenAPI ${result.version})`,
    ' Merge the resources below into config.yaml once pricing, exposure and',
    ' any backend authentication have been decided.',
  ];
  if (skipped.length > 0) {
    headerLines.push('', ` Skipped operations (${skipped.length}):`);
    for (const entry of skipped) headerLines.push(` ${formatSkippedEntry(entry)}`);
  }
  if (otherWarnings.length > 0) {
    headerLines.push('', ` Warnings (${otherWarnings.length}):`);
    for (const entry of otherWarnings) {
      headerLines.push(`   - ${sanitizeComment(entry.message)}`);
    }
  }

  const doc = new Document({ resources });
  doc.commentBefore = headerLines.join('\n');

  // Comments hang off the key node; a Pair has nowhere to put one. Map items
  // are in insertion order, which is draft order.
  const map = doc.getIn(['resources'], true) as YAMLMap | undefined;
  map?.items.forEach((item, index) => {
    const draft = result.drafts[index];
    const key = (item as Pair<Node, unknown>).key;
    if (draft === undefined || key === null) return;
    const warnings = warningsByResource.get(draft.id) ?? [];
    const lines = [
      formatOperationOrigin(draft),
      ...warnings.map((entry) => formatResourceWarning(entry.message, draft.id)),
      ...draft.review,
    ];
    key.commentBefore = lines.map((line) => ` ${line}`).join('\n');
  });

  // lineWidth 0 disables folding: a wrapped description would otherwise
  // re-flow whenever an unrelated word changed, and the generated file is
  // meant to be reviewed in a diff
  return doc.toString({ lineWidth: 0 });
}
