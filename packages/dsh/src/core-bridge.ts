/**
 * The bridge to Tessera. Two interchangeable implementations of the same
 * `Tessera` operation contract are bundled into the DSH plugin output:
 *
 * - local (default): the in-memory reference core;
 * - remote: `createRemoteTessera` from `@agenticos/tessera-client`, talking to
 *   the versioned HTTP service at `remoteUrl` with `remoteToken`.
 *
 * Importing real symbols from both `@agenticos/tessera-core` and
 * `@agenticos/tessera-client` is what makes the DSH bundle a genuine consumer
 * of those packages; esbuild inlines the compiled libraries into
 * lib/index.js, so the installed bundle needs no workspace link or published
 * package at runtime.
 */
import {
  createInMemoryTessera,
  TesseraError,
  TESSERA_API_VERSION,
  TESSERA_MODEL_VERSION,
  type InMemoryTessera,
  type Tessera,
} from '@agenticos/tessera-core';
import { createRemoteTessera } from '@agenticos/tessera-client';
import { errorText } from './content.js';

/** Workspace used by the probe's ingest and search. */
export const PROBE_WORKSPACE_ID = 'ws_dsh_probe';

export type CoreMode = 'local' | 'remote';

export interface RemoteCoreOptions {
  /** Absolute service base URL, e.g. `http://127.0.0.1:8797` (no token in the URL). */
  url: string;
  /** Bearer token sent on every service request. Never recorded in observations. */
  token: string;
  /** Optional per-request timeout in milliseconds (client default: 30000). */
  timeoutMs?: number;
}

export interface CoreBridgeOptions {
  /** Omit for the default in-memory core; supply to call the remote service. */
  remote?: RemoteCoreOptions;
}

export interface CoreProbeResult {
  apiVersion: number;
  modelVersion: number;
  mode: CoreMode;
  remoteUrl: string;
  workspaceId: string;
  artifactId: string;
  created: boolean;
  searchable: boolean;
  searchHits: number;
}

/** Result of capturing one complete tool result as a Tessera artifact. */
export interface ResultCaptureResult {
  apiVersion: number;
  modelVersion: number;
  mode: CoreMode;
  remoteUrl: string;
  workspaceId: string;
  artifactId: string;
  created: boolean;
  deduplicated: boolean;
  /** Whether the ingest reported the artifact as searchable. */
  searchable: boolean;
  /** Whether a read-back `get` matched the ingested text blocks exactly. */
  recovered: boolean;
  /** Characters read back from the stored artifact (0 when recovery failed). */
  recoveredChars: number;
  /** Text blocks read back from the stored artifact (0 when recovery failed). */
  recoveredBlocks: number;
  /** Read-back failure message; empty when recovery succeeded. */
  recoveryError: string;
  /** Typed read-back failure name (`TesseraError` for remote timeouts/auth); empty when none. */
  recoveryErrorName: string;
  /** Typed read-back failure code (`FORBIDDEN`, `UNAVAILABLE`, ...); empty when none. */
  recoveryErrorCode: string;
  /** Whether the typed read-back failure is retryable. */
  recoveryRetryable: boolean;
}

export interface ResultCaptureInput {
  /** Complete text blocks of one successful text-only tool result, in order. */
  blocks: readonly string[];
  sessionId: string;
  callId: string;
  /** Tool whose result is being captured; recorded as the Tessera source name. */
  toolName: string;
}

/** Typed failure fields safe to record for a thrown core/client error. */
export interface CoreErrorFields {
  errorName: string;
  errorCode?: string;
  retryable?: boolean;
}

/**
 * Describe a thrown core/client error for observations. Remote auth/network
 * failures arrive as `TesseraError` from `createRemoteTessera`; the typed code
 * and retryability are preserved rather than flattened to a string.
 */
export function coreErrorFields(error: unknown): CoreErrorFields {
  try {
    if (error instanceof TesseraError) {
      return { errorName: error.name, errorCode: error.code, retryable: error.retryable };
    }
    if (error instanceof Error && typeof error.name === 'string' && error.name.length > 0) {
      return { errorName: error.name };
    }
  } catch {
    // Fall through to the generic name; describing an error must never throw.
  }
  return { errorName: 'Error' };
}

export interface CoreBridge {
  readonly mode: CoreMode;
  /** Display-safe service URL for remote mode; empty in local mode. Never includes credentials. */
  readonly remoteUrl: string;
  readonly apiVersion: typeof TESSERA_API_VERSION;
  readonly modelVersion: typeof TESSERA_MODEL_VERSION;
  /** Ingest one text block and search for it through the selected implementation. */
  exercise(input: { text: string; sessionId: string; callId: string }): Promise<CoreProbeResult>;
  /**
   * Ingest the complete text of one successful tool result into the selected
   * implementation, then read it back with `get` and report whether the stored
   * blocks match exactly. A thrown error leaves nothing to point at.
   */
  captureText(input: ResultCaptureInput): Promise<ResultCaptureResult>;
  close(): Promise<void>;
}

/**
 * Strip userinfo and query/fragment from a configured URL before recording it.
 * The token is a separate option and is never part of any recorded URL.
 */
export function displayRemoteUrl(raw: string): string {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${path}`;
  } catch {
    return trimmed;
  }
}

export function createCoreBridge(options: CoreBridgeOptions = {}): CoreBridge {
  const remote = options.remote;
  let local: InMemoryTessera | undefined;
  let tessera: Tessera;
  if (remote === undefined) {
    local = createInMemoryTessera();
    tessera = local.tessera;
  } else {
    // Validate and construct through the real remote client; a malformed URL
    // or empty token throws TesseraError from createRemoteTessera.
    tessera = createRemoteTessera({
      baseUrl: remote.url,
      token: remote.token,
      ...(remote.timeoutMs === undefined ? {} : { timeoutMs: remote.timeoutMs }),
    });
  }
  const mode: CoreMode = remote === undefined ? 'local' : 'remote';
  const remoteUrl = remote === undefined ? '' : displayRemoteUrl(remote.url);
  return {
    mode,
    remoteUrl,
    apiVersion: TESSERA_API_VERSION,
    modelVersion: TESSERA_MODEL_VERSION,
    async exercise(input) {
      const ingest = await tessera.ingest({
        workspaceId: PROBE_WORKSPACE_ID,
        sessionId: input.sessionId,
        principalId: 'dsh_probe',
        source: {
          kind: 'tool',
          name: 'tessera_probe',
          ...(input.callId.length > 0 ? { callId: input.callId } : {}),
        },
        content: [{ kind: 'text', text: input.text }],
      });
      const search = await tessera.search({
        workspaceId: PROBE_WORKSPACE_ID,
        query: input.text,
        limit: 5,
      });
      return {
        apiVersion: TESSERA_API_VERSION,
        modelVersion: TESSERA_MODEL_VERSION,
        mode,
        remoteUrl,
        workspaceId: PROBE_WORKSPACE_ID,
        artifactId: ingest.artifact.id,
        created: ingest.created,
        searchable: ingest.searchable,
        searchHits: search.hits.length,
      };
    },
    async captureText(input) {
      const content = input.blocks.map((text) => ({ kind: 'text' as const, text }));
      const ingest = await tessera.ingest({
        workspaceId: PROBE_WORKSPACE_ID,
        sessionId: input.sessionId,
        principalId: 'dsh_probe',
        source: {
          kind: 'tool',
          name: input.toolName.length > 0 ? input.toolName : 'tool',
          ...(input.callId.length > 0 ? { callId: input.callId } : {}),
        },
        content,
      });
      let recovered = false;
      let recoveredChars = 0;
      let recoveredBlocks = 0;
      let recoveryError = '';
      let recoveryErrorName = '';
      let recoveryErrorCode = '';
      let recoveryRetryable = false;
      if (ingest.searchable) {
        try {
          const fetched = await tessera.get({ workspaceId: PROBE_WORKSPACE_ID, artifactId: ingest.artifact.id });
          const textBlocks = fetched.blocks.filter(
            (block): block is { kind: 'text'; text: string } => block.kind === 'text',
          );
          recoveredBlocks = textBlocks.length;
          recoveredChars = textBlocks.reduce((total, block) => total + block.text.length, 0);
          recovered = textBlocks.length === input.blocks.length
            && textBlocks.every((block, index) => block.text === input.blocks[index]);
          if (!recovered) recoveryError = 'read-back content did not match the ingested text blocks';
        } catch (error) {
          // Recovery verification is best-effort evidence; the caller fails open,
          // but the typed failure fields are preserved rather than swallowed.
          recovered = false;
          recoveryError = errorText(error);
          try {
            const fields = coreErrorFields(error);
            recoveryErrorName = fields.errorName;
            recoveryErrorCode = fields.errorCode ?? '';
            recoveryRetryable = fields.retryable === true;
          } catch {
            recoveryErrorName = 'Error';
          }
        }
      }
      return {
        apiVersion: TESSERA_API_VERSION,
        modelVersion: TESSERA_MODEL_VERSION,
        mode,
        remoteUrl,
        workspaceId: PROBE_WORKSPACE_ID,
        artifactId: ingest.artifact.id,
        created: ingest.created,
        deduplicated: ingest.deduplicated,
        searchable: ingest.searchable,
        recovered,
        recoveredChars,
        recoveredBlocks,
        recoveryError,
        recoveryErrorName,
        recoveryErrorCode,
        recoveryRetryable,
      };
    },
    async close() {
      await local?.close();
    },
  };
}
