/**
 * Fake-context test harness for the production Tessera DSH adapter.
 *
 * It models only the DSH 0.3.0-rc.4 surfaces the adapter uses:
 * - `ctx.tools.register(tool)` returning a disposer;
 * - `ctx.on(event, listener)` returning a disposer;
 * - `ctx.effect(setup, label)` collecting the disposer; `dispose()` runs them
 *   in reverse registration order (Cordis semantics);
 * - `ctx.get('workingDirectory')` optional service;
 * - `ctx.logger` capturing bounded warnings/info.
 *
 * It also provides a store reader (a second SQLite handle on the same dataDir),
 * a fetch stub for remote-mode tests, and JSON-schema subset validators
 * mirroring `dsh-tools/src/json-schema.ts` and
 * `dsh-tools/src/entries.ts` (`assertToolDefinition`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { Artifact, Checkpoint, CheckpointInput, ContentBlock, IngestInput, IngestResult, LedgerEntry } from '@agenticos/tessera-core';
import { createSqliteTessera, type SqliteTesseraHandle } from '@agenticos/tessera-store-sqlite';
import { apply as applyPlugin } from '../src/index.js';
import { resolveWorkspace } from '../src/workspace.js';
import type {
  AgentCreatedPayloadLike,
  AgentLike,
  ContentBlockLike,
  LoggerLike,
  PluginContextLike,
  PostToolDecisionLike,
  SessionEventLike,
  SessionLike,
  ToolDefinitionLike,
  ToolExecutionLike,
  ToolExecutionResultLike,
  WorkingDirectoryServiceLike,
} from '../src/types.js';

// ---------------------------------------------------------------------------
// Fake Cordis/DSH context
// ---------------------------------------------------------------------------

type Listener = (...args: any[]) => any;

export interface RecordedListener {
  event: string;
  listener: Listener;
  options?: { prepend?: boolean };
}

export interface RecordedEffect {
  label: string;
  dispose: () => unknown;
}

export class FakeContext {
  readonly registered: ToolDefinitionLike[] = [];
  readonly listeners: RecordedListener[] = [];
  readonly effects: RecordedEffect[] = [];
  readonly services = new Map<string, unknown>();
  readonly warnings: string[] = [];
  readonly infos: string[] = [];
  readonly disposeErrors: unknown[] = [];
  disposed = false;

  readonly tools = {
    register: (tool: ToolDefinitionLike): (() => void) => {
      if (this.registered.some((candidate) => candidate.name === tool.name)) {
        throw new Error(`tool "${tool.name}" is already registered`);
      }
      this.registered.push(tool);
      return (): void => {
        const index = this.registered.indexOf(tool);
        if (index >= 0) this.registered.splice(index, 1);
      };
    },
  };

  readonly logger: LoggerLike = {
    warn: (message: string): void => {
      this.warnings.push(message);
    },
    info: (message: string): void => {
      this.infos.push(message);
    },
    error: (message: string): void => {
      this.warnings.push(message);
    },
  };

  on = (event: string, listener: Listener, options?: { prepend?: boolean }): (() => void) => {
    const entry: RecordedListener = { event, listener, ...(options === undefined ? {} : { options }) };
    this.listeners.push(entry);
    return (): void => {
      const index = this.listeners.indexOf(entry);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  };

  effect(setup: () => unknown, label = 'anonymous'): () => void {
    const produc = setup();
    if (typeof produc !== 'function') throw new Error(`effect "${label}" setup did not return a disposer`);
    const entry: RecordedEffect = { label, dispose: produc as () => unknown };
    this.effects.push(entry);
    return (): void => {
      const index = this.effects.indexOf(entry);
      if (index >= 0) this.effects.splice(index, 1);
    };
  }

  get(name: string): unknown {
    return this.services.get(name);
  }

  registerService(name: string, service: unknown): void {
    this.services.set(name, service);
  }

  listenersFor(event: string): RecordedListener[] {
    return this.listeners.filter((entry) => entry.event === event);
  }

  tool(name: string): ToolDefinitionLike {
    const found = this.registered.find((candidate) => candidate.name === name);
    if (found === undefined) throw new Error(`tool "${name}" was not registered (registered: ${this.registered.map((t) => t.name).join(', ') || 'none'})`);
    return found;
  }

  hasTool(name: string): boolean {
    return this.registered.some((candidate) => candidate.name === name);
  }

  postExecute(): RecordedListener {
    const found = this.listenersFor('tools/post-execute').find((entry) => entry.options?.prepend !== true);
    if (found === undefined) throw new Error('missing default tools/post-execute listener');
    return found;
  }

  toolResultObserver(): RecordedListener {
    const found = this.listenersFor('tools/result')[0];
    if (found === undefined) throw new Error('missing tools/result listener');
    return found;
  }

  created(): RecordedListener {
    const found = this.listenersFor('agent/created')[0];
    if (found === undefined) throw new Error('missing agent/created listener');
    return found;
  }

  sessionEvent(): RecordedListener {
    const found = this.listenersFor('session/event')[0];
    if (found === undefined) throw new Error('missing session/event listener');
    return found;
  }

  /** Run effect disposers in reverse registration order (Cordis fiber teardown). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (let index = this.effects.length - 1; index >= 0; index -= 1) {
      const effect = this.effects[index];
      if (effect === undefined) continue;
      try {
        await effect.dispose();
      } catch (error) {
        this.disposeErrors.push(error);
      }
    }
    this.effects.length = 0;
    this.listeners.length = 0;
    this.registered.length = 0;
  }
}

export function applyTo(ctx: FakeContext, config?: unknown): void {
  applyPlugin(ctx as unknown as PluginContextLike, config);
}

// ---------------------------------------------------------------------------
// Temp directories + store reader
// ---------------------------------------------------------------------------

export interface TempWorkspace {
  readonly dir: string;
  cleanup(): void;
}

export function makeTempDir(prefix = 'tessera-dsh-test-'): TempWorkspace {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface StoreReader {
  readonly store: SqliteTesseraHandle;
  readonly tessera: SqliteTesseraHandle['tessera'];
  close(): Promise<void>;
  ledger(workspaceId: string, options?: { sessionId?: string }): Promise<LedgerEntry[]>;
  artifacts(workspaceId: string): Promise<Artifact[]>;
  checkpoint(workspaceId: string, sessionId: string): Promise<Checkpoint | null>;
  ingest(input: Omit<IngestInput, 'principalId'> & { principalId?: string }): Promise<IngestResult>;
  saveCheckpoint(input: Omit<CheckpointInput, 'principalId'> & { principalId?: string }): Promise<Checkpoint>;
}

/**
 * Open a second in-process SQLite handle on the same dataDir for assertions and seeding.
 *
 * It uses `createSqliteTessera` (not a bare port handle) so seeding goes through the store's
 * shared per-path operation queue. A test must not open a *new* synchronous handle while the
 * plugin handle may be mid-transaction: `DatabaseSync` busy-waits on the JS thread and would
 * block the event loop that has to finish the other connection's transaction. Seeding through
 * this already-open handle avoids that in-process deadlock.
 */
export async function openReader(dataDir: string): Promise<StoreReader> {
  const handle = createSqliteTessera({ dataDir });
  return {
    store: handle,
    tessera: handle.tessera,
    close: () => handle.close(),
    ledger: (workspaceId, options) => handle.ports.ledger.list(workspaceId, options),
    artifacts: (workspaceId) => handle.ports.artifacts.listByWorkspace(workspaceId),
    checkpoint: async (workspaceId, sessionId) => (await handle.ports.checkpoints.latest({ workspaceId, sessionId })) ?? null,
    ingest: (input) => handle.tessera.ingest({ principalId: 'dsh', ...input }),
    saveCheckpoint: (input) => handle.tessera.saveCheckpoint({ principalId: 'dsh', ...input }),
  };
}

type SeedTarget = StoreReader | string;

function seededHandle(target: SeedTarget): { tessera: SqliteTesseraHandle['tessera']; close?: () => Promise<void> } {
  if (typeof target !== 'string') return { tessera: target.tessera };
  const handle = createSqliteTessera({ dataDir: target });
  return { tessera: handle.tessera, close: () => handle.close() };
}

/** Seed one artifact directly through the reader handle (or a standalone handle when given a dataDir). */
export async function seedIngest(
  target: SeedTarget,
  input: Omit<IngestInput, 'principalId'> & { principalId?: string },
): Promise<IngestResult> {
  const { tessera, close } = seededHandle(target);
  try {
    return await tessera.ingest({ principalId: 'dsh', ...input });
  } finally {
    if (close !== undefined) await close();
  }
}

/** Seed one checkpoint directly through the reader handle (or a standalone handle when given a dataDir). */
export async function seedCheckpoint(
  target: SeedTarget,
  input: Omit<CheckpointInput, 'principalId'> & { principalId?: string },
): Promise<Checkpoint> {
  const { tessera, close } = seededHandle(target);
  try {
    return await tessera.saveCheckpoint({ principalId: 'dsh', ...input });
  } finally {
    if (close !== undefined) await close();
  }
}

export function textContent(texts: string[]): ContentBlock[] {
  return texts.map((text) => ({ kind: 'text', text }));
}

/** Poll until `probe` returns a defined value (used for background ledger writes). */
export async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs = 2_000): Promise<T> {
  const startedAt = Date.now();
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Wait for ledger entries matching a predicate (background adapter writes). */
export async function waitForLedger(
  reader: StoreReader,
  workspaceId: string,
  predicate: (entry: LedgerEntry) => boolean,
  options: { sessionId?: string; minCount?: number } = {},
): Promise<LedgerEntry[]> {
  const minCount = options.minCount ?? 1;
  return waitFor(async () => {
    const entries = await reader.ledger(workspaceId, options.sessionId === undefined ? undefined : { sessionId: options.sessionId });
    const matched = entries.filter(predicate);
    return matched.length >= minCount ? matched : undefined;
  });
}

// ---------------------------------------------------------------------------
// Agent / execution / event builders
// ---------------------------------------------------------------------------

export interface TestAgent extends AgentLike {
  readonly id: string;
  readonly injected: unknown[];
  readonly session: { id: string; header: { id: string; cwd?: string } };
}

export function makeAgent(
  id: string,
  options: { cwd?: string; sessionId?: string; inject?: (message: unknown) => unknown; noInjector?: boolean } = {},
): TestAgent {
  const injected: unknown[] = [];
  const agent: Record<string, unknown> = {
    id,
    session: {
      id: options.sessionId ?? id,
      header: { id: options.sessionId ?? id, ...(options.cwd === undefined ? {} : { cwd: options.cwd }) },
    },
    injected,
  };
  if (options.noInjector !== true) {
    agent.inject = options.inject ?? ((message: unknown): unknown => {
      injected.push(message);
      return undefined;
    });
  }
  return agent as unknown as TestAgent;
}

export function makeExec(
  agent: AgentLike | undefined,
  overrides: Partial<ToolExecutionLike> = {},
): ToolExecutionLike {
  return {
    name: 'read',
    callId: 'call_1',
    arguments: {},
    ...(agent === undefined ? {} : { agent }),
    ...overrides,
  };
}

export function textResult(text: string, overrides: Partial<ToolExecutionResultLike> = {}): ToolExecutionResultLike {
  return { isError: false, content: [{ type: 'text', text }], ...overrides };
}

export function blocksResult(
  content: ContentBlockLike[],
  overrides: Partial<ToolExecutionResultLike> = {},
): ToolExecutionResultLike {
  return { isError: false, content, ...overrides };
}

export function largeText(chars: number, marker = 'MARKER'): string {
  const body = `${marker} ${'abcdefghij'.repeat(Math.ceil(chars / 10))}`;
  return body.slice(0, chars);
}

/** Invoke the default post-execute listener with `next()` resolving to `decision` (or throwing). */
export async function invokePost(
  ctx: FakeContext,
  exec: ToolExecutionLike,
  result: ToolExecutionResultLike,
  options: { decision?: PostToolDecisionLike; nextError?: unknown } = {},
): Promise<{ returned: PostToolDecisionLike; nextCalls: number }> {
  let nextCalls = 0;
  const decision = options.decision ?? { kind: 'accept' };
  const next = async (): Promise<PostToolDecisionLike> => {
    nextCalls += 1;
    if (options.nextError !== undefined) throw options.nextError;
    return decision;
  };
  const returned = await ctx.postExecute().listener(exec, result, next) as PostToolDecisionLike;
  return { returned, nextCalls };
}

export async function invokeCreated(ctx: FakeContext, payload: AgentCreatedPayloadLike): Promise<undefined> {
  const returned = await ctx.created().listener(payload) as undefined;
  return returned;
}

export function invokeSessionEvent(ctx: FakeContext, session: SessionLike, event: SessionEventLike): undefined {
  return ctx.sessionEvent().listener(session, event) as undefined;
}

export function invokeToolResult(ctx: FakeContext, exec: ToolExecutionLike, result: ToolExecutionResultLike): undefined {
  return ctx.toolResultObserver().listener(exec, result) as undefined;
}

/** Build a fake `workingDirectory` service backed by a map of session id → cwd. */
export function fakeWorkingDirectory(
  entries: Record<string, string | { cwd: string; hostId?: string }>,
  options: { defaultDirectory?: string } = {},
): WorkingDirectoryServiceLike {
  return {
    get(session: SessionLike): string | undefined {
      const sessionId = session.id ?? session.header?.id ?? '';
      const entry = entries[sessionId];
      if (typeof entry === 'string') return entry;
      if (entry !== undefined && entry.hostId === undefined) return entry.cwd;
      if (options.defaultDirectory !== undefined) return options.defaultDirectory;
      return undefined;
    },
    host(session: SessionLike): { id: string; cwd: string } | undefined {
      const sessionId = session.id ?? session.header?.id ?? '';
      const entry = entries[sessionId];
      if (entry !== undefined && typeof entry === 'object' && typeof entry.hostId === 'string') {
        return { id: entry.hostId, cwd: entry.cwd };
      }
      return undefined;
    },
  };
}

/** Workspace id resolution for a cwd (default realpath behavior, matching the adapter). */
export function expectedWorkspaceId(cwd: string): string {
  const resolved = resolveWorkspace({ header: { cwd } }, { config: { workspaceId: null }, workingDirectory: null });
  if (resolved === null) throw new Error(`could not resolve workspace for ${cwd}`);
  return resolved.workspaceId;
}

// ---------------------------------------------------------------------------
// Remote-mode fetch stub
// ---------------------------------------------------------------------------

export interface StubCall {
  op: string;
  body: any;
  url: string;
  authorization: string | null;
  signal?: AbortSignal;
}

export type StubHandler = (body: any, call: StubCall) => Response | Promise<Response>;

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function okResponse(result: unknown): Response {
  return jsonResponse({ ok: true, result });
}

export function failureResponse(code: string, message: string, retryable = false, status = 200): Response {
  return jsonResponse({ ok: false, error: { code, message, retryable } }, status);
}

/** Install a `globalThis.fetch` stub for the Tessera remote client; call `vi.unstubAllGlobals()` in afterEach. */
export function installFetchStub(handlers: Record<string, StubHandler>): { calls: StubCall[]; handler: StubHandler } {
  const calls: StubCall[] = [];
  const fetchStub = async (input: any, init?: any): Promise<Response> => {
    let url = '';
    if (typeof input === 'string') url = input;
    else if (input !== null && typeof input === 'object' && typeof input.url === 'string') url = input.url;
    else url = String(input);
    let op = '';
    try {
      op = new URL(url).pathname.split('/v1/ops/')[1] ?? '';
    } catch {
      op = '';
    }
    const headers = init?.headers ?? {};
    const authorization = typeof headers.Authorization === 'string'
      ? headers.Authorization
      : typeof headers.authorization === 'string'
        ? headers.authorization
        : null;
    let body: any;
    if (typeof init?.body === 'string') body = JSON.parse(init.body);
    const call: StubCall = { op, body, url, authorization, ...(init?.signal === undefined ? {} : { signal: init.signal }) };
    calls.push(call);
    const handler = handlers[op];
    if (handler === undefined) {
      return failureResponse('INTERNAL', `stub: no handler for operation "${op}"`, false, 500);
    }
    return handler(body, call);
  };
  vi.stubGlobal('fetch', fetchStub as unknown as typeof fetch);
  return { calls, handler: fetchStub };
}

/** A handler that never settles until the client's abort signal fires (for timeout tests). */
export function hangingHandler(): StubHandler {
  return (_body, call) => new Promise<Response>((_resolve, reject) => {
    const fail = (): void => {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      reject(error);
    };
    if (call.signal?.aborted === true) fail();
    else call.signal?.addEventListener('abort', fail, { once: true });
  });
}

/** A handler that simulates an unreachable service (fetch rejection). */
export function unreachableHandler(): StubHandler {
  return () => Promise.reject(new TypeError('fetch failed'));
}

export function remoteArtifact(options: {
  id: string;
  workspaceId: string;
  text?: string;
  tool?: string;
  callId?: string;
  sessionId?: string;
  blockKinds?: string[];
  byteSize?: number;
  createdAt?: string;
  hasStructuredData?: boolean;
  hasBinary?: boolean;
}): Record<string, unknown> {
  const createdAt = options.createdAt ?? '2026-12-18T00:00:00.000Z';
  return {
    id: options.id,
    workspaceId: options.workspaceId,
    contentHash: 'sha256:test',
    byteSize: options.byteSize ?? Buffer.byteLength(options.text ?? '', 'utf8'),
    estimatedTokens: Math.ceil((options.byteSize ?? Buffer.byteLength(options.text ?? '', 'utf8')) / 4),
    blockKinds: options.blockKinds ?? ['text'],
    hasStructuredData: options.hasStructuredData === true,
    hasBinary: options.hasBinary === true,
    origin: {
      workspaceId: options.workspaceId,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      principalId: 'dsh',
      source: {
        kind: 'tool',
        name: options.tool ?? 'read',
        ...(options.callId === undefined ? {} : { callId: options.callId }),
      },
      createdAt,
    },
    searchable: true,
    createdAt,
  };
}

export function remoteIngestResult(options: Parameters<typeof remoteArtifact>[0] & { searchable?: boolean; created?: boolean; deduplicated?: boolean }): Record<string, unknown> {
  return {
    artifact: remoteArtifact(options),
    created: options.created ?? true,
    deduplicated: options.deduplicated ?? false,
    searchable: options.searchable ?? true,
  };
}

export function remoteGetResult(options: Parameters<typeof remoteArtifact>[0] & { text?: string; blocks?: unknown[] }): Record<string, unknown> {
  const text = options.text ?? '';
  return {
    artifact: remoteArtifact(options),
    blocks: options.blocks ?? [{ kind: 'text', text }],
    totalBlocks: options.blocks?.length ?? 1,
    truncated: false,
  };
}

export function remoteSearchResult(hits: Array<{
  artifactId: string;
  snippet: string;
  tool?: string;
  callId?: string;
  sessionId?: string;
  chunkId?: string;
  ordinal?: number;
  score?: number;
  start?: number;
  end?: number;
  sourcePath?: Array<string | number>;
  createdAt?: string;
  workspaceId?: string;
}>): Record<string, unknown> {
  return {
    hits: hits.map((hit, index) => ({
      chunkId: hit.chunkId ?? `chunk_${index + 1}`,
      artifactId: hit.artifactId,
      ...(hit.sessionId === undefined ? {} : { sessionId: hit.sessionId }),
      ordinal: hit.ordinal ?? index,
      score: hit.score ?? 1,
      snippet: hit.snippet,
      sourcePath: hit.sourcePath ?? ['blocks', 0],
      ...(hit.start === undefined ? {} : { start: hit.start }),
      ...(hit.end === undefined ? {} : { end: hit.end }),
      source: {
        kind: 'tool',
        name: hit.tool ?? 'read',
        ...(hit.callId === undefined ? {} : { callId: hit.callId }),
      },
      createdAt: hit.createdAt ?? '2026-12-18T00:00:00.000Z',
    })),
    truncated: false,
    estimatedTokens: hits.reduce((sum, hit) => sum + Math.ceil(Array.from(hit.snippet).length / 4), 0),
  };
}

export function remoteCheckpoint(options: {
  id?: string;
  workspaceId: string;
  sessionId: string;
  revision: number;
  title?: string;
  items: Array<{ id: string; kind: string; text: string; evidence?: unknown[] }>;
  updatedAt?: string;
}): Record<string, unknown> {
  const updatedAt = options.updatedAt ?? '2026-12-18T00:00:00.000Z';
  return {
    id: options.id ?? `ckpt_${options.revision}`,
    workspaceId: options.workspaceId,
    sessionId: options.sessionId,
    revision: options.revision,
    ...(options.title === undefined ? {} : { title: options.title }),
    items: options.items,
    createdBy: 'dsh',
    createdAt: updatedAt,
    updatedAt,
  };
}

/** Standard remote-mode handlers for a successful capture + optional search. */
export function remoteCaptureHandlers(options: {
  workspaceId: string;
  sessionId: string;
  tool?: string;
  callId?: string;
  text: string;
  artifactId?: string;
}): Record<string, StubHandler> {
  const artifactId = options.artifactId ?? 'art_remote_1';
  return {
    ingest: () => okResponse(remoteIngestResult({
      id: artifactId,
      workspaceId: options.workspaceId,
      text: options.text,
      tool: options.tool ?? 'read',
      callId: options.callId ?? 'call_1',
      sessionId: options.sessionId,
      byteSize: Buffer.byteLength(options.text, 'utf8'),
    })),
    get: () => okResponse(remoteGetResult({
      id: artifactId,
      workspaceId: options.workspaceId,
      text: options.text,
      tool: options.tool ?? 'read',
      callId: options.callId ?? 'call_1',
      sessionId: options.sessionId,
      byteSize: Buffer.byteLength(options.text, 'utf8'),
    })),
    record: (body) => okResponse({ id: 'ledger_remote', outcome: 'ok', at: '2026-12-18T00:00:00.000Z', ...body }),
  };
}

// ---------------------------------------------------------------------------
// JSON-schema subset validation (mirrors dsh-tools/src/json-schema.ts)
// ---------------------------------------------------------------------------

const CONSTRAINT_KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']);
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples']);
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const ONE_OF_SIBLINGS = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const'];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLosslessJson(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isLosslessJson);
  if (isPlainRecord(value)) return Object.values(value).every(isLosslessJson);
  return false;
}

/**
 * Validate one raw schema against the enforced DSH JSON-schema subset.
 * Returns a list of violations (empty = valid). Mirrors `assertSupportedJsonSchema`.
 */
export function validateSupportedSchema(schema: unknown): string[] {
  const violations: string[] = [];
  const seen = new Set<object>();
  const walk = (node: unknown, path: string): void => {
    if (!isPlainRecord(node)) {
      violations.push(`${path} must be a schema object`);
      return;
    }
    if (seen.has(node)) {
      violations.push(`${path} is circular`);
      return;
    }
    seen.add(node);
    try {
      for (const key of Object.keys(node)) {
        if (CONSTRAINT_KEYWORDS.has(key) || ANNOTATION_KEYWORDS.has(key)) continue;
        violations.push(`${path}.${key} is not a supported keyword`);
      }
      if (Object.hasOwn(node, 'description') && typeof node.description !== 'string') violations.push(`${path}.description must be a string`);
      if (Object.hasOwn(node, 'title') && typeof node.title !== 'string') violations.push(`${path}.title must be a string`);
      if (Object.hasOwn(node, 'default') && !isLosslessJson(node.default)) violations.push(`${path}.default must be lossless JSON`);
      if (Object.hasOwn(node, 'examples') && !isLosslessJson(node.examples)) violations.push(`${path}.examples must be lossless JSON`);

      const hasType = Object.hasOwn(node, 'type');
      const hasOneOf = Object.hasOwn(node, 'oneOf');
      if (hasType && hasOneOf) {
        violations.push(`${path} cannot declare both type and oneOf`);
        return;
      }
      if (!hasType && !hasOneOf) {
        for (const key of ONE_OF_SIBLINGS) {
          if (Object.hasOwn(node, key)) violations.push(`${path}.${key} requires type or oneOf`);
        }
        return;
      }
      if (hasOneOf) {
        const oneOf = node.oneOf;
        if (!Array.isArray(oneOf) || oneOf.length < 2) violations.push(`${path}.oneOf must be an array of at least two schemas`);
        else oneOf.forEach((branch, index) => walk(branch, `${path}.oneOf[${index}]`));
        for (const key of ONE_OF_SIBLINGS) {
          if (Object.hasOwn(node, key)) violations.push(`${path}.${key} is not supported beside oneOf`);
        }
        return;
      }
      const type = node.type;
      if (typeof type !== 'string' || !SCHEMA_TYPES.has(type)) {
        violations.push(`${path}.type must be one of ${[...SCHEMA_TYPES].join('/')}`);
        return;
      }
      if (Object.hasOwn(node, 'properties')) {
        if (type !== 'object') violations.push(`${path}.properties requires type object`);
        else if (!isPlainRecord(node.properties)) violations.push(`${path}.properties must be an object`);
        else for (const [key, child] of Object.entries(node.properties)) walk(child, `${path}.properties.${key}`);
      }
      if (Object.hasOwn(node, 'required')) {
        if (type !== 'object') violations.push(`${path}.required requires type object`);
        else if (!Array.isArray(node.required) || node.required.some((entry) => typeof entry !== 'string')) {
          violations.push(`${path}.required must be an array of strings`);
        } else if (isPlainRecord(node.properties)) {
          for (const key of node.required as string[]) {
            if (!Object.hasOwn(node.properties, key)) violations.push(`${path}.required names "${key}" which is not in properties`);
          }
        }
      }
      if (Object.hasOwn(node, 'additionalProperties')) {
        if (type !== 'object') violations.push(`${path}.additionalProperties requires type object`);
        else if (typeof node.additionalProperties !== 'boolean') violations.push(`${path}.additionalProperties must be a boolean`);
      }
      if (Object.hasOwn(node, 'items')) {
        if (type !== 'array') violations.push(`${path}.items requires type array`);
        else walk(node.items, `${path}.items`);
      }
      if (Object.hasOwn(node, 'enum')) {
        if (type === 'object' || type === 'array') violations.push(`${path}.enum requires a scalar type`);
        else if (!Array.isArray(node.enum) || node.enum.length === 0) violations.push(`${path}.enum must be a non-empty array`);
        else if (!node.enum.every((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean' || item === null)) {
          violations.push(`${path}.enum values must be scalars`);
        }
      }
      if (Object.hasOwn(node, 'const')) {
        if (type === 'object' || type === 'array') violations.push(`${path}.const requires a scalar type`);
        else if (!(typeof node.const === 'string' || typeof node.const === 'number' || typeof node.const === 'boolean' || node.const === null)) {
          violations.push(`${path}.const must be a scalar`);
        }
      }
    } finally {
      seen.delete(node);
    }
  };
  walk(schema, '$');
  return violations;
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isPlainRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return false;
  }
}

/** Validate one value against a supported-subset schema; returns a list of violations. */
export function validateValueAgainstSchema(schema: unknown, value: unknown, path = '$'): string[] {
  if (!isPlainRecord(schema)) return [`${path}: schema is not an object`];
  if (Array.isArray(schema.oneOf)) {
    for (const branch of schema.oneOf) {
      if (validateValueAgainstSchema(branch, value, path).length === 0) return [];
    }
    return [`${path}: value matched no oneOf branch`];
  }
  const violations: string[] = [];
  if (typeof schema.type === 'string' && !typeMatches(schema.type, value)) {
    return [`${path}: expected ${schema.type}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`];
  }
  if (Object.hasOwn(schema, 'enum') && Array.isArray(schema.enum) && !schema.enum.includes(value as never)) {
    violations.push(`${path}: value ${JSON.stringify(value)} is not in enum ${JSON.stringify(schema.enum)}`);
  }
  if (Object.hasOwn(schema, 'const') && schema.const !== value) {
    violations.push(`${path}: value ${JSON.stringify(value)} !== const ${JSON.stringify(schema.const)}`);
  }
  if (isPlainRecord(value)) {
    const properties = isPlainRecord(schema.properties) ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (typeof key === 'string' && !Object.hasOwn(value, key)) violations.push(`${path}.${key}: required property is missing`);
    }
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        violations.push(...validateValueAgainstSchema(properties[key], child, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        violations.push(`${path}.${key}: additional property is not allowed`);
      }
    }
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => violations.push(...validateValueAgainstSchema(schema.items, item, `${path}[${index}]`)));
  }
  return violations;
}

/**
 * Assert one registered tool satisfies the DSH registration + PTC binding path:
 * - name/description present; name is a valid binding identifier;
 * - `parameters` is an object-rooted supported-subset schema with no unsupported
 *   keywords (PTC renders the SDK from the same subset);
 * - `output.schema` is a supported-subset schema;
 * - `output.render` is a function; `host` is `independent`; `execute` is a function.
 */
export function toolSurfaceViolations(tool: ToolDefinitionLike): string[] {
  const violations: string[] = [];
  if (typeof tool.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tool.name)) violations.push(`tool name ${JSON.stringify(tool.name)} is not a valid PTC binding identifier`);
  if (typeof tool.description !== 'string' || tool.description.trim().length === 0) violations.push(`${tool.name}: description is empty`);
  if (!isPlainRecord(tool.parameters) || tool.parameters.type !== 'object') violations.push(`${tool.name}: parameters must be an object-rooted schema for PTC bindings`);
  for (const violation of validateSupportedSchema(tool.parameters)) violations.push(`${tool.name}.parameters: ${violation}`);
  if (tool.host !== 'independent') violations.push(`${tool.name}: host must be 'independent'`);
  if (typeof tool.output?.render !== 'function') violations.push(`${tool.name}: output.render must be a function`);
  for (const violation of validateSupportedSchema(tool.output?.schema)) violations.push(`${tool.name}.output.schema: ${violation}`);
  if (typeof tool.execute !== 'function') violations.push(`${tool.name}: execute must be a function`);
  return violations;
}

/** Validate a tool output value against the tool's output schema. */
export function outputViolations(tool: ToolDefinitionLike, value: unknown): string[] {
  return validateValueAgainstSchema(tool.output.schema, value);
}

/** Invoke a tool's execute and return its canonical value, asserting the output schema. */
export async function callTool(
  ctx: FakeContext,
  name: string,
  args: unknown,
  exec: ToolExecutionLike,
): Promise<{ value: any; text: string; rendered: ContentBlockLike[] }> {
  const tool = ctx.tool(name);
  const value = await tool.execute(args, exec);
  const violations = outputViolations(tool, value);
  if (violations.length > 0) throw new Error(`${name} output value failed its schema: ${violations.join('; ')}`);
  const rendered = tool.output.render(args, value);
  if (!Array.isArray(rendered) || rendered.length === 0 || rendered.some((block) => block.type !== 'text' || typeof block.text !== 'string')) {
    throw new Error(`${name} render did not return text content blocks`);
  }
  const text = rendered.map((block) => block.text ?? '').join('');
  return { value, text, rendered };
}
