/**
 * Model-callable Tessera tools for DSH.
 *
 * Default surface (3 tools): `ctx_search`, `ctx_get`, `ctx_resume`.
 * Opt-in admin surface (`adminTools: true`): `ctx_stats`, `ctx_doctor`, `ctx_purge`.
 * `ctx_execute` is never registered (P-04/D10).
 *
 * - Parameter and output schemas stay inside DSH's enforced JSON-schema subset
 *   (`type/oneOf/properties/required/additionalProperties/items/enum/const` plus
 *   annotations) so both native registration and PTC SDK generation accept them.
 * - Raw definitions are not argument-validated by DSH, so every tool validates
 *   its own arguments (types, unknown keys, indices, item/total bounds) and
 *   clamps only documented numeric bounds.
 * - Every tool uses the caller's current session/workspace/principal from the
 *   host execution; model arguments can never select another workspace/session.
 * - `render` is the bounded model-facing text; the canonical `value` is the
 *   structured result PTC programs consume.
 */
import { TesseraError, type ArtifactContent, type Checkpoint, type CheckpointItem, type JsonValue, type SearchHit } from '@agenticos/tessera-core';
import { PLUGIN_VERSION } from './config.js';
import { AdapterError, errorFields, errorMessage } from './errors.js';
import type { AdapterRuntime } from './runtime.js';
import {
  boundInline,
  boundText,
  estimateTokensFromBytes,
  isRecord,
  safeString,
  sliceByCodePoints,
  utf8Bytes,
} from './text.js';
import type { AgentLike, ContentBlockLike, ToolDefinitionLike, ToolExecutionLike } from './types.js';
import { sessionIdOf } from './workspace.js';

// ---------------------------------------------------------------------------
// Public bounds (mirrored in README + tool descriptions)
// ---------------------------------------------------------------------------

export const SEARCH_RENDER_MAX_CHARS = 6_000;
export const SEARCH_DEFAULT_LIMIT = 8;
export const SEARCH_MAX_LIMIT = 20;
export const SEARCH_DEFAULT_SNIPPET_CHARS = 400;
export const SEARCH_MIN_SNIPPET_CHARS = 80;
export const SEARCH_MAX_SNIPPET_CHARS = 1_200;
export const GET_DEFAULT_MAX_CHARS = 4_000;
export const GET_MIN_MAX_CHARS = 500;
export const GET_MAX_MAX_CHARS = 16_000;
export const RESUME_DEFAULT_MAX_CHARS = 6_000;
export const RESUME_MIN_MAX_CHARS = 500;
export const RESUME_MAX_MAX_CHARS = 16_000;
export const RESUME_MAX_ITEMS = 100;
export const RESUME_MAX_TOTAL_CHARS = 16_000;
export const RESUME_MAX_ITEM_CHARS = 2_000;
export const RESUME_MAX_TITLE_CHARS = 200;
export const RESUME_ITEM_ID_MAX_CHARS = 64;
export const RESUME_EVIDENCE_PER_ITEM = 8;
export const RESUME_TOTAL_EVIDENCE = 32;
export const RESUME_EVIDENCE_NOTE_MAX_CHARS = 500;
export const RESUME_LIST_PREVIEW_CHARS = 160;
export const PURGE_MAX_ARTIFACT_IDS = 100;
export const ARTIFACT_ID_MAX_CHARS = 200;
export const QUERY_MAX_CHARS = 2_000;

const CHECKPOINT_KINDS = ['goal', 'decision', 'fact', 'next-step', 'open-question'] as const;

// ---------------------------------------------------------------------------
// Argument validation helpers
// ---------------------------------------------------------------------------

function expectArgs(tool: string, raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new AdapterError('INVALID_ARGUMENT', `${tool}: arguments must be a JSON object`);
  return raw;
}

function rejectUnknownKeys(tool: string, args: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new AdapterError(
      'INVALID_ARGUMENT',
      `${tool}: unknown argument(s) ${unknown.map((key) => JSON.stringify(key)).join(', ')}; allowed: ${allowed.join(', ')}`,
    );
  }
}

function readRequiredString(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  maxChars: number,
  options: { trim?: boolean } = {},
): string {
  const value = args[key];
  if (typeof value !== 'string') {
    throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" is required and must be a string`);
  }
  const text = options.trim === false ? value : value.trim();
  if (text.trim().length === 0) throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" must be a non-empty string`);
  if (text.length > maxChars) {
    throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" is ${text.length} characters; the limit is ${maxChars}`);
  }
  return text;
}

function readOptionalString(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  maxChars: number,
): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" must be a string`);
  const text = value.trim();
  if (text.length === 0) return undefined;
  if (text.length > maxChars) {
    throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" is ${text.length} characters; the limit is ${maxChars}`);
  }
  return text;
}

function readBoundedInt(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  options: { min: number; max: number; fallback: number },
): number {
  const value = args[key];
  if (value === undefined) return options.fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" must be an integer`);
  }
  if (!Number.isSafeInteger(value)) throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" must be a safe integer`);
  return Math.min(options.max, Math.max(options.min, value));
}

function readNonNegativeInt(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  fallback: number,
): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
    throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" must be an integer`);
  }
  if (value < 0) throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" must be a non-negative integer (got ${value})`);
  return value;
}

function readBooleanArg(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  fallback: boolean,
): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" must be a boolean`);
  return value;
}

function readEnumArg<T extends string>(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  values: readonly T[],
  fallback: T,
): T {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" must be one of ${values.map((item) => JSON.stringify(item)).join(', ')}`);
  }
  return value as T;
}

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function readIsoTimestamp(tool: string, args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" must be an ISO-8601 timestamp string`);
  const trimmed = value.trim();
  if (!ISO_TIMESTAMP_PATTERN.test(trimmed) || !Number.isFinite(Date.parse(trimmed))) {
    throw new AdapterError('INVALID_ARGUMENT', `${tool}: "${key}" must be an ISO-8601 timestamp with time and zone (e.g. 2026-12-18T00:00:00Z)`);
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Scope + ledger plumbing
// ---------------------------------------------------------------------------

interface ToolScope {
  readonly workspaceId: string;
  readonly workspaceSource: string;
  readonly sessionId: string;
  readonly principalId: string;
  readonly cwd: string;
  readonly hostId: string | null;
}

function agentOfExec(exec: unknown): AgentLike | undefined {
  try {
    const agent = (exec as { agent?: unknown } | undefined)?.agent;
    return agent !== null && typeof agent === 'object' ? (agent as AgentLike) : undefined;
  } catch {
    return undefined;
  }
}

function resolveToolScope(runtime: AdapterRuntime, exec: ToolExecutionLike): ToolScope {
  const agent = agentOfExec(exec);
  const sessionId = sessionIdOf(agent);
  if (sessionId.length === 0) {
    throw new AdapterError('UNAVAILABLE', 'this tool requires a session context; the tool call has no agent/session');
  }
  const workspace = runtime.resolveWorkspace(agent?.session);
  if (workspace === null) {
    throw new AdapterError(
      'UNAVAILABLE',
      'cannot resolve a workspace for this session: no working directory is recorded; run inside a workspace directory or set workspaceId in the tessera-dsh config',
    );
  }
  return {
    workspaceId: workspace.workspaceId,
    workspaceSource: workspace.source,
    sessionId,
    principalId: runtime.config.principalId,
    cwd: workspace.cwd,
    hostId: workspace.hostId,
  };
}

function isTypedError(error: unknown): error is Error {
  return error instanceof AdapterError || error instanceof TesseraError;
}

function wrapUnexpected(toolName: string, error: unknown): Error {
  if (isTypedError(error)) return error;
  return new AdapterError('INTERNAL', `${toolName}: unexpected failure: ${errorMessage(error)}`);
}

interface ErrorDetailSink {
  (detail: Record<string, unknown>): void;
}

/**
 * Execute one default (ledgered) tool: resolve the explicit scope, run the
 * body, and on failure record a bounded `error` ledger entry + diagnostics
 * before rethrowing a typed error. A ledger write failure never masks the
 * original failure.
 */
async function runDefaultTool<T>(
  runtime: AdapterRuntime,
  toolName: string,
  exec: ToolExecutionLike,
  body: (scope: ToolScope, startedAt: number, setErrorDetail: ErrorDetailSink) => Promise<T>,
): Promise<T> {
  const { diagnostics, config } = runtime;
  const startedAt = Date.now();
  let scope: ToolScope | null = null;
  let extraDetail: Record<string, unknown> = {};
  const setErrorDetail: ErrorDetailSink = (detail) => {
    extraDetail = { ...extraDetail, ...detail };
  };
  try {
    scope = resolveToolScope(runtime, exec);
    const value = await body(scope, startedAt, setErrorDetail);
    diagnostics.inc('toolCalls');
    diagnostics.inc(`tool:${toolName}`);
    diagnostics.record('tool', {
      tool: toolName,
      outcome: 'ok',
      durationMs: Date.now() - startedAt,
    });
    return value;
  } catch (error) {
    const typed = wrapUnexpected(toolName, error);
    const fields = errorFields(typed);
    const errorCode = fields.errorCode ?? 'INTERNAL';
    const durationMs = Date.now() - startedAt;
    diagnostics.inc('toolCalls');
    diagnostics.inc('toolErrors');
    diagnostics.inc(`tool:${toolName}`);
    diagnostics.record('tool', {
      tool: toolName,
      outcome: 'error',
      errorCode,
      durationMs,
      ...(scope === null ? {} : { workspaceId: scope.workspaceId }),
    });
    if (config.ledgerRetrieval && scope !== null) {
      await runtime.recordLedger({
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        principalId: scope.principalId,
        action: 'error',
        outcome: 'error',
        tool: toolName,
        ...(typeof extraDetail.artifactId === 'string' && extraDetail.artifactId.length > 0 ? { artifactId: extraDetail.artifactId } : {}),
        durationMs,
        detail: {
          errorCode,
          retryable: fields.retryable === true,
          ...(fields.errorName === undefined ? {} : { errorName: fields.errorName }),
          ...extraDetail,
        } as JsonValue,
      });
    }
    throw typed;
  }
}

/** Execute one admin tool: diagnostics only (admin reads/writes are not retrieval facts). */
async function runAdminTool<T>(
  runtime: AdapterRuntime,
  toolName: string,
  body: (startedAt: number) => Promise<T>,
): Promise<T> {
  const { diagnostics } = runtime;
  const startedAt = Date.now();
  try {
    const value = await body(startedAt);
    diagnostics.inc('toolCalls');
    diagnostics.inc(`tool:${toolName}`);
    diagnostics.record('tool', { tool: toolName, outcome: 'ok', durationMs: Date.now() - startedAt });
    return value;
  } catch (error) {
    const typed = wrapUnexpected(toolName, error);
    diagnostics.inc('toolCalls');
    diagnostics.inc('toolErrors');
    diagnostics.inc(`tool:${toolName}`);
    diagnostics.record('tool', {
      tool: toolName,
      outcome: 'error',
      errorCode: errorFields(typed).errorCode ?? 'INTERNAL',
      durationMs: Date.now() - startedAt,
    });
    throw typed;
  }
}

// ---------------------------------------------------------------------------
// Schemas: ctx_search
// ---------------------------------------------------------------------------

const SEARCH_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'Words or phrase to search for in captured results in this workspace. Token-prefix matching; wrapped in quotes.',
    },
    limit: {
      type: 'integer',
      description: 'Maximum hits (1-20, default 8; values outside are clamped).',
      default: SEARCH_DEFAULT_LIMIT,
    },
    maxSnippetChars: {
      type: 'integer',
      description: 'Maximum characters per snippet (80-1200, default 400; values outside are clamped).',
      default: SEARCH_DEFAULT_SNIPPET_CHARS,
    },
    scope: {
      type: 'string',
      enum: ['workspace', 'session'],
      description: 'Search all artifacts in this workspace (default) or only captures from this session.',
      default: 'workspace',
    },
  },
  required: ['query'],
  additionalProperties: false,
};

const SEARCH_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    workspaceId: { type: 'string' },
    query: { type: 'string' },
    scope: { type: 'string', enum: ['workspace', 'session'] },
    hitCount: { type: 'integer' },
    truncated: { type: 'boolean' },
    estimatedTokens: { type: 'integer' },
    hits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          artifactId: { type: 'string' },
          snippet: { type: 'string' },
          location: { type: 'string', description: 'Human-readable source location inside the artifact, e.g. blocks[0].' },
          start: { type: 'integer', description: 'Unicode code-point start offset in the source text field.' },
          end: { type: 'integer', description: 'Unicode code-point end offset in the source text field.' },
          tool: { type: 'string' },
          callId: { type: 'string' },
          sessionId: { type: 'string' },
          createdAt: { type: 'string' },
          score: { type: 'number' },
        },
        required: ['artifactId', 'snippet'],
        additionalProperties: false,
      },
    },
  },
  required: ['ok', 'workspaceId', 'query', 'scope', 'hitCount', 'truncated', 'estimatedTokens', 'hits'],
  additionalProperties: false,
};

interface SearchHitValue {
  artifactId: string;
  snippet: string;
  location: string;
  start?: number;
  end?: number;
  tool?: string;
  callId?: string;
  sessionId?: string;
  createdAt?: string;
  score?: number;
}

interface SearchValue {
  ok: true;
  workspaceId: string;
  query: string;
  scope: 'workspace' | 'session';
  hitCount: number;
  truncated: boolean;
  estimatedTokens: number;
  hits: SearchHitValue[];
}

function hitLocation(sourcePath: unknown): string {
  try {
    if (Array.isArray(sourcePath) && sourcePath.length >= 2 && sourcePath[0] === 'blocks' && typeof sourcePath[1] === 'number') {
      return `blocks[${sourcePath[1]}]`;
    }
    if (Array.isArray(sourcePath) && sourcePath.length > 0) return sourcePath.map((part) => String(part)).join('.');
  } catch {
    // fall through
  }
  return 'content';
}

function toSearchHit(hit: SearchHit): SearchHitValue {
  const source = hit.source;
  const out: SearchHitValue = {
    artifactId: safeString(hit.artifactId),
    snippet: safeString(hit.snippet),
    location: hitLocation(hit.sourcePath),
  };
  if (typeof hit.start === 'number' && Number.isFinite(hit.start)) out.start = hit.start;
  if (typeof hit.end === 'number' && Number.isFinite(hit.end)) out.end = hit.end;
  if (typeof source?.name === 'string' && source.name.length > 0) out.tool = source.name;
  if (typeof source?.callId === 'string' && source.callId.length > 0) out.callId = source.callId;
  if (typeof hit.sessionId === 'string' && hit.sessionId.length > 0) out.sessionId = hit.sessionId;
  if (typeof hit.createdAt === 'string' && hit.createdAt.length > 0) out.createdAt = hit.createdAt;
  if (typeof hit.score === 'number' && Number.isFinite(hit.score)) out.score = hit.score;
  return out;
}

function approximateSnippetTokens(snippet: string): number {
  return Math.ceil(Array.from(snippet).length / 4);
}

function renderSearchText(value: SearchValue): string {
  const header = `Tessera search ${JSON.stringify(boundInline(value.query, 120))} in workspace ${boundInline(value.workspaceId, 96)} (scope=${value.scope}): ${value.hitCount} hit(s)${value.truncated ? ' — truncated' : ''}`;
  if (value.hits.length === 0) {
    return `${header}\nNo captured results matched. Try different words, wider scope, or ctx_resume({ action: "load" }) for checkpoints.`;
  }
  const lines: string[] = [header];
  for (let index = 0; index < value.hits.length; index += 1) {
    const hit = value.hits[index];
    if (hit === undefined) continue;
    const meta: string[] = [`artifact=${boundInline(hit.artifactId, 96)}`];
    if (hit.tool !== undefined) meta.push(`tool=${boundInline(hit.tool, 60)}`);
    if (hit.callId !== undefined) meta.push(`call=${boundInline(hit.callId, 80)}`);
    meta.push(`at ${boundInline(hit.location, 80)}`);
    if (hit.start !== undefined || hit.end !== undefined) meta.push(`(code points ${hit.start ?? '?'}..${hit.end ?? '?'})`);
    if (hit.sessionId !== undefined) meta.push(`session=${boundInline(hit.sessionId, 80)}`);
    if (hit.createdAt !== undefined) meta.push(`created=${boundInline(hit.createdAt, 40)}`);
    lines.push(`${index + 1}. ${meta.join(' ')}`);
    lines.push(`   ${hit.snippet.replace(/\n/g, '\n   ')}`);
  }
  const first = value.hits[0];
  if (first !== undefined) {
    lines.push(`Use ctx_get({ artifactId: "${boundInline(first.artifactId, 96)}" }) to read a captured result.`);
  }
  return lines.join('\n');
}

function buildSearchTool(runtime: AdapterRuntime): ToolDefinitionLike {
  return {
    name: 'ctx_search',
    description: 'Search captured tool results stored by Tessera in this workspace (or only this session). Returns bounded snippets plus artifact ids and provenance; use ctx_get to read a full artifact. No tool filter in v1.',
    parameters: SEARCH_PARAMETERS,
    host: 'independent',
    output: {
      schema: SEARCH_OUTPUT_SCHEMA,
      render(_args, rawValue) {
        return [{ type: 'text', text: renderSearchText(rawValue as SearchValue) }];
      },
    },
    async execute(rawArgs, exec) {
      return runDefaultTool(runtime, 'ctx_search', exec, async (scope, startedAt) => {
        const args = expectArgs('ctx_search', rawArgs);
        rejectUnknownKeys('ctx_search', args, ['query', 'limit', 'maxSnippetChars', 'scope']);
        const query = readRequiredString('ctx_search', args, 'query', QUERY_MAX_CHARS);
        const limit = readBoundedInt('ctx_search', args, 'limit', { min: 1, max: SEARCH_MAX_LIMIT, fallback: SEARCH_DEFAULT_LIMIT });
        const maxSnippetChars = readBoundedInt('ctx_search', args, 'maxSnippetChars', {
          min: SEARCH_MIN_SNIPPET_CHARS,
          max: SEARCH_MAX_SNIPPET_CHARS,
          fallback: SEARCH_DEFAULT_SNIPPET_CHARS,
        });
        const scopeKind = readEnumArg('ctx_search', args, 'scope', ['workspace', 'session'] as const, 'workspace');

        const result = await runtime.tessera.search({
          workspaceId: scope.workspaceId,
          query,
          limit,
          maxSnippetChars,
          ...(scopeKind === 'session' ? { sessionId: scope.sessionId } : {}),
        });
        const allHits = result.hits.map(toSearchHit);
        const makeValue = (hits: SearchHitValue[]): SearchValue => ({
          ok: true,
          workspaceId: scope.workspaceId,
          query,
          scope: scopeKind,
          hitCount: hits.length,
          truncated: result.truncated || hits.length < allHits.length,
          estimatedTokens: hits.length === allHits.length
            ? result.estimatedTokens
            : hits.reduce((sum, hit) => sum + approximateSnippetTokens(hit.snippet), 0),
          hits,
        });

        // Bound the rendered text by dropping trailing hits (never splitting a hit mid-way).
        let kept = allHits;
        let value = makeValue(kept);
        while (kept.length > 0 && renderSearchText(value).length > SEARCH_RENDER_MAX_CHARS) {
          kept = kept.slice(0, -1);
          value = makeValue(kept);
        }
        const durationMs = Date.now() - startedAt;
        if (runtime.config.ledgerRetrieval) {
          await runtime.recordLedger({
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            principalId: scope.principalId,
            action: 'search',
            outcome: 'ok',
            retrievalTokensEstimate: value.estimatedTokens,
            durationMs,
            detail: {
              query,
              scope: scopeKind,
              hitCount: value.hitCount,
              truncated: value.truncated,
            } as JsonValue,
          });
        }
        return value;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Schemas: ctx_get
// ---------------------------------------------------------------------------

const GET_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    artifactId: {
      type: 'string',
      description: 'Artifact id from a Tessera pointer or search hit (art_...). The artifact must belong to this workspace.',
    },
    blockIndex: {
      type: 'integer',
      description: 'Zero-based content block (default 0). Text results usually have one block.',
      default: 0,
    },
    offset: {
      type: 'integer',
      description: 'Start offset in Unicode code points within the selected text block (default 0).',
      default: 0,
    },
    maxChars: {
      type: 'integer',
      description: 'Maximum code points to return (500-16000, default 4000; values outside are clamped).',
      default: GET_DEFAULT_MAX_CHARS,
    },
  },
  required: ['artifactId'],
  additionalProperties: false,
};

const GET_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    artifactId: { type: 'string' },
    workspaceId: { type: 'string' },
    tool: { type: 'string' },
    callId: { type: 'string' },
    sessionId: { type: 'string', description: 'Origin session of the artifact (provenance).' },
    createdAt: { type: 'string' },
    blockIndex: { type: 'integer' },
    blockType: { type: 'string', enum: ['text', 'data', 'binary'] },
    offset: { type: 'integer' },
    endOffset: { type: 'integer' },
    totalChars: { type: 'integer' },
    totalBlocks: { type: 'integer' },
    text: { type: 'string' },
    truncated: { type: 'boolean' },
    nextOffset: { type: 'integer' },
    mediaType: { type: 'string' },
    byteSize: { type: 'integer' },
    name: { type: 'string' },
  },
  required: [
    'ok', 'artifactId', 'workspaceId', 'blockIndex', 'blockType', 'offset', 'endOffset', 'totalChars', 'totalBlocks', 'text', 'truncated',
  ],
  additionalProperties: false,
};

interface GetValue {
  ok: true;
  artifactId: string;
  workspaceId: string;
  tool?: string;
  callId?: string;
  sessionId?: string;
  createdAt?: string;
  blockIndex: number;
  blockType: 'text' | 'data' | 'binary';
  offset: number;
  endOffset: number;
  totalChars: number;
  totalBlocks: number;
  text: string;
  truncated: boolean;
  nextOffset?: number;
  mediaType?: string;
  byteSize?: number;
  name?: string;
}

function renderGetText(value: GetValue): string {
  const lines: string[] = [];
  const meta = [`artifact=${boundInline(value.artifactId, 96)}`, `workspace=${boundInline(value.workspaceId, 96)}`];
  if (value.tool !== undefined) meta.push(`tool=${boundInline(value.tool, 60)}`);
  if (value.callId !== undefined) meta.push(`call=${boundInline(value.callId, 80)}`);
  if (value.sessionId !== undefined) meta.push(`originSession=${boundInline(value.sessionId, 80)}`);
  if (value.createdAt !== undefined) meta.push(`created=${boundInline(value.createdAt, 40)}`);
  lines.push(`Tessera artifact ${meta.join(' ')}`);
  lines.push(`block ${value.blockIndex} of ${value.totalBlocks} (0-based); type=${value.blockType}; code points ${value.offset}..${value.endOffset} of ${value.totalChars}; truncated=${value.truncated}`);
  lines.push('---');
  if (value.blockType === 'binary') {
    const parts: string[] = [];
    if (value.mediaType !== undefined) parts.push(`mediaType=${boundInline(value.mediaType, 80)}`);
    if (value.byteSize !== undefined) parts.push(`byteSize=${value.byteSize}`);
    if (value.name !== undefined) parts.push(`name=${boundInline(value.name, 120)}`);
    lines.push(`binary block (${parts.join(' ') || 'no metadata'})`);
    lines.push('Binary content is stored by reference only; ctx_get cannot return its bytes.');
  } else if (value.text.length > 0) {
    lines.push(value.text);
  } else if (value.totalChars > 0 && value.offset >= value.totalChars) {
    lines.push(`No content: the requested offset is at or beyond the end of the block (totalChars=${value.totalChars}).`);
  } else {
    lines.push('(this block has no text content)');
  }
  lines.push('---');
  if (value.truncated && value.nextOffset !== undefined) {
    lines.push(`More: call ctx_get({ artifactId: "${boundInline(value.artifactId, 96)}", blockIndex: ${value.blockIndex}, offset: ${value.nextOffset} }) to read the next code points.`);
  } else {
    lines.push(`End of block ${value.blockIndex} (${value.totalBlocks} block(s) in artifact).`);
  }
  return lines.join('\n');
}

function buildGetTool(runtime: AdapterRuntime): ToolDefinitionLike {
  return {
    name: 'ctx_get',
    description: 'Read a bounded slice of a captured artifact in this workspace. Offsets and maxChars are Unicode code points; use nextOffset to page through large text. Recovers the full result behind a [Tessera artifact] pointer. Data blocks return pretty-printed JSON; binary blocks return reference metadata only.',
    parameters: GET_PARAMETERS,
    host: 'independent',
    output: {
      schema: GET_OUTPUT_SCHEMA,
      render(_args, rawValue) {
        return [{ type: 'text', text: renderGetText(rawValue as GetValue) }];
      },
    },
    async execute(rawArgs, exec) {
      return runDefaultTool(runtime, 'ctx_get', exec, async (scope, startedAt, setErrorDetail) => {
        const args = expectArgs('ctx_get', rawArgs);
        rejectUnknownKeys('ctx_get', args, ['artifactId', 'blockIndex', 'offset', 'maxChars']);
        const artifactId = readRequiredString('ctx_get', args, 'artifactId', ARTIFACT_ID_MAX_CHARS);
        setErrorDetail({ artifactId });
        const blockIndex = readNonNegativeInt('ctx_get', args, 'blockIndex', 0);
        const requestedOffset = readNonNegativeInt('ctx_get', args, 'offset', 0);
        const maxChars = readBoundedInt('ctx_get', args, 'maxChars', {
          min: GET_MIN_MAX_CHARS,
          max: GET_MAX_MAX_CHARS,
          fallback: GET_DEFAULT_MAX_CHARS,
        });

        let fetched: ArtifactContent;
        try {
          fetched = await runtime.tessera.get(
            { workspaceId: scope.workspaceId, artifactId },
            { fromBlock: blockIndex, toBlockExclusive: blockIndex + 1 },
          );
        } catch (error) {
          // Out-of-range blockIndex surfaces from the core as INVALID_ARGUMENT; add the
          // artifact's actual block count so the model can correct itself.
          if (error instanceof TesseraError && error.code === 'INVALID_ARGUMENT') {
            let totalBlocks: number | null = null;
            try {
              const first = await runtime.tessera.get(
                { workspaceId: scope.workspaceId, artifactId },
                { fromBlock: 0, toBlockExclusive: 1 },
              );
              totalBlocks = first.totalBlocks;
            } catch {
              // Keep the original error when the artifact itself is missing/unavailable.
            }
            if (totalBlocks !== null) {
              throw new AdapterError(
                'INVALID_ARGUMENT',
                `ctx_get: blockIndex ${blockIndex} is out of range: artifact ${artifactId} has ${totalBlocks} block(s); valid blockIndex is 0..${Math.max(0, totalBlocks - 1)}`,
              );
            }
          }
          throw error;
        }
        const artifact = fetched.artifact;
        const block = fetched.blocks[0];
        if (block === undefined) {
          throw new AdapterError('INTERNAL', `ctx_get: artifact ${artifactId} returned no block at blockIndex ${blockIndex}`);
        }
        const totalBlocks = fetched.totalBlocks;
        const origin = artifact.origin;
        const source = origin?.source;
        const tool = typeof source?.name === 'string' && source.name.length > 0 ? source.name : undefined;
        const callId = typeof source?.callId === 'string' && source.callId.length > 0 ? source.callId : undefined;
        const originSession = typeof origin?.sessionId === 'string' && origin.sessionId.length > 0 ? origin.sessionId : undefined;
        const createdAt = typeof artifact.createdAt === 'string' && artifact.createdAt.length > 0 ? artifact.createdAt : undefined;

        const value: GetValue = {
          ok: true,
          artifactId: artifact.id,
          workspaceId: scope.workspaceId,
          ...(tool === undefined ? {} : { tool }),
          ...(callId === undefined ? {} : { callId }),
          ...(originSession === undefined ? {} : { sessionId: originSession }),
          ...(createdAt === undefined ? {} : { createdAt }),
          blockIndex,
          blockType: block.kind,
          offset: 0,
          endOffset: 0,
          totalChars: 0,
          totalBlocks,
          text: '',
          truncated: false,
        };
        let returnedCodePoints = 0;
        if (block.kind === 'binary') {
          if (typeof block.mediaType === 'string' && block.mediaType.length > 0) value.mediaType = block.mediaType;
          if (typeof block.byteSize === 'number' && Number.isFinite(block.byteSize)) value.byteSize = block.byteSize;
          if (typeof block.name === 'string' && block.name.length > 0) value.name = block.name;
        } else {
          let fullText: string;
          if (block.kind === 'text') {
            fullText = block.text;
          } else {
            try {
              fullText = JSON.stringify(block.value, null, 2) ?? 'null';
            } catch {
              fullText = 'null';
            }
          }
          const slice = sliceByCodePoints(fullText, requestedOffset, maxChars);
          value.offset = slice.start;
          value.endOffset = slice.end;
          value.totalChars = slice.total;
          value.text = slice.text;
          value.truncated = slice.truncated;
          if (slice.truncated) value.nextOffset = slice.end;
          returnedCodePoints = slice.end - slice.start;
        }

        const durationMs = Date.now() - startedAt;
        const returnedBytes = utf8Bytes(value.text);
        const durationForLedger = durationMs;
        if (runtime.config.ledgerRetrieval) {
          await runtime.recordLedger({
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            principalId: scope.principalId,
            action: 'retrieved',
            outcome: 'ok',
            artifactId: value.artifactId,
            displayedBytes: returnedBytes,
            retrievalTokensEstimate: estimateTokensFromBytes(returnedBytes),
            durationMs: durationForLedger,
            detail: {
              blockIndex: value.blockIndex,
              blockType: value.blockType,
              chars: returnedCodePoints,
              returnedBytes,
              offset: value.offset,
              endOffset: value.endOffset,
              totalChars: value.totalChars,
              totalBlocks: value.totalBlocks,
              truncated: value.truncated,
              ...(value.nextOffset === undefined ? {} : { nextOffset: value.nextOffset }),
            } as JsonValue,
          });
        }
        return value;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Schemas: ctx_resume
// ---------------------------------------------------------------------------

const EVIDENCE_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    artifactId: { type: 'string', description: 'Artifact id backing this item.' },
    blockIndex: { type: 'integer', description: 'Zero-based block index inside the artifact.' },
    start: { type: 'integer', description: 'Start offset in Unicode code points in the referenced text field.' },
    end: { type: 'integer', description: 'End offset in Unicode code points in the referenced text field.' },
    note: { type: 'string', description: 'Optional short note about the evidence (<= 500 chars).' },
  },
  required: ['artifactId'],
  additionalProperties: false,
};

const RESUME_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['save', 'load', 'list'],
      description: 'Required. save writes this session\'s checkpoint; load reads its latest checkpoint (bounded); list summarizes the latest checkpoint\'s items.',
    },
    title: { type: 'string', description: 'save only: short checkpoint title (<= 200 chars).' },
    items: {
      type: 'array',
      description: 'save: checkpoint items (1-100 items, total text <= 16000 chars).',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Optional stable item id (<= 64 chars); defaults to item-1, item-2...' },
          kind: { type: 'string', enum: ['goal', 'decision', 'fact', 'next-step', 'open-question'] },
          text: { type: 'string', description: 'Concise item text (<= 2000 chars each).' },
          evidence: {
            type: 'array',
            description: 'Optional artifact references backing the item (<= 8 refs).',
            items: EVIDENCE_PARAMETERS,
          },
        },
        required: ['kind', 'text'],
        additionalProperties: false,
      },
    },
    expectedRevision: {
      type: 'integer',
      description: 'save: latest revision the caller observed. Omit to update the latest stored revision race-safely; a stale value is a conflict.',
    },
    maxChars: {
      type: 'integer',
      description: 'load/list only: bound on returned item text (500-16000, default 6000; values outside are clamped). Rejected with action "save".',
      default: RESUME_DEFAULT_MAX_CHARS,
    },
    includeEvidence: {
      type: 'boolean',
      description: 'load only: include evidence refs in load output (default true); accepted but unused for list; rejected with action "save".',
      default: true,
    },
  },
  required: ['action'],
  additionalProperties: false,
};

const RESUME_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string', enum: ['save', 'load', 'list'] },
    found: { type: 'boolean' },
    checkpointId: { type: 'string' },
    revision: { type: 'integer' },
    title: { type: 'string' },
    itemCount: { type: 'integer' },
    totalChars: { type: 'integer' },
    updatedAt: { type: 'string' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          kind: { type: 'string', enum: ['goal', 'decision', 'fact', 'next-step', 'open-question'] },
          text: { type: 'string', description: 'load: full item text (bounded to maxChars); list: preview (<= 160 chars).' },
          charCount: { type: 'integer', description: 'list: full item text length.' },
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                artifactId: { type: 'string' },
                blockIndex: { type: 'integer' },
                start: { type: 'integer' },
                end: { type: 'integer' },
                note: { type: 'string' },
              },
              required: ['artifactId'],
              additionalProperties: false,
            },
          },
        },
        required: ['id', 'kind', 'text'],
        additionalProperties: false,
      },
    },
    truncated: { type: 'boolean' },
    omittedItems: { type: 'integer' },
    evidenceOmitted: { type: 'integer' },
  },
  required: ['ok', 'action'],
  additionalProperties: false,
};

interface EvidenceValue {
  artifactId: string;
  blockIndex?: number;
  start?: number;
  end?: number;
  note?: string;
}

interface ResumeItemValue {
  id: string;
  kind: (typeof CHECKPOINT_KINDS)[number];
  text: string;
  charCount?: number;
  evidence?: EvidenceValue[];
}

interface ResumeValue {
  ok: true;
  action: 'save' | 'load' | 'list';
  found?: boolean;
  checkpointId?: string;
  revision?: number;
  title?: string;
  itemCount?: number;
  totalChars?: number;
  updatedAt?: string;
  items?: ResumeItemValue[];
  truncated?: boolean;
  omittedItems?: number;
  evidenceOmitted?: number;
}

function renderResumeText(value: ResumeValue): string {
  const title = value.title !== undefined ? `, title: ${boundInline(value.title, 120)}` : '';
  if (value.action === 'save') {
    return `Checkpoint saved: id=${boundInline(value.checkpointId ?? '', 96)} revision=${value.revision ?? '?'} (${value.itemCount ?? 0} item(s), ${value.totalChars ?? 0} chars)${title}; updated ${value.updatedAt ?? '?'}.`;
  }
  if (value.found !== true) {
    return value.action === 'load'
      ? 'No checkpoint has been saved for this session in this workspace. Save one with ctx_resume({ action: "save", items: [...] }).'
      : 'No checkpoint has been saved for this session in this workspace. Nothing to list.';
  }
  const lines: string[] = [
    `Tessera checkpoint ${boundInline(value.checkpointId ?? '', 96)} rev ${value.revision ?? '?'} updated ${value.updatedAt ?? '?'}${title}`,
  ];
  const items = value.items ?? [];
  const trunc = value.truncated === true
    ? `, truncated${value.omittedItems !== undefined && value.omittedItems > 0 ? ` (${value.omittedItems} item(s) omitted)` : ''}`
    : '';
  lines.push(`${value.itemCount ?? items.length} item(s), ${value.totalChars ?? 0} chars; showing ${items.length} item(s)${trunc}`);
  for (const item of items) {
    if (value.action === 'list') {
      lines.push(`- [${item.kind}] (${boundInline(item.id, 64)}) ${item.text}${item.charCount !== undefined ? ` (${item.charCount} chars)` : ''}`);
      continue;
    }
    lines.push(`- [${item.kind}] (${boundInline(item.id, 64)}) ${item.text}`);
    if (Array.isArray(item.evidence)) {
      for (const ev of item.evidence) {
        const parts = [`artifact=${boundInline(ev.artifactId, 96)}`];
        if (ev.blockIndex !== undefined) parts.push(`block=${ev.blockIndex}`);
        if (ev.start !== undefined || ev.end !== undefined) parts.push(`offsets ${ev.start ?? '?'}..${ev.end ?? '?'}`);
        if (ev.note !== undefined) parts.push(`note=${boundInline(ev.note, 96)}`);
        lines.push(`  evidence: ${parts.join(' ')}`);
      }
    }
  }
  if (value.evidenceOmitted !== undefined && value.evidenceOmitted > 0) {
    lines.push(`(${value.evidenceOmitted} evidence reference(s) omitted from this output; read this checkpoint with a smaller maxChars or fewer items to see them)`);
  }
  if (value.truncated === true) {
    lines.push('Output was bounded to this session\'s checkpoint; call ctx_resume({ action: "load", maxChars: 16000 }) to read more.');
  }
  return lines.join('\n');
}

/** Validate + normalize the save arguments into core checkpoint items. */
function normalizeSaveItems(raw: unknown): { items: CheckpointItem[]; totalChars: number } {
  if (!Array.isArray(raw)) throw new AdapterError('INVALID_ARGUMENT', 'ctx_resume: "items" is required for action "save" and must be an array');
  if (raw.length === 0) throw new AdapterError('INVALID_ARGUMENT', 'ctx_resume: "items" must contain 1-100 items (nothing was saved)');
  if (raw.length > RESUME_MAX_ITEMS) {
    throw new AdapterError('INVALID_ARGUMENT', `ctx_resume: "items" has ${raw.length} entries; the limit is ${RESUME_MAX_ITEMS} (nothing was saved)`);
  }
  const items: CheckpointItem[] = [];
  const seenIds = new Set<string>();
  let totalChars = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    const prefix = `ctx_resume: items[${index}]`;
    if (!isRecord(entry)) throw new AdapterError('INVALID_ARGUMENT', `${prefix} must be an object`);
    rejectUnknownKeys(prefix, entry, ['id', 'kind', 'text', 'evidence']);
    const kind = entry.kind;
    if (typeof kind !== 'string' || !(CHECKPOINT_KINDS as readonly string[]).includes(kind)) {
      throw new AdapterError('INVALID_ARGUMENT', `${prefix}.kind must be one of ${CHECKPOINT_KINDS.join(', ')}`);
    }
    if (typeof entry.text !== 'string') throw new AdapterError('INVALID_ARGUMENT', `${prefix}.text is required and must be a string`);
    if (entry.text.trim().length === 0) throw new AdapterError('INVALID_ARGUMENT', `${prefix}.text must be a non-empty string`);
    if (entry.text.length > RESUME_MAX_ITEM_CHARS) {
      throw new AdapterError(
        'INVALID_ARGUMENT',
        `${prefix}.text is ${entry.text.length} characters; the limit is ${RESUME_MAX_ITEM_CHARS} (nothing was saved; shorten the item or split it)`,
      );
    }
    let id: string;
    if (entry.id === undefined) {
      id = `item-${index + 1}`;
    } else {
      if (typeof entry.id !== 'string') throw new AdapterError('INVALID_ARGUMENT', `${prefix}.id must be a string`);
      id = entry.id.trim();
      if (id.length === 0) throw new AdapterError('INVALID_ARGUMENT', `${prefix}.id must be a non-empty string when supplied`);
      if (id.length > RESUME_ITEM_ID_MAX_CHARS) {
        throw new AdapterError('INVALID_ARGUMENT', `${prefix}.id is ${id.length} characters; the limit is ${RESUME_ITEM_ID_MAX_CHARS}`);
      }
    }
    if (seenIds.has(id)) throw new AdapterError('INVALID_ARGUMENT', `${prefix}.id "${id}" is duplicated; item ids must be unique within a checkpoint`);
    seenIds.add(id);
    let evidence: CheckpointItem['evidence'];
    if (entry.evidence !== undefined) {
      if (!Array.isArray(entry.evidence)) throw new AdapterError('INVALID_ARGUMENT', `${prefix}.evidence must be an array`);
      if (entry.evidence.length > RESUME_EVIDENCE_PER_ITEM) {
        throw new AdapterError('INVALID_ARGUMENT', `${prefix}.evidence has ${entry.evidence.length} entries; the limit is ${RESUME_EVIDENCE_PER_ITEM} per item`);
      }
      const refs: NonNullable<CheckpointItem['evidence']> = [];
      for (let evIndex = 0; evIndex < entry.evidence.length; evIndex += 1) {
        const ev = entry.evidence[evIndex];
        const evPrefix = `${prefix}.evidence[${evIndex}]`;
        if (!isRecord(ev)) throw new AdapterError('INVALID_ARGUMENT', `${evPrefix} must be an object`);
        rejectUnknownKeys(evPrefix, ev, ['artifactId', 'blockIndex', 'start', 'end', 'note']);
        if (typeof ev.artifactId !== 'string' || ev.artifactId.trim().length === 0) {
          throw new AdapterError('INVALID_ARGUMENT', `${evPrefix}.artifactId is required and must be a non-empty string`);
        }
        const artifactId = ev.artifactId.trim();
        if (artifactId.length > ARTIFACT_ID_MAX_CHARS) {
          throw new AdapterError('INVALID_ARGUMENT', `${evPrefix}.artifactId is ${artifactId.length} characters; the limit is ${ARTIFACT_ID_MAX_CHARS}`);
        }
        const blockIndex = readNonNegativeInt(evPrefix, ev, 'blockIndex', 0);
        const hasBlockIndex = ev.blockIndex !== undefined;
        const hasStart = ev.start !== undefined;
        const hasEnd = ev.end !== undefined;
        const start = readNonNegativeInt(evPrefix, ev, 'start', 0);
        const end = readNonNegativeInt(evPrefix, ev, 'end', 0);
        if (hasStart && hasEnd && end < start) {
          throw new AdapterError('INVALID_ARGUMENT', `${evPrefix}: end (${end}) must be greater than or equal to start (${start})`);
        }
        let note: string | undefined;
        if (ev.note !== undefined) {
          if (typeof ev.note !== 'string') throw new AdapterError('INVALID_ARGUMENT', `${evPrefix}.note must be a string`);
          const trimmed = ev.note.trim();
          if (trimmed.length > RESUME_EVIDENCE_NOTE_MAX_CHARS) {
            throw new AdapterError('INVALID_ARGUMENT', `${evPrefix}.note is ${trimmed.length} characters; the limit is ${RESUME_EVIDENCE_NOTE_MAX_CHARS}`);
          }
          if (trimmed.length > 0) note = trimmed;
        }
        refs.push({
          artifactId,
          ...(hasBlockIndex ? { blockIndex } : {}),
          ...(hasStart ? { start } : {}),
          ...(hasEnd ? { end } : {}),
          ...(note === undefined ? {} : { note }),
        });
      }
      evidence = refs;
    }
    totalChars += entry.text.length;
    items.push({
      id,
      kind: kind as CheckpointItem['kind'],
      text: entry.text,
      ...(evidence === undefined ? {} : { evidence }),
    });
  }
  if (totalChars > RESUME_MAX_TOTAL_CHARS) {
    throw new AdapterError(
      'INVALID_ARGUMENT',
      `ctx_resume: checkpoint item text totals ${totalChars} characters; the limit is ${RESUME_MAX_TOTAL_CHARS} (nothing was saved)`,
    );
  }
  return { items, totalChars };
}

function toEvidenceValue(ref: NonNullable<CheckpointItem['evidence']>[number]): EvidenceValue {
  const out: EvidenceValue = { artifactId: safeString(ref.artifactId) };
  if (typeof ref.blockIndex === 'number' && Number.isFinite(ref.blockIndex)) out.blockIndex = ref.blockIndex;
  if (typeof ref.start === 'number' && Number.isFinite(ref.start)) out.start = ref.start;
  if (typeof ref.end === 'number' && Number.isFinite(ref.end)) out.end = ref.end;
  if (typeof ref.note === 'string' && ref.note.length > 0) out.note = ref.note;
  return out;
}

function buildResumeTool(runtime: AdapterRuntime): ToolDefinitionLike {
  return {
    name: 'ctx_resume',
    description: 'Save, load, or list this session\'s Tessera checkpoint. Always scoped to the current session and workspace (model arguments cannot choose another session). save writes items (goal/decision/fact/next-step/open-question) with optimistic revision checks; load returns the latest checkpoint bounded to maxChars; list summarizes the latest checkpoint\'s items. No delete action.',
    parameters: RESUME_PARAMETERS,
    host: 'independent',
    output: {
      schema: RESUME_OUTPUT_SCHEMA,
      render(_args, rawValue) {
        return [{ type: 'text', text: renderResumeText(rawValue as ResumeValue) }];
      },
    },
    async execute(rawArgs, exec) {
      return runDefaultTool(runtime, 'ctx_resume', exec, async (scope, startedAt, setErrorDetail) => {
        const args = expectArgs('ctx_resume', rawArgs);
        rejectUnknownKeys('ctx_resume', args, ['action', 'title', 'items', 'expectedRevision', 'maxChars', 'includeEvidence']);
        if (args.action === undefined) {
          throw new AdapterError('INVALID_ARGUMENT', 'ctx_resume: "action" is required and must be one of "save", "load", "list"');
        }
        const action = readEnumArg('ctx_resume', args, 'action', ['save', 'load', 'list'] as const, 'load');

        if (action === 'save') {
          if (args.items === undefined) throw new AdapterError('INVALID_ARGUMENT', 'ctx_resume: "items" is required for action "save"');
          if (args.maxChars !== undefined || args.includeEvidence !== undefined) {
            throw new AdapterError('INVALID_ARGUMENT', 'ctx_resume: "maxChars" and "includeEvidence" are only valid with action: "load" or "list"');
          }
          const title = readOptionalString('ctx_resume', args, 'title', RESUME_MAX_TITLE_CHARS);
          const expectedRevision = args.expectedRevision === undefined
            ? undefined
            : readNonNegativeInt('ctx_resume', args, 'expectedRevision', 0);
          const { items, totalChars } = normalizeSaveItems(args.items);

          let expected = expectedRevision;
          if (expected === undefined) {
            // Omit expectedRevision from the model: load the latest revision first so the
            // common "save everything again" call works, while a concurrent writer still
            // produces a core CONFLICT instead of a silent lost update.
            const latest = await runtime.tessera.loadCheckpoint({ workspaceId: scope.workspaceId, sessionId: scope.sessionId });
            if (latest !== null) expected = latest.revision;
          }
          let checkpoint: Checkpoint;
          try {
            checkpoint = await runtime.tessera.saveCheckpoint({
              workspaceId: scope.workspaceId,
              sessionId: scope.sessionId,
              principalId: scope.principalId,
              ...(expected === undefined ? {} : { expectedRevision: expected }),
              ...(title === undefined ? {} : { title }),
              items,
            });
          } catch (error) {
            if (error instanceof TesseraError && error.code === 'CONFLICT') {
              let latestRevision: number | undefined;
              try {
                const latest = await runtime.tessera.loadCheckpoint({ workspaceId: scope.workspaceId, sessionId: scope.sessionId });
                if (latest !== null) latestRevision = latest.revision;
              } catch {
                // The conflict is still reported even if reading the latest revision fails.
              }
              setErrorDetail({ latestRevision: latestRevision ?? null });
              const guidance = latestRevision === undefined
                ? 'no checkpoint exists for this session yet; omit expectedRevision (or pass 0) and retry'
                : `the latest stored revision is ${latestRevision}; call ctx_resume({ action: "load" }) to read it and retry with expectedRevision: ${latestRevision}`;
              throw new AdapterError('CONFLICT', `ctx_resume: checkpoint revision conflict — ${guidance}`);
            }
            throw error;
          }
          // Core saveCheckpoint already wrote the `checkpoint-saved` ledger entry; the adapter adds nothing.
          const value: ResumeValue = {
            ok: true,
            action: 'save',
            checkpointId: checkpoint.id,
            revision: checkpoint.revision,
            ...(checkpoint.title === undefined ? {} : { title: checkpoint.title }),
            itemCount: checkpoint.items.length,
            totalChars,
            updatedAt: checkpoint.updatedAt,
          };
          return value;
        }

        // load / list share the session-private checkpoint read and the bounded text budget.
        if (args.title !== undefined || args.items !== undefined || args.expectedRevision !== undefined) {
          throw new AdapterError('INVALID_ARGUMENT', 'ctx_resume: "title", "items" and "expectedRevision" are only valid with action: "save"');
        }
        const maxChars = readBoundedInt('ctx_resume', args, 'maxChars', {
          min: RESUME_MIN_MAX_CHARS,
          max: RESUME_MAX_MAX_CHARS,
          fallback: RESUME_DEFAULT_MAX_CHARS,
        });
        const includeEvidence = readBooleanArg('ctx_resume', args, 'includeEvidence', true);

        const checkpoint = await runtime.tessera.loadCheckpoint({ workspaceId: scope.workspaceId, sessionId: scope.sessionId });
        const started = startedAt;
        if (checkpoint === null) {
          const value: ResumeValue = { ok: true, action, found: false };
          if (runtime.config.ledgerRetrieval) {
            await runtime.recordLedger({
              workspaceId: scope.workspaceId,
              sessionId: scope.sessionId,
              principalId: scope.principalId,
              action: 'retrieved',
              outcome: 'ok',
              displayedBytes: 0,
              retrievalTokensEstimate: 0,
              durationMs: Date.now() - started,
              detail: {
                kind: action === 'load' ? 'checkpoint-load' : 'checkpoint-list',
                found: false,
                truncated: false,
              } as JsonValue,
            });
          }
          return value;
        }

        const allItems = checkpoint.items;
        const totalChars = allItems.reduce((sum, item) => sum + item.text.length, 0);
        if (action === 'list') {
          // Previews (<=160 code units) are added in order until the maxChars budget is spent.
          const previews = allItems.map((item) => boundText(item.text, RESUME_LIST_PREVIEW_CHARS));
          const outItems: ResumeItemValue[] = [];
          let used = 0;
          let omitted = 0;
          let truncated = false;
          for (let index = 0; index < allItems.length; index += 1) {
            const item = allItems[index];
            const preview = previews[index];
            if (item === undefined || preview === undefined) continue;
            const remaining = maxChars - used;
            if (remaining <= 0) {
              omitted = allItems.length - index;
              truncated = true;
              break;
            }
            if (preview.length > remaining) {
              outItems.push({ id: item.id, kind: item.kind, text: boundText(preview, remaining), charCount: item.text.length });
              omitted = allItems.length - index - 1;
              truncated = true;
              break;
            }
            outItems.push({ id: item.id, kind: item.kind, text: preview, charCount: item.text.length });
            used += preview.length;
          }
          const displayedText = outItems.map((item) => item.text).join('');
          const displayedBytes = utf8Bytes(displayedText);
          if (runtime.config.ledgerRetrieval) {
            await runtime.recordLedger({
              workspaceId: scope.workspaceId,
              sessionId: scope.sessionId,
              principalId: scope.principalId,
              action: 'retrieved',
              outcome: 'ok',
              displayedBytes,
              retrievalTokensEstimate: estimateTokensFromBytes(displayedBytes),
              durationMs: Date.now() - started,
              detail: {
                kind: 'checkpoint-list',
                found: true,
                revision: checkpoint.revision,
                truncated,
                itemCount: outItems.length,
                omittedItems: omitted,
              } as JsonValue,
            });
          }
          const value: ResumeValue = {
            ok: true,
            action: 'list',
            found: true,
            checkpointId: checkpoint.id,
            revision: checkpoint.revision,
            ...(checkpoint.title === undefined ? {} : { title: checkpoint.title }),
            itemCount: allItems.length,
            totalChars,
            updatedAt: checkpoint.updatedAt,
            items: outItems,
            truncated,
            omittedItems: omitted,
          };
          return value;
        }

        // Load: full item text (plus evidence when requested), bounded by maxChars.
        const outItems: ResumeItemValue[] = [];
        let used = 0;
        let omitted = 0;
        let truncated = false;
        let evidenceBudget = RESUME_TOTAL_EVIDENCE;
        let evidenceOmitted = 0;
        for (let index = 0; index < allItems.length; index += 1) {
          const item = allItems[index];
          if (item === undefined) continue;
          const fullText = item.text;
          const remaining = maxChars - used;
          if (remaining <= 0) {
            omitted = allItems.length - index;
            truncated = true;
            break;
          }
          let text: string;
          if (fullText.length > remaining) {
            text = boundText(fullText, remaining);
            truncated = true;
            outItems.push({ id: item.id, kind: item.kind, text });
            omitted = allItems.length - index - 1;
            break;
          }
          text = fullText;
          used += fullText.length;
          const valueItem: ResumeItemValue = { id: item.id, kind: item.kind, text };
          if (includeEvidence && Array.isArray(item.evidence) && item.evidence.length > 0) {
            const perItem = item.evidence.slice(0, RESUME_EVIDENCE_PER_ITEM);
            const extras = item.evidence.length - perItem.length;
            const allowed = perItem.slice(0, Math.max(0, evidenceBudget));
            evidenceOmitted += extras + (perItem.length - allowed.length);
            evidenceBudget -= allowed.length;
            if (allowed.length > 0) valueItem.evidence = allowed.map(toEvidenceValue);
          }
          outItems.push(valueItem);
        }
        const displayedText = outItems.map((item) => item.text).join('');
        const displayedBytes = utf8Bytes(displayedText);
        if (runtime.config.ledgerRetrieval) {
          await runtime.recordLedger({
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            principalId: scope.principalId,
            action: 'retrieved',
            outcome: 'ok',
            displayedBytes,
            retrievalTokensEstimate: estimateTokensFromBytes(displayedBytes),
            durationMs: Date.now() - started,
            detail: {
              kind: 'checkpoint-load',
              found: true,
              revision: checkpoint.revision,
              truncated,
              itemCount: outItems.length,
              omittedItems: omitted,
              includeEvidence,
              ...(evidenceOmitted > 0 ? { evidenceOmitted } : {}),
            } as JsonValue,
          });
        }
        const value: ResumeValue = {
          ok: true,
          action: 'load',
          found: true,
          checkpointId: checkpoint.id,
          revision: checkpoint.revision,
          ...(checkpoint.title === undefined ? {} : { title: checkpoint.title }),
          itemCount: allItems.length,
          totalChars,
          updatedAt: checkpoint.updatedAt,
          items: outItems,
          truncated,
          omittedItems: omitted,
          ...(evidenceOmitted > 0 ? { evidenceOmitted } : {}),
        };
        return value;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Admin tools: ctx_stats, ctx_doctor, ctx_purge (opt-in via adminTools: true)
// ---------------------------------------------------------------------------

const STATS_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    scope: {
      type: 'string',
      enum: ['workspace', 'session'],
      description: 'Aggregate the whole workspace (default) or only this session.',
      default: 'workspace',
    },
    since: { type: 'string', description: 'Optional ISO-8601 timestamp lower bound (inclusive) on ledger entry time.' },
    until: { type: 'string', description: 'Optional ISO-8601 timestamp upper bound (inclusive) on ledger entry time.' },
  },
  additionalProperties: false,
};

const STATS_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    workspaceId: { type: 'string' },
    generatedAt: { type: 'string' },
    counts: {
      type: 'object',
      properties: {
        artifacts: { type: 'integer' },
        captures: { type: 'integer' },
        deduplicated: { type: 'integer' },
        replaced: { type: 'integer' },
        searches: { type: 'integer' },
        retrievals: { type: 'integer' },
        checkpoints: { type: 'integer' },
        fallbacks: { type: 'integer' },
        errors: { type: 'integer' },
      },
      required: ['artifacts', 'captures', 'deduplicated', 'replaced', 'searches', 'retrievals', 'checkpoints', 'fallbacks', 'errors'],
      additionalProperties: false,
    },
    bytes: {
      type: 'object',
      properties: {
        stored: { type: 'integer' },
        displayed: { type: 'integer' },
        avoidedGross: { type: 'integer' },
      },
      required: ['stored', 'displayed', 'avoidedGross'],
      additionalProperties: false,
    },
    tokens: {
      type: 'object',
      properties: {
        avoidedGrossEstimate: { type: 'integer' },
        retrievalCostEstimate: { type: 'integer' },
        netAvoidedEstimate: { type: 'integer' },
      },
      required: ['avoidedGrossEstimate', 'retrievalCostEstimate', 'netAvoidedEstimate'],
      additionalProperties: false,
    },
    usage: {
      type: 'object',
      properties: {
        inputTokens: { type: 'integer' },
        outputTokens: { type: 'integer' },
        cacheReadTokens: { type: 'integer' },
        cacheWriteTokens: { type: 'integer' },
      },
      additionalProperties: false,
    },
  },
  required: ['workspaceId', 'generatedAt', 'counts', 'bytes', 'tokens'],
  additionalProperties: false,
};

type StatsValue = {
  workspaceId: string;
  generatedAt: string;
  counts: {
    artifacts: number;
    captures: number;
    deduplicated: number;
    replaced: number;
    searches: number;
    retrievals: number;
    checkpoints: number;
    fallbacks: number;
    errors: number;
  };
  bytes: { stored: number; displayed: number; avoidedGross: number };
  tokens: { avoidedGrossEstimate: number; retrievalCostEstimate: number; netAvoidedEstimate: number };
  usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
};

function renderStatsText(value: StatsValue, scope: 'workspace' | 'session', since?: string, until?: string): string {
  const range = `${since === undefined ? '' : ` since=${since}`}${until === undefined ? '' : ` until=${until}`}`;
  const lines = [
    `Tessera stats — workspace ${boundInline(value.workspaceId, 96)} (scope=${scope}${range}) generated ${boundInline(value.generatedAt, 40)}`,
    `counts: artifacts=${value.counts.artifacts} captures=${value.counts.captures} deduplicated=${value.counts.deduplicated} replaced=${value.counts.replaced} searches=${value.counts.searches} retrievals=${value.counts.retrievals} checkpoints=${value.counts.checkpoints} fallbacks=${value.counts.fallbacks} errors=${value.counts.errors}`,
    `bytes: stored=${value.bytes.stored} displayed=${value.bytes.displayed} avoidedGross=${value.bytes.avoidedGross}`,
    `tokens (estimates, not usage): avoidedGross~${value.tokens.avoidedGrossEstimate} retrievalCost~${value.tokens.retrievalCostEstimate} netAvoided~${value.tokens.netAvoidedEstimate}`,
  ];
  const u = value.usage;
  const usageParts: string[] = [];
  if (u !== undefined) {
    if (u.inputTokens !== undefined) usageParts.push(`input=${u.inputTokens}`);
    if (u.outputTokens !== undefined) usageParts.push(`output=${u.outputTokens}`);
    if (u.cacheReadTokens !== undefined) usageParts.push(`cacheRead=${u.cacheReadTokens}`);
    if (u.cacheWriteTokens !== undefined) usageParts.push(`cacheWrite=${u.cacheWriteTokens}`);
  }
  lines.push(`actual usage (provider-reported): ${usageParts.length > 0 ? usageParts.join(' ') : 'none recorded'}`);
  lines.push('Note: avoided/retrieval token figures are estimates (bytes/4 conventions); only "actual usage" comes from provider-reported metrics.');
  return lines.join('\n');
}

const DOCTOR_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    verbose: { type: 'boolean', description: 'Include up to 50 recent diagnostics events instead of 10 (default false).' },
  },
  additionalProperties: false,
};

const DOCTOR_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    mode: { type: 'string', enum: ['local', 'remote'] },
    dataDir: { type: 'string' },
    remoteUrl: { type: 'string' },
    checks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          ok: { type: 'boolean' },
          detail: { type: 'string' },
        },
        required: ['name', 'ok'],
        additionalProperties: false,
      },
    },
    counters: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, count: { type: 'integer' } },
        required: ['name', 'count'],
        additionalProperties: false,
      },
    },
    events: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'integer' },
          at: { type: 'string' },
          kind: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['seq', 'at', 'kind', 'summary'],
        additionalProperties: false,
      },
    },
    retained: { type: 'integer' },
    dropped: { type: 'integer' },
  },
  required: ['ok', 'mode', 'dataDir', 'remoteUrl', 'checks', 'counters', 'events', 'retained', 'dropped'],
  additionalProperties: false,
};

interface DoctorCheckValue {
  name: string;
  ok: boolean;
  detail?: string;
}

interface DoctorValue {
  ok: boolean;
  mode: 'local' | 'remote';
  dataDir: string;
  remoteUrl: string;
  checks: DoctorCheckValue[];
  counters: Array<{ name: string; count: number }>;
  events: Array<{ seq: number; at: string; kind: string; summary: string }>;
  retained: number;
  dropped: number;
}

function renderDoctorText(value: DoctorValue): string {
  const failed = value.checks.filter((check) => !check.ok).length;
  const lines: string[] = [];
  lines.push(`Tessera doctor: ${value.ok ? 'ok' : 'DEGRADED'} (${failed} failed check(s) of ${value.checks.length})`);
  lines.push(value.mode === 'remote'
    ? `mode=remote url=${boundInline(value.remoteUrl, 200)}`
    : `mode=local dataDir=${boundInline(value.dataDir, 200)}`);
  lines.push('checks:');
  for (const check of value.checks) {
    lines.push(`  [${check.ok ? 'ok' : 'FAIL'}] ${boundInline(check.name, 80)}${check.detail === undefined ? '' : `: ${boundText(check.detail, 240)}`}`);
  }
  lines.push(`counters (${value.counters.length}): ${value.counters.length === 0 ? 'none' : value.counters.map((item) => `${item.name}=${item.count}`).join(' ')}`);
  lines.push(`recent events (${value.events.length}; retained=${value.retained}, dropped=${value.dropped}):`);
  for (const event of value.events) {
    lines.push(`  #${event.seq} ${event.kind}: ${boundText(event.summary, 240)}`);
  }
  return boundText(lines.join('\n'), 16_000, false);
}

function buildStatsTool(runtime: AdapterRuntime): ToolDefinitionLike {
  return {
    name: 'ctx_stats',
    description: 'Admin (opt-in): summarise Tessera activity and honest size/token accounting for this workspace (or this session): counts, bytes, estimated avoided/retrieval tokens, and actual provider-reported usage. Estimates are never labelled as actual usage.',
    parameters: STATS_PARAMETERS,
    host: 'independent',
    output: {
      schema: STATS_OUTPUT_SCHEMA,
      render(args, rawValue) {
        const value = rawValue as StatsValue;
        const argsRecord = isRecord(args) ? args : {};
        const scope = argsRecord.scope === 'session' ? 'session' : 'workspace';
        const since = typeof argsRecord.since === 'string' ? argsRecord.since : undefined;
        const until = typeof argsRecord.until === 'string' ? argsRecord.until : undefined;
        return [{ type: 'text', text: renderStatsText(value, scope, since, until) }];
      },
    },
    async execute(rawArgs, exec) {
      return runAdminTool(runtime, 'ctx_stats', async () => {
        const args = expectArgs('ctx_stats', rawArgs);
        rejectUnknownKeys('ctx_stats', args, ['scope', 'since', 'until']);
        const scopeKind = readEnumArg('ctx_stats', args, 'scope', ['workspace', 'session'] as const, 'workspace');
        const since = readIsoTimestamp('ctx_stats', args, 'since');
        const until = readIsoTimestamp('ctx_stats', args, 'until');
        if (since !== undefined && until !== undefined && Date.parse(since) > Date.parse(until)) {
          throw new AdapterError('INVALID_ARGUMENT', 'ctx_stats: "since" must not be after "until"');
        }
        const scope = resolveToolScope(runtime, exec);
        const report = await runtime.tessera.stats({
          workspaceId: scope.workspaceId,
          ...(scopeKind === 'session' ? { sessionId: scope.sessionId } : {}),
          ...(since === undefined ? {} : { from: since }),
          ...(until === undefined ? {} : { to: until }),
        });
        const value: StatsValue = {
          workspaceId: report.workspaceId,
          generatedAt: report.generatedAt,
          counts: {
            artifacts: report.counts.artifacts,
            captures: report.counts.captures,
            deduplicated: report.counts.deduplicated,
            replaced: report.counts.replaced,
            searches: report.counts.searches,
            retrievals: report.counts.retrievals,
            checkpoints: report.counts.checkpoints,
            fallbacks: report.counts.fallbacks,
            errors: report.counts.errors,
          },
          bytes: {
            stored: report.bytes.stored,
            displayed: report.bytes.displayed,
            avoidedGross: report.bytes.avoidedGross,
          },
          tokens: {
            avoidedGrossEstimate: report.tokens.avoidedGrossEstimate,
            retrievalCostEstimate: report.tokens.retrievalCostEstimate,
            netAvoidedEstimate: report.tokens.netAvoidedEstimate,
          },
          ...(report.usage === undefined ? {} : { usage: { ...report.usage } }),
        };
        return value;
      });
    },
  };
}

function buildDoctorTool(runtime: AdapterRuntime, toolNames: readonly string[]): ToolDefinitionLike {
  return {
    name: 'ctx_doctor',
    description: 'Admin (opt-in): report adapter config, registered tools, capture/resume settings, workspace resolution, core and local-store (or remote) health, plus bounded diagnostics counters and recent events. Never throws for store/remote unavailability; returns ok:false with a reason.',
    parameters: DOCTOR_PARAMETERS,
    host: 'independent',
    output: {
      schema: DOCTOR_OUTPUT_SCHEMA,
      render(_args, rawValue) {
        return [{ type: 'text', text: renderDoctorText(rawValue as DoctorValue) }];
      },
    },
    async execute(rawArgs, exec) {
      return runAdminTool(runtime, 'ctx_doctor', async () => {
        const args = expectArgs('ctx_doctor', rawArgs);
        rejectUnknownKeys('ctx_doctor', args, ['verbose']);
        const verbose = readBooleanArg('ctx_doctor', args, 'verbose', false);
        const { config, bridge, diagnostics } = runtime;

        const checks: DoctorCheckValue[] = [];
        const workspace = runtime.resolveWorkspace(agentOfExec(exec)?.session);
        checks.push({
          name: 'adapter',
          ok: true,
          detail: `plugin=tessera-dsh version=${PLUGIN_VERSION} mode=${bridge.mode} execToolEnabled=false executionDecision=disabled-by-default`,
        });
        checks.push({
          name: 'config',
          ok: true,
          detail: boundText(
            `workspaceMapping=${config.workspaceId === null ? 'cwd' : 'override'} principal=${config.principalId} captureEnabled=${config.captureEnabled} replaceLargeResults=${config.replaceLargeResults} adminTools=${config.adminTools} unknownKeys=${config.unknownKeys.length === 0 ? 'none' : config.unknownKeys.join(',')}`,
            240,
          ),
        });
        checks.push({ name: 'tools', ok: true, detail: `registered=${toolNames.join(',') || 'none'}` });
        checks.push({
          name: 'capture',
          ok: true,
          detail: boundText(
            `enabled=${config.captureEnabled} minChars=${config.captureMinChars} replace=${config.replaceLargeResults} previewChars=${config.replacePreviewChars} excludeTools=${config.excludeTools.length === 0 ? 'none' : config.excludeTools.join(',')} hardExcluded=ctx_*,run_code ptcNested=${config.capturePtcNested ? (config.replacePtcNested ? 'replace' : 'capture-only') : 'pass-through'} ledgerRetrieval=${config.ledgerRetrieval}`,
            240,
          ),
        });
        checks.push({
          name: 'resume-note',
          ok: true,
          detail: `enabled=${config.resumeNoteEnabled} maxChars=${config.resumeNoteMaxChars} timeoutMs=${config.resumeNoteTimeoutMs} onCompaction=off`,
        });
        checks.push({
          name: 'execution',
          ok: true,
          detail: 'ctx_execute=absent decision=disabled-by-default execToolEnabled=false',
        });
        checks.push({
          name: 'workspace',
          ok: workspace !== null,
          detail: workspace === null
            ? 'unresolved: no working directory is recorded for this session and no workspaceId override is configured'
            : `workspace=${workspace.workspaceId} source=${workspace.source}${workspace.hostId === null ? '' : ` host=${workspace.hostId}`}`,
        });

        const coreReport = await bridge.doctorReport();
        for (const check of coreReport.checks) {
          checks.push({
            name: `core:${check.name}`,
            ok: check.ok,
            ...(check.detail === undefined ? {} : { detail: boundText(check.detail, 200) }),
          });
        }
        if (bridge.mode === 'local') {
          const storeResult = await bridge.storeDiagnostics();
          if (!storeResult.available || storeResult.diagnostics === undefined) {
            checks.push({
              name: 'store',
              ok: false,
              detail: boundText(`${storeResult.errorCode ?? 'UNAVAILABLE'}: ${storeResult.errorMessage ?? 'local store diagnostics unavailable'}`, 240),
            });
          } else {
            const d = storeResult.diagnostics;
            checks.push({
              name: 'store:backend',
              ok: d.ok,
              detail: `${d.backend.content}/${d.backend.repository}/${d.backend.search}/${d.backend.changeLog}`,
            });
            for (const check of d.checks) {
              checks.push({
                name: `store:${check.name}`,
                ok: check.ok,
                ...(check.detail === undefined ? {} : { detail: boundText(check.detail, 200) }),
              });
            }
            checks.push({
              name: 'store:counts',
              ok: d.ok && d.missingContentFiles === 0 && d.corruptContentFiles === 0,
              detail: boundText(
                `schema=${d.schemaVersion}/${d.expectedSchemaVersion} journal=${d.journalMode} foreignKeys=${d.foreignKeys} synchronous=${d.synchronous} fts5=${d.fts5} artifacts=${d.artifacts} contents=${d.contents} chunks=${d.chunks} files=${d.contentFiles} orphan=${d.orphanContentFiles} missing=${d.missingContentFiles} corrupt=${d.corruptContentFiles} pendingCleanup=${d.pendingCleanup}`,
                240,
              ),
            });
          }
        } else {
          checks.push({
            name: 'remote',
            ok: coreReport.ok,
            detail: boundText(`url=${bridge.remoteUrl} timeoutMs=${config.remoteTimeoutMs}`, 240),
          });
        }

        const ok = checks.every((check) => check.ok);
        const limit = verbose ? Math.min(50, diagnostics.maxEntries) : 10;
        const snapshot = diagnostics.snapshot(limit);
        const value: DoctorValue = {
          ok,
          mode: bridge.mode,
          dataDir: bridge.dataDir,
          remoteUrl: bridge.remoteUrl,
          checks,
          counters: snapshot.counters.map((item) => ({ name: item.name, count: item.count })),
          events: snapshot.events.map((event) => ({ seq: event.seq, at: event.at, kind: event.kind, summary: event.summary })),
          retained: snapshot.retained,
          dropped: snapshot.dropped,
        };
        return value;
      });
    },
  };
}

const PURGE_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    artifactIds: {
      type: 'array',
      description: 'Explicit artifact ids to purge (1-100).',
      items: { type: 'string' },
    },
    before: { type: 'string', description: 'Remove artifacts created strictly before this ISO-8601 timestamp.' },
    everything: { type: 'boolean', description: 'Purge every artifact in this workspace (must be used alone).' },
    dryRun: { type: 'boolean', description: 'Report what would be removed without deleting (default true). A real purge requires dryRun: false AND confirm: true.' },
    confirm: { type: 'boolean', description: 'Explicit confirmation required together with dryRun: false for a real purge.' },
  },
  additionalProperties: false,
};

const PURGE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    workspaceId: { type: 'string' },
    dryRun: { type: 'boolean' },
    requestedDryRun: { type: 'boolean' },
    confirmed: { type: 'boolean' },
    forcedDryRun: { type: 'boolean' },
    artifactsRemoved: { type: 'integer' },
    chunksRemoved: { type: 'integer' },
    bytesReleased: { type: 'integer' },
    reason: { type: 'string' },
    note: { type: 'string' },
  },
  required: ['ok', 'workspaceId', 'dryRun', 'requestedDryRun', 'confirmed', 'forcedDryRun', 'artifactsRemoved', 'chunksRemoved', 'bytesReleased', 'reason', 'note'],
  additionalProperties: false,
};

interface PurgeValue {
  ok: true;
  workspaceId: string;
  dryRun: boolean;
  requestedDryRun: boolean;
  confirmed: boolean;
  forcedDryRun: boolean;
  artifactsRemoved: number;
  chunksRemoved: number;
  bytesReleased: number;
  reason: string;
  note: string;
}

function renderPurgeText(value: PurgeValue): string {
  const lines = [
    `Tessera purge — workspace ${boundInline(value.workspaceId, 96)}: ${value.dryRun ? 'DRY RUN (nothing deleted)' : 'REAL PURGE'}`,
    `reason: ${value.reason}`,
    `artifacts: ${value.artifactsRemoved} ${value.dryRun ? 'would be removed' : 'removed'}; chunks: ${value.chunksRemoved}; bytes: ${value.bytesReleased}`,
    value.note,
  ];
  if (value.forcedDryRun) lines.push('No data was deleted: pass dryRun: false and confirm: true to purge for real.');
  return lines.join('\n');
}

function buildPurgeTool(runtime: AdapterRuntime): ToolDefinitionLike {
  return {
    name: 'ctx_purge',
    description: 'Admin (opt-in): purge artifacts (and their content files/chunks) from this workspace by explicit ids, before a timestamp, or everything. DANGEROUS: defaults to a dry run; a real purge requires dryRun: false AND confirm: true. Checkpoints and DSH session logs are never touched.',
    parameters: PURGE_PARAMETERS,
    host: 'independent',
    output: {
      schema: PURGE_OUTPUT_SCHEMA,
      render(_args, rawValue) {
        return [{ type: 'text', text: renderPurgeText(rawValue as PurgeValue) }];
      },
    },
    async execute(rawArgs, exec) {
      return runAdminTool(runtime, 'ctx_purge', async () => {
        const args = expectArgs('ctx_purge', rawArgs);
        rejectUnknownKeys('ctx_purge', args, ['artifactIds', 'before', 'everything', 'dryRun', 'confirm']);
        const everything = readBooleanArg('ctx_purge', args, 'everything', false);
        const requestedDryRun = readBooleanArg('ctx_purge', args, 'dryRun', true);
        const confirm = readBooleanArg('ctx_purge', args, 'confirm', false);
        const before = readIsoTimestamp('ctx_purge', args, 'before');
        let artifactIds: string[] | undefined;
        if (args.artifactIds !== undefined) {
          if (!Array.isArray(args.artifactIds)) throw new AdapterError('INVALID_ARGUMENT', 'ctx_purge: "artifactIds" must be an array of strings');
          if (args.artifactIds.length === 0) throw new AdapterError('INVALID_ARGUMENT', 'ctx_purge: "artifactIds" must not be empty when supplied');
          if (args.artifactIds.length > PURGE_MAX_ARTIFACT_IDS) {
            throw new AdapterError('INVALID_ARGUMENT', `ctx_purge: "artifactIds" has ${args.artifactIds.length} entries; the limit is ${PURGE_MAX_ARTIFACT_IDS}`);
          }
          const ids: string[] = [];
          for (let index = 0; index < args.artifactIds.length; index += 1) {
            const item = args.artifactIds[index];
            if (typeof item !== 'string' || item.trim().length === 0) {
              throw new AdapterError('INVALID_ARGUMENT', `ctx_purge: artifactIds[${index}] must be a non-empty string`);
            }
            const id = item.trim();
            if (id.length > ARTIFACT_ID_MAX_CHARS) {
              throw new AdapterError('INVALID_ARGUMENT', `ctx_purge: artifactIds[${index}] is ${id.length} characters; the limit is ${ARTIFACT_ID_MAX_CHARS}`);
            }
            if (!ids.includes(id)) ids.push(id);
          }
          artifactIds = ids;
        }
        if (everything && (artifactIds !== undefined || before !== undefined)) {
          throw new AdapterError('INVALID_ARGUMENT', 'ctx_purge: "everything: true" cannot be combined with "artifactIds" or "before"');
        }
        if (!everything && artifactIds === undefined && before === undefined) {
          throw new AdapterError('INVALID_ARGUMENT', 'ctx_purge: supply one of "artifactIds", "before", or "everything: true"');
        }

        let effectiveDryRun: boolean;
        let reason: string;
        if (requestedDryRun) {
          effectiveDryRun = true;
          reason = args.dryRun === true ? 'dry run requested' : 'dry run by default (pass dryRun: false and confirm: true to purge)';
        } else if (confirm) {
          effectiveDryRun = false;
          reason = 'real purge confirmed (dryRun: false, confirm: true)';
        } else {
          effectiveDryRun = true;
          reason = 'dryRun: false requires confirm: true; forced dry run';
        }

        const scope = resolveToolScope(runtime, exec);
        const report = await runtime.tessera.purge({
          workspaceId: scope.workspaceId,
          principalId: scope.principalId,
          ...(artifactIds === undefined ? {} : { artifactIds }),
          ...(before === undefined ? {} : { before }),
          ...(everything ? { everything: true } : {}),
          dryRun: effectiveDryRun,
        });
        const value: PurgeValue = {
          ok: true,
          workspaceId: report.workspaceId,
          dryRun: report.dryRun,
          requestedDryRun,
          confirmed: confirm,
          forcedDryRun: requestedDryRun === false && effectiveDryRun === true,
          artifactsRemoved: report.artifactsRemoved,
          chunksRemoved: report.chunksRemoved,
          bytesReleased: report.bytesReleased,
          reason,
          note: 'Scope is this workspace only; checkpoints and DSH session logs are not touched. The ledger and change log keep their append-only history (purged artifacts get tombstones).',
        };
        runtime.diagnostics.record('purge', {
          dryRun: value.dryRun,
          artifactsRemoved: value.artifactsRemoved,
          chunksRemoved: value.chunksRemoved,
          bytesReleased: value.bytesReleased,
          workspaceId: scope.workspaceId,
        });
        return value;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Tool sets
// ---------------------------------------------------------------------------

export interface ToolBuildDeps {
  readonly runtime: AdapterRuntime;
  /** All tool names this plugin registers (for ctx_doctor); defaults to the default surface. */
  readonly toolNames?: readonly string[];
}

/** Default tool surface: `ctx_search`, `ctx_get`, `ctx_resume` (no admin, no execution). */
export function buildDefaultTools(deps: ToolBuildDeps): ToolDefinitionLike[] {
  const { runtime } = deps;
  return [buildSearchTool(runtime), buildGetTool(runtime), buildResumeTool(runtime)];
}

/** Opt-in admin surface: `ctx_stats`, `ctx_doctor`, `ctx_purge` (registered only with `adminTools: true`). */
export function buildAdminTools(deps: ToolBuildDeps): ToolDefinitionLike[] {
  const { runtime } = deps;
  const toolNames = deps.toolNames ?? ['ctx_search', 'ctx_get', 'ctx_resume', 'ctx_stats', 'ctx_doctor', 'ctx_purge'];
  return [buildStatsTool(runtime), buildDoctorTool(runtime, toolNames), buildPurgeTool(runtime)];
}
