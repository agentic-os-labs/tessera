/**
 * Shared adapter runtime: config, guarded core bridge, diagnostics and the
 * session → workspace → explicit-scope resolution used by tools and hooks.
 */
import type { LedgerEntryInput, Tessera } from '@agenticos/tessera-core';
import type { ResolvedConfig } from './config.js';
import type { CoreBridge } from './core-bridge.js';
import type { Diagnostics } from './diagnostics.js';
import { recordInBackground, safeRecord } from './ledger.js';
import type { AgentLike, SessionLike, WorkingDirectoryServiceLike } from './types.js';
import {
  resolveSessionScope,
  resolveWorkspace,
  sessionIdOf,
  type SessionScopeResolution,
  type WorkspaceResolution,
} from './workspace.js';

export interface AdapterRuntime {
  readonly config: ResolvedConfig;
  readonly bridge: CoreBridge;
  readonly diagnostics: Diagnostics;
  /** Guarded Tessera facade (closing/degraded guards + in-flight tracking). */
  readonly tessera: Tessera;
  /** Resolve the workspace for one session; null when no override and no resolvable cwd. */
  resolveWorkspace(session: SessionLike | undefined | null): WorkspaceResolution | null;
  /** Resolve explicit `{workspaceId, sessionId, principalId}` for one agent; null when unresolvable. */
  resolveAgentScope(agent: AgentLike | undefined | null): SessionScopeResolution | null;
  /** Await one adapter ledger write (tool paths); failures are counted and swallowed. */
  recordLedger(entry: LedgerEntryInput): Promise<boolean>;
  /** Enqueue one adapter ledger write without blocking (capture/resume/usage paths). */
  recordLedgerBackground(entry: LedgerEntryInput): void;
}

export type WorkingDirectoryGetter = () => WorkingDirectoryServiceLike | null | undefined;

export function createRuntime(
  config: ResolvedConfig,
  bridge: CoreBridge,
  diagnostics: Diagnostics,
  getWorkingDirectory: WorkingDirectoryGetter = () => null,
): AdapterRuntime {
  const workspaceOptions = {
    config: { workspaceId: config.workspaceId },
    workingDirectory: null as WorkingDirectoryServiceLike | null,
  };
  const scopeOptions = {
    config: { workspaceId: config.workspaceId, principalId: config.principalId },
    workingDirectory: null as WorkingDirectoryServiceLike | null,
  };
  const readWorkingDirectory = (): WorkingDirectoryServiceLike | null => {
    try {
      const service = getWorkingDirectory();
      return service !== null && service !== undefined && typeof service === 'object' ? service : null;
    } catch {
      return null;
    }
  };
  return {
    config,
    bridge,
    diagnostics,
    tessera: bridge.tessera,
    resolveWorkspace(session) {
      return resolveWorkspace(session, { ...workspaceOptions, workingDirectory: readWorkingDirectory() });
    },
    resolveAgentScope(agent) {
      return resolveSessionScope(agent, { ...scopeOptions, workingDirectory: readWorkingDirectory() });
    },
    recordLedger(entry) {
      return safeRecord(bridge.tessera, entry, diagnostics);
    },
    recordLedgerBackground(entry) {
      recordInBackground(bridge.tessera, entry, diagnostics);
    },
  };
}

export { sessionIdOf };
