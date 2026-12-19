/**
 * Session → working directory → workspace mapping (dsh-recon §1.3, D11).
 *
 * - Session id is `agent.id` (falling back to `agent.session.id` / header id).
 * - The working directory comes from the optional `workingDirectory` service
 *   (`host(session)` for non-local exec hosts, then `get(session)`), falling
 *   back to `session.header.cwd`. `process.cwd()` is never consulted.
 * - Workspace id is deterministic: `ws_dsh_<sha256(domain + key).slice(0,24)>`,
 *   where the key is a canonicalized absolute path (realpath when available,
 *   forward slashes, trailing slashes stripped, lowercased on win32) or
 *   `host:<hostId>:<hostCwd>` for non-local execution hosts.
 * - `workspaceId` config overrides the derivation for every session.
 *
 * A session with neither an override nor a resolvable cwd has no workspace:
 * tools return a typed failure and hooks skip safely (no ambient fallback).
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { safeString } from './text.js';
import type { AgentLike, SessionLike, WorkingDirectoryServiceLike } from './types.js';

export const WORKSPACE_ID_PREFIX = 'ws_dsh_';
/** Versioned hash domain so a future canonicalization change can be migrated explicitly. */
export const WORKSPACE_HASH_DOMAIN = 'tessera:dsh:workspace:v1:';

/** Where the workspace identity came from (`override` config, recorded cwd, or the service default). */
export type WorkspaceSource = 'override' | 'cwd' | 'service-default';

export interface WorkspaceConfig {
  readonly workspaceId: string | null;
}

export interface ScopeConfig extends WorkspaceConfig {
  readonly principalId: string;
}

export interface WorkspaceResolveOptions {
  readonly config: WorkspaceConfig;
  /** Optional DSH `workingDirectory` service; absent in minimal test/headless contexts. */
  readonly workingDirectory?: WorkingDirectoryServiceLike | null;
  /** Injectable platform for deterministic tests. */
  readonly platform?: NodeJS.Platform;
  /** Injectable canonicalizer (defaults to `realpathSync.native`); never required to succeed. */
  readonly realpath?: (path: string) => string;
}

export interface WorkspaceResolution {
  readonly workspaceId: string;
  readonly source: WorkspaceSource;
  /** Resolved cwd / host cwd used for the identity; empty only when an override is set without any cwd. */
  readonly cwd: string;
  /** Non-local execution host id when the session runs on a remote host. */
  readonly hostId: string | null;
  /** Canonical hash input under `WORKSPACE_HASH_DOMAIN` (opaque; useful for diagnostics/tests). */
  readonly key: string;
}

export interface SessionScopeResolution {
  readonly workspaceId: string;
  readonly workspaceSource: WorkspaceSource;
  readonly cwd: string;
  readonly hostId: string | null;
  readonly sessionId: string;
  readonly agentId: string;
  readonly principalId: string;
}

/** Deterministic workspace id from one canonical key (test vector helper). */
export function workspaceIdFromKey(key: string): string {
  const digest = createHash('sha256').update(`${WORKSPACE_HASH_DOMAIN}${key}`).digest('hex');
  return `${WORKSPACE_ID_PREFIX}${digest.slice(0, 24)}`;
}

/**
 * Normalize a local cwd into the canonical hash key. Absolute paths are
 * normalized (and realpath'd when possible); relative paths are treated as
 * opaque keys and are NEVER resolved against the process working directory.
 */
export function normalizeWorkspacePath(
  cwd: string,
  options: { platform?: NodeJS.Platform; realpath?: (path: string) => string } = {},
): string {
  const platform = options.platform ?? process.platform;
  // Normalize with the path flavor of the target platform so tests can exercise both
  // Windows and POSIX semantics deterministically; production uses the host flavor.
  const pathApi = platform === 'win32' ? win32 : posix;
  let path = cwd.trim();
  if (path.length === 0) return '';
  if (pathApi.isAbsolute(path)) {
    let resolved = pathApi.resolve(path);
    if (options.realpath !== undefined) {
      try {
        const real = options.realpath(resolved);
        if (typeof real === 'string' && real.length > 0) resolved = real;
      } catch {
        // A path that does not exist yet (or is inaccessible) keeps its resolved spelling.
      }
    }
    path = resolved;
  }
  path = path.replace(/\\/g, '/');
  path = path.replace(/\/+$/, '');
  if (path.length === 0) path = '/';
  // Preserve a bare drive root without its trailing slash after the strip above.
  if (/^[A-Za-z]:$/.test(path)) path = `${path}/`;
  if (platform === 'win32') path = path.toLowerCase();
  return path;
}

function defaultRealpath(path: string): string {
  return realpathSync.native(path);
}

/** Normalize the remote host cwd (never realpath'd or case-folded locally; host semantics are unknown). */
export function normalizeHostCwd(cwd: string): string {
  const path = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return path.length === 0 ? '/' : path;
}

function safeHeaderCwd(session: SessionLike | undefined | null): string {
  try {
    const cwd = session?.header?.cwd;
    return typeof cwd === 'string' ? cwd.trim() : '';
  } catch {
    return '';
  }
}

function readHost(
  workingDirectory: WorkingDirectoryServiceLike | null | undefined,
  session: SessionLike,
): { id: string; cwd: string } | null {
  try {
    const host = workingDirectory?.host?.(session);
    if (host === null || host === undefined || typeof host !== 'object') return null;
    // A selected non-local host is authoritative even when its cwd is missing/blank:
    // returning the host marker lets the resolver treat the session as unresolved
    // instead of falling back to the local workingDirectory/header cwd.
    const id = typeof host.id === 'string' && host.id.trim().length > 0 ? host.id.trim() : 'remote';
    const cwd = typeof host.cwd === 'string' ? host.cwd.trim() : '';
    return { id, cwd };
  } catch {
    return null;
  }
}

function readServiceDirectory(
  workingDirectory: WorkingDirectoryServiceLike | null | undefined,
  session: SessionLike,
): string | null {
  try {
    const got = workingDirectory?.get?.(session);
    if (typeof got === 'string' && got.trim().length > 0) return got.trim();
  } catch {
    // Fall back to the session header below.
  }
  return null;
}

/**
 * Resolve the workspace for one session. Returns null when neither an override
 * nor any cwd source is available (the caller returns a typed failure or skips
 * the hook; no ambient cwd is ever used).
 */
export function resolveWorkspace(
  session: SessionLike | undefined | null,
  options: WorkspaceResolveOptions,
): WorkspaceResolution | null {
  const headerCwd = safeHeaderCwd(session);
  const host = session !== undefined && session !== null && options.workingDirectory
    ? readHost(options.workingDirectory, session)
    : null;
  const serviceDir = session !== undefined && session !== null && host === null && options.workingDirectory
    ? readServiceDirectory(options.workingDirectory, session)
    : null;
  const effectiveCwd = host !== null ? host.cwd : serviceDir ?? (headerCwd.length > 0 ? headerCwd : '');

  const override = options.config.workspaceId;
  if (override !== null && override.length > 0) {
    return {
      workspaceId: override,
      source: 'override',
      cwd: effectiveCwd,
      hostId: host?.id ?? null,
      key: `override:${override}`,
    };
  }
  if (host !== null) {
    // Non-local execution host with no usable cwd: never map the session onto a local
    // workspace. It stays unresolved (tools error, hooks skip) unless workspaceId overrides.
    if (host.cwd.length === 0) return null;
    const key = `host:${host.id}:${normalizeHostCwd(host.cwd)}`;
    return {
      workspaceId: workspaceIdFromKey(key),
      source: 'cwd',
      cwd: host.cwd,
      hostId: host.id,
      key,
    };
  }
  let cwd: string;
  let source: WorkspaceSource;
  if (serviceDir !== null) {
    cwd = serviceDir;
    // The workingDirectory service falls back to its deployment default when the
    // session has no recorded cwd; mark that provenance so diagnostics stay honest.
    source = headerCwd.length > 0 ? 'cwd' : 'service-default';
  } else if (headerCwd.length > 0) {
    cwd = headerCwd;
    source = 'cwd';
  } else {
    return null;
  }
  const realpath = options.realpath ?? defaultRealpath;
  const key = normalizeWorkspacePath(cwd, { platform: options.platform, realpath });
  if (key.length === 0) return null;
  return {
    workspaceId: workspaceIdFromKey(key),
    source,
    cwd,
    hostId: null,
    key,
  };
}

/** Session id from an agent: `agent.id`, then `agent.session.id`, then the header id. */
export function sessionIdOf(agent: AgentLike | undefined | null): string {
  if (agent === undefined || agent === null) return '';
  try {
    const id = safeString(agent.id).trim();
    if (id.length > 0) return id;
  } catch {
    // fall through
  }
  try {
    const sessionId = safeString(agent.session?.id).trim();
    if (sessionId.length > 0) return sessionId;
  } catch {
    // fall through
  }
  try {
    return safeString(agent.session?.header?.id).trim();
  } catch {
    return '';
  }
}

/** Resolve the explicit scope every core call receives for one agent/session. */
export function resolveSessionScope(
  agent: AgentLike | undefined | null,
  options: WorkspaceResolveOptions & { config: ScopeConfig },
): SessionScopeResolution | null {
  const sessionId = sessionIdOf(agent);
  if (sessionId.length === 0) return null;
  const workspace = resolveWorkspace(agent?.session, options);
  if (workspace === null) return null;
  const agentId = safeString(agent?.id).trim();
  return {
    workspaceId: workspace.workspaceId,
    workspaceSource: workspace.source,
    cwd: workspace.cwd,
    hostId: workspace.hostId,
    sessionId,
    agentId: agentId.length > 0 ? agentId : sessionId,
    principalId: options.config.principalId,
  };
}
