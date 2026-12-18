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
  TESSERA_API_VERSION,
  TESSERA_MODEL_VERSION,
  type InMemoryTessera,
  type Tessera,
} from '@agenticos/tessera-core';
import { createRemoteTessera } from '@agenticos/tessera-client';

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

export interface CoreBridge {
  readonly mode: CoreMode;
  /** Display-safe service URL for remote mode; empty in local mode. Never includes credentials. */
  readonly remoteUrl: string;
  readonly apiVersion: typeof TESSERA_API_VERSION;
  readonly modelVersion: typeof TESSERA_MODEL_VERSION;
  /** Ingest one text block and search for it through the selected implementation. */
  exercise(input: { text: string; sessionId: string; callId: string }): Promise<CoreProbeResult>;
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
    async close() {
      await local?.close();
    },
  };
}
