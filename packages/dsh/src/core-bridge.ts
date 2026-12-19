/**
 * Bridge to Tessera. Two interchangeable implementations of the same `Tessera`
 * operation contract are bundled into the DSH plugin output:
 *
 * - local (default): `createSqliteTessera({ dataDir })` from
 *   `@agenticos/tessera-store-sqlite` under `<DSH_HOME>/data/tessera-dsh`;
 * - remote: `createRemoteTessera` from `@agenticos/tessera-client`, talking to
 *   the versioned HTTP service at `remoteUrl` with `remoteToken`.
 *
 * Failure policy (dsh-recon §6.3):
 * - A local store-open failure does NOT fail plugin activation: the bridge enters
 *   a degraded state, tools return typed `UNAVAILABLE` failures with the stored
 *   error, hooks no-op, and `ctx_doctor` reports `ok:false` with the reason.
 * - Remote client construction errors (invalid URL, missing token) are
 *   configuration mistakes and fail activation before any tool/listener exists.
 *   Remote unreachability is handled per call (tools fail visibly, capture/resume
 *   fail open).
 * - Every operation is tracked in-flight; `close()` sets a closing flag so new
 *   operations reject with retryable `UNAVAILABLE`, drains in-flight work with a
 *   bound, then closes the local store (whose own `close()` drains `tessera.*`).
 *   `close()` is idempotent and never rejects; `closeError` records a failure.
 */
import {
  TESSERA_API_VERSION,
  TESSERA_MODEL_VERSION,
  type AnalysisRequest,
  type AnalysisResult,
  type ArtifactContent,
  type ArtifactRef,
  type BackendDescription,
  type Checkpoint,
  type CheckpointInput,
  type ContentRange,
  type DoctorReport,
  type IngestInput,
  type IngestResult,
  type LedgerEntry,
  type LedgerEntryInput,
  type PurgeReport,
  type PurgeRequest,
  type SearchRequest,
  type SearchResult,
  type SessionScope,
  type StatsQuery,
  type StatsReport,
  type Tessera,
} from '@agenticos/tessera-core';
import { createRemoteTessera } from '@agenticos/tessera-client';
import {
  createSqliteTessera,
  type SqliteTesseraHandle,
  type StoreDiagnostics,
  type StorePaths,
} from '@agenticos/tessera-store-sqlite';
import { AdapterError, errorFields, errorMessage } from './errors.js';

export type CoreMode = 'local' | 'remote';

export interface LocalBridgeOptions {
  /** Absolute local store directory (the adapter resolves config/env/default before opening). */
  readonly dataDir: string;
}

export interface RemoteBridgeOptions {
  /** Normalized absolute http(s) service URL (no credentials/query/fragment). */
  readonly url: string;
  /** Bearer token. Never recorded in diagnostics, ledger or tool output. */
  readonly token: string;
  /** Per-request timeout in milliseconds. */
  readonly timeoutMs: number;
}

export interface CoreBridgeOptions {
  readonly local?: LocalBridgeOptions;
  readonly remote?: RemoteBridgeOptions;
}

/** Recorded local store-open failure; `null` when the store opened (or remote mode). */
export interface DegradedInfo {
  readonly reason: 'store-open-failed';
  readonly message: string;
  readonly errorName: string;
  readonly errorCode: string;
  readonly retryable: boolean;
}

export interface StoreDiagnosticsResult {
  readonly available: boolean;
  readonly diagnostics?: StoreDiagnostics;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface CoreBridge {
  readonly mode: CoreMode;
  /** Sanitized remote service URL; empty in local mode. */
  readonly remoteUrl: string;
  /** Absolute local store directory; empty in remote mode. */
  readonly dataDir: string;
  readonly apiVersion: number;
  readonly modelVersion: number;
  /** Guarded Tessera facade: closing/degraded guards + in-flight tracking. */
  readonly tessera: Tessera;
  readonly degraded: DegradedInfo | null;
  readonly closing: boolean;
  readonly closed: boolean;
  /** Set when `close()` failed or timed out (close itself resolves). */
  readonly closeError: string | null;
  readonly backend: BackendDescription | null;
  readonly paths: StorePaths | null;
  /** Core doctor report; degrades to `ok:false` instead of throwing. */
  doctorReport(): Promise<DoctorReport>;
  /** Local store diagnostics (async, queued); never throws. */
  storeDiagnostics(): Promise<StoreDiagnosticsResult>;
  /** Drain tracked in-flight operations (used by close and tests). */
  flush(): Promise<void>;
  /** Idempotent, bounded, never-rejecting shutdown. */
  close(): Promise<void>;
}

/** Strip userinfo, query and fragment from a URL before recording it; never echoes an unparsable value. */
export function displayRemoteUrl(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed.length === 0) return '';
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${path}`;
  } catch {
    return '';
  }
}

interface BridgeState {
  closing: boolean;
  closed: boolean;
  closePromise: Promise<void> | null;
  closeError: string | null;
  readonly inFlight: Set<Promise<unknown>>;
}

async function settleBounded<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const DEFAULT_DRAIN_MS = 2_000;
const DEFAULT_STORE_CLOSE_MS = 3_000;

function createGuardedTessera(
  mode: CoreMode,
  base: Tessera | null,
  state: BridgeState,
  getDegraded: () => DegradedInfo | null,
): Tessera {
  const guard = <T>(op: string, run: (impl: Tessera) => Promise<T>): Promise<T> => {
    if (state.closing) {
      return Promise.reject(new AdapterError('UNAVAILABLE', `tessera-dsh is shutting down; operation "${op}" was rejected`));
    }
    if (base === null) {
      const degraded = getDegraded();
      return Promise.reject(new AdapterError(
        'UNAVAILABLE',
        `local Tessera store is unavailable (${degraded?.errorCode ?? 'UNAVAILABLE'}): ${degraded?.message ?? 'store did not open'}`,
      ));
    }
    let promise: Promise<T>;
    try {
      promise = Promise.resolve(run(base));
    } catch (error) {
      return Promise.reject(error);
    }
    let tracked: Promise<T>;
    tracked = promise.finally(() => {
      state.inFlight.delete(tracked);
    });
    state.inFlight.add(tracked);
    return tracked;
  };
  void mode;
  return {
    ingest: (input: IngestInput): Promise<IngestResult> => guard('ingest', (impl) => impl.ingest(input)),
    get: (ref: ArtifactRef, range?: ContentRange): Promise<ArtifactContent> =>
      guard('get', (impl) => impl.get(ref, range)),
    search: (request: SearchRequest): Promise<SearchResult> => guard('search', (impl) => impl.search(request)),
    saveCheckpoint: (input: CheckpointInput): Promise<Checkpoint> =>
      guard('saveCheckpoint', (impl) => impl.saveCheckpoint(input)),
    loadCheckpoint: (scope: SessionScope): Promise<Checkpoint | null> =>
      guard('loadCheckpoint', (impl) => impl.loadCheckpoint(scope)),
    record: (entry: LedgerEntryInput): Promise<LedgerEntry> => guard('record', (impl) => impl.record(entry)),
    stats: (query: StatsQuery): Promise<StatsReport> => guard('stats', (impl) => impl.stats(query)),
    doctor: (): Promise<DoctorReport> => guard('doctor', (impl) => impl.doctor()),
    purge: (request: PurgeRequest): Promise<PurgeReport> => guard('purge', (impl) => impl.purge(request)),
    analyze: (request: AnalysisRequest): Promise<AnalysisResult> => guard('analyze', (impl) => impl.analyze(request)),
  };
}

function makeClose(state: BridgeState, closeStore: () => Promise<void>): () => Promise<void> {
  return (): Promise<void> => {
    if (state.closePromise !== null) return state.closePromise;
    state.closing = true;
    state.closePromise = (async () => {
      try {
        const pending = [...state.inFlight];
        if (pending.length > 0) {
          const drained = await settleBounded(Promise.allSettled(pending), DEFAULT_DRAIN_MS);
          if (drained === 'timeout') {
            state.closeError = `in-flight operations did not settle within ${DEFAULT_DRAIN_MS} ms`;
          }
        }
        const storeClose = closeStore().then(
          () => null as string | null,
          (error: unknown) => errorMessage(error),
        );
        const outcome = await settleBounded(storeClose, DEFAULT_STORE_CLOSE_MS);
        if (outcome === 'timeout') {
          state.closeError = `store close did not settle within ${DEFAULT_STORE_CLOSE_MS} ms`;
          void storeClose.catch(() => undefined);
        } else if (outcome !== null) {
          state.closeError = outcome;
        }
        state.closed = true;
      } catch (error) {
        state.closeError = errorMessage(error);
      }
    })();
    return state.closePromise;
  };
}

function createLocalBridge(dataDir: string): CoreBridge {
  let handle: SqliteTesseraHandle | null = null;
  let degraded: DegradedInfo | null = null;
  try {
    handle = createSqliteTessera({ dataDir });
  } catch (error) {
    const fields = errorFields(error);
    degraded = {
      reason: 'store-open-failed',
      message: errorMessage(error),
      errorName: fields.errorName,
      errorCode: fields.errorCode ?? 'UNAVAILABLE',
      retryable: fields.retryable === true,
    };
  }
  const state: BridgeState = { closing: false, closed: false, closePromise: null, closeError: null, inFlight: new Set() };
  const openHandle = handle;
  const base: Tessera | null = openHandle === null ? null : openHandle.tessera;
  const tessera = createGuardedTessera('local', base, state, () => degraded);
  const close = makeClose(state, async () => {
    if (openHandle !== null) await openHandle.close();
  });

  return {
    mode: 'local',
    remoteUrl: '',
    dataDir,
    apiVersion: TESSERA_API_VERSION,
    modelVersion: TESSERA_MODEL_VERSION,
    tessera,
    degraded,
    get closing() {
      return state.closing;
    },
    get closed() {
      return state.closed;
    },
    get closeError() {
      return state.closeError;
    },
    backend: openHandle?.describe() ?? null,
    paths: openHandle?.paths ?? null,
    async doctorReport(): Promise<DoctorReport> {
      if (degraded !== null || openHandle === null) {
        const info = degraded;
        return {
          ok: false,
          service: 'tessera',
          apiVersion: TESSERA_API_VERSION,
          checks: [{
            name: 'store',
            ok: false,
            detail: info === null
              ? 'local store did not open'
              : `${info.errorCode}: ${info.message}`,
          }],
        };
      }
      try {
        return await tessera.doctor();
      } catch (error) {
        const fields = errorFields(error);
        return {
          ok: false,
          service: 'tessera',
          apiVersion: TESSERA_API_VERSION,
          checks: [{ name: 'core-doctor', ok: false, detail: `${fields.errorCode ?? 'INTERNAL'}: ${errorMessage(error)}` }],
        };
      }
    },
    async storeDiagnostics(): Promise<StoreDiagnosticsResult> {
      if (degraded !== null || openHandle === null) {
        return {
          available: false,
          ...(degraded === null ? {} : { errorCode: degraded.errorCode }),
          errorMessage: degraded?.message ?? 'local store did not open',
        };
      }
      try {
        const diagnostics = await openHandle.diagnostics();
        return { available: true, diagnostics };
      } catch (error) {
        const fields = errorFields(error);
        return { available: false, errorCode: fields.errorCode ?? 'INTERNAL', errorMessage: errorMessage(error) };
      }
    },
    async flush(): Promise<void> {
      while (state.inFlight.size > 0) {
        const pending = [...state.inFlight];
        await Promise.allSettled(pending);
      }
    },
    close,
  };
}

function createRemoteBridge(remote: RemoteBridgeOptions): CoreBridge {
  let base: Tessera;
  try {
    base = createRemoteTessera({ baseUrl: remote.url, token: remote.token, timeoutMs: remote.timeoutMs });
  } catch (error) {
    // Configuration mistakes fail activation clearly; the message never includes the token.
    const fields = errorFields(error);
    throw new AdapterError(
      'INVALID_ARGUMENT',
      `remote mode could not be initialised (${fields.errorCode ?? 'INVALID_ARGUMENT'}): ${errorMessage(error)}`,
    );
  }
  const state: BridgeState = { closing: false, closed: false, closePromise: null, closeError: null, inFlight: new Set() };
  const tessera = createGuardedTessera('remote', base, state, () => null);
  const close = makeClose(state, async () => undefined);

  return {
    mode: 'remote',
    remoteUrl: displayRemoteUrl(remote.url),
    dataDir: '',
    apiVersion: TESSERA_API_VERSION,
    modelVersion: TESSERA_MODEL_VERSION,
    tessera,
    degraded: null,
    get closing() {
      return state.closing;
    },
    get closed() {
      return state.closed;
    },
    get closeError() {
      return state.closeError;
    },
    backend: null,
    paths: null,
    async doctorReport(): Promise<DoctorReport> {
      try {
        return await tessera.doctor();
      } catch (error) {
        const fields = errorFields(error);
        return {
          ok: false,
          service: 'tessera',
          apiVersion: TESSERA_API_VERSION,
          checks: [{ name: 'remote', ok: false, detail: `${fields.errorCode ?? 'INTERNAL'}: ${errorMessage(error)}` }],
        };
      }
    },
    async storeDiagnostics(): Promise<StoreDiagnosticsResult> {
      return { available: false, errorMessage: 'remote mode: local store diagnostics are not applicable' };
    },
    async flush(): Promise<void> {
      while (state.inFlight.size > 0) {
        const pending = [...state.inFlight];
        await Promise.allSettled(pending);
      }
    },
    close,
  };
}

/**
 * Create the bridge. Local mode never throws for a store-open failure (it
 * degrades); remote mode throws on invalid construction (an activation error).
 */
export function createCoreBridge(options: CoreBridgeOptions): CoreBridge {
  if (options.remote !== undefined) return createRemoteBridge(options.remote);
  const dataDir = options.local?.dataDir;
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new AdapterError('INVALID_ARGUMENT', 'local mode requires a non-empty absolute dataDir');
  }
  return createLocalBridge(dataDir);
}
