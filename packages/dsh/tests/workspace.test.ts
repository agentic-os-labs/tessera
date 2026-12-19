import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  normalizeWorkspacePath,
  resolveSessionScope,
  resolveWorkspace,
  sessionIdOf,
  workspaceIdFromKey,
  WORKSPACE_HASH_DOMAIN,
  WORKSPACE_ID_PREFIX,
} from '../src/workspace.js';
import { fakeWorkingDirectory, makeAgent } from './harness.js';

const noRealpath = (): string => {
  throw new Error('realpath should not be called');
};

function idFromKey(key: string): string {
  return `${WORKSPACE_ID_PREFIX}${createHash('sha256').update(`${WORKSPACE_HASH_DOMAIN}${key}`).digest('hex').slice(0, 24)}`;
}

describe('workspace mapping (recon §1.3, D11)', () => {
  it('derives a deterministic ws_dsh_<24 hex> id from a versioned hash domain', () => {
    const key = 'c:/repo/app';
    const id = workspaceIdFromKey(key);
    expect(id).toMatch(/^ws_dsh_[0-9a-f]{24}$/);
    expect(id).toBe(idFromKey(key));
    // Versioned domain: the same key under a different version yields a different id.
    const otherDomain = `${WORKSPACE_ID_PREFIX}${createHash('sha256').update(`tessera:dsh:workspace:v2:${key}`).digest('hex').slice(0, 24)}`;
    expect(id).not.toBe(otherDomain);
  });

  it('normalizes Windows paths case-insensitively with forward slashes and no trailing separator', () => {
    const options = { platform: 'win32' as const, realpath: noRealpath };
    const base = normalizeWorkspacePath('C:\\Repo\\App', options);
    expect(base).toBe('c:/repo/app');
    expect(normalizeWorkspacePath('c:/repo/app/', options)).toBe(base);
    expect(normalizeWorkspacePath('C:\\Repo\\App\\\\', options)).toBe(base);
    expect(normalizeWorkspacePath('c:\\repo\\app', options)).toBe(base);
    expect(normalizeWorkspacePath('C:/Repo/../Repo/App', options)).toBe(base);
    // A different directory stays a different workspace.
    expect(normalizeWorkspacePath('C:\\Repo\\Other', options)).not.toBe(base);
    // A drive root normalizes to itself.
    expect(normalizeWorkspacePath('C:\\', options)).toBe('c:/');
  });

  it('keeps POSIX paths case-sensitive and strips trailing separators', () => {
    const options = { platform: 'linux' as const, realpath: noRealpath };
    expect(normalizeWorkspacePath('/srv/App/', options)).toBe('/srv/App');
    expect(normalizeWorkspacePath('/srv/App', options)).toBe('/srv/App');
    expect(normalizeWorkspacePath('/srv/app', options)).toBe('/srv/app');
    expect(normalizeWorkspacePath('/srv/App', options)).not.toBe(normalizeWorkspacePath('/srv/app', options));
    expect(normalizeWorkspacePath('/', options)).toBe('/');
    expect(normalizeWorkspacePath('/srv//app/', options)).toBe('/srv/app');
  });

  it('uses realpath canonicalization when available (case / 8.3 / symlink aliases)', () => {
    // Simulate Windows realpath resolving an 8.3 short name and casing to one canonical path.
    const canonical = 'C:\\Repo\\Canonical';
    const realpath = (input: string): string => {
      if (/short|canonical/i.test(input)) return canonical;
      throw new Error('ENOENT');
    };
    const a = normalizeWorkspacePath('C:\\REPO\\SHORT~1', { platform: 'win32', realpath });
    const b = normalizeWorkspacePath('c:/repo/canonical/', { platform: 'win32', realpath: noRealpath });
    expect(a).toBe('c:/repo/canonical');
    expect(b).toBe(a);
    expect(workspaceIdFromKey(a)).toBe(workspaceIdFromKey(b));
  });

  it('never resolves a relative cwd against the ambient process cwd', () => {
    const relative = normalizeWorkspacePath('some/relative/dir/', { platform: 'linux', realpath: noRealpath });
    expect(relative).toBe('some/relative/dir');
    expect(relative).not.toContain(process.cwd().replace(/\\/g, '/').toLowerCase());
    expect(normalizeWorkspacePath('   ', { platform: 'linux', realpath: noRealpath })).toBe('');
  });

  it('maps the same session header cwd to the same workspace deterministically across calls', () => {
    const session = { id: 's1', header: { id: 's1', cwd: '/work/project' } };
    const options = { config: { workspaceId: null }, workingDirectory: null, platform: 'linux' as const, realpath: noRealpath };
    const first = resolveWorkspace(session, options);
    const second = resolveWorkspace(session, options);
    expect(first).not.toBeNull();
    expect(second).toEqual(first);
    expect(first?.source).toBe('cwd');
    expect(first?.workspaceId).toBe(workspaceIdFromKey('/work/project'));
  });

  it('uses the workingDirectory service projection when present (moved cwd wins over header)', () => {
    const session = { id: 's1', header: { id: 's1', cwd: '/work/original' } };
    const wd = fakeWorkingDirectory({ s1: '/work/moved' });
    const resolved = resolveWorkspace(session, {
      config: { workspaceId: null },
      workingDirectory: wd,
      platform: 'linux',
      realpath: noRealpath,
    });
    expect(resolved?.cwd).toBe('/work/moved');
    expect(resolved?.source).toBe('cwd');
    expect(resolved?.workspaceId).toBe(workspaceIdFromKey('/work/moved'));
  });

  it('marks a service-provided directory without a recorded header cwd as service-default', () => {
    const session = { id: 's1', header: { id: 's1' } };
    const wd = fakeWorkingDirectory({}, { defaultDirectory: '/launch/dir' });
    const resolved = resolveWorkspace(session, {
      config: { workspaceId: null },
      workingDirectory: wd,
      platform: 'linux',
      realpath: noRealpath,
    });
    expect(resolved).not.toBeNull();
    expect(resolved?.cwd).toBe('/launch/dir');
    expect(resolved?.source).toBe('service-default');
    expect(resolved?.workspaceId).toBe(workspaceIdFromKey('/launch/dir'));
  });

  it('falls back to session.header.cwd when the workingDirectory service is absent or returns nothing', () => {
    const session = { id: 's1', header: { id: 's1', cwd: '/work/project' } };
    const noService = resolveWorkspace(session, {
      config: { workspaceId: null },
      workingDirectory: null,
      platform: 'linux',
      realpath: noRealpath,
    });
    expect(noService?.workspaceId).toBe(workspaceIdFromKey('/work/project'));
    expect(noService?.source).toBe('cwd');

    const emptyService = resolveWorkspace(session, {
      config: { workspaceId: null },
      workingDirectory: fakeWorkingDirectory({}),
      platform: 'linux',
      realpath: noRealpath,
    });
    expect(emptyService?.workspaceId).toBe(workspaceIdFromKey('/work/project'));
    expect(emptyService?.source).toBe('cwd');
  });

  it('maps non-local exec hosts by host id + host cwd without local realpath or case folding', () => {
    const session = { id: 's1', header: { id: 's1', cwd: '/local/project' } };
    const wd = fakeWorkingDirectory({ s1: { cwd: '/srv/App/', hostId: 'edge-1' } });
    const resolved = resolveWorkspace(session, {
      config: { workspaceId: null },
      workingDirectory: wd,
      platform: 'win32',
      realpath: noRealpath,
    });
    expect(resolved).not.toBeNull();
    expect(resolved?.hostId).toBe('edge-1');
    expect(resolved?.key).toBe('host:edge-1:/srv/App');
    expect(resolved?.source).toBe('cwd');
    expect(resolved?.workspaceId).toBe(workspaceIdFromKey('host:edge-1:/srv/App'));
    // Different host or different host cwd → different workspace.
    expect(resolved?.workspaceId).not.toBe(workspaceIdFromKey('host:edge-2:/srv/App'));
    expect(resolved?.workspaceId).not.toBe(workspaceIdFromKey('host:edge-1:/srv/app'));
  });

  it('never falls back to a local cwd when a non-local host is selected without a usable cwd', () => {
    const session = { id: 's1', header: { id: 's1', cwd: '/local/project' } };
    const options = { config: { workspaceId: null }, platform: 'linux' as const, realpath: noRealpath };
    // Host selected with a blank cwd; a naive fallback would use the service default/last local directory.
    const wd = fakeWorkingDirectory({ s1: { cwd: '   ', hostId: 'edge-1' } }, { defaultDirectory: '/local/default' });
    expect(resolveWorkspace(session, { ...options, workingDirectory: wd })).toBeNull();
    // A host object without a cwd field is equally unresolved — never header/local cwd.
    const hostWithoutCwd = { host: () => ({ id: 'edge-2' }), get: () => '/local/project' };
    expect(resolveWorkspace(session, { ...options, workingDirectory: hostWithoutCwd })).toBeNull();
    // Session scope refuses (tools error, hooks skip) instead of mapping the remote session locally.
    expect(resolveSessionScope(makeAgent('s1', { cwd: '/local/project' }), {
      ...options,
      config: { workspaceId: null, principalId: 'dsh' },
      workingDirectory: wd,
    })).toBeNull();
    // An explicit workspaceId override still applies and keeps the host provenance.
    expect(resolveWorkspace(session, {
      config: { workspaceId: 'ws_remote_override' },
      workingDirectory: wd,
      platform: 'linux',
      realpath: noRealpath,
    })).toEqual({
      workspaceId: 'ws_remote_override',
      source: 'override',
      cwd: '',
      hostId: 'edge-1',
      key: 'override:ws_remote_override',
    });
  });

  it('honours the workspaceId override for every session, even without a cwd', () => {
    const options = { config: { workspaceId: 'ws_team_shared' }, workingDirectory: null, platform: 'linux' as const, realpath: noRealpath };
    const noCwd = resolveWorkspace({ id: 's1', header: { id: 's1' } }, options);
    expect(noCwd).toEqual({
      workspaceId: 'ws_team_shared',
      source: 'override',
      cwd: '',
      hostId: null,
      key: 'override:ws_team_shared',
    });
    const withCwd = resolveWorkspace({ id: 's2', header: { id: 's2', cwd: '/work/a' } }, options);
    expect(withCwd?.workspaceId).toBe('ws_team_shared');
    expect(withCwd?.source).toBe('override');
    expect(withCwd?.cwd).toBe('/work/a');
  });

  it('returns null when there is neither an override nor any cwd source', () => {
    const options = { config: { workspaceId: null }, workingDirectory: fakeWorkingDirectory({}), platform: 'linux' as const, realpath: noRealpath };
    expect(resolveWorkspace({ id: 's1', header: { id: 's1' } }, options)).toBeNull();
    expect(resolveWorkspace({ id: 's1' }, options)).toBeNull();
    expect(resolveWorkspace(undefined, options)).toBeNull();
  });

  it('resolves session id from agent.id, then agent.session.id, then header id', () => {
    expect(sessionIdOf({ id: 'agent_1', session: { id: 'session_1', header: { id: 'header_1' } } })).toBe('agent_1');
    expect(sessionIdOf({ session: { id: 'session_2', header: { id: 'header_2' } } })).toBe('session_2');
    expect(sessionIdOf({ session: { header: { id: 'header_3' } } })).toBe('header_3');
    expect(sessionIdOf(undefined)).toBe('');
    expect(sessionIdOf({})).toBe('');
  });

  it('resolves an explicit scope for every core call and refuses an unresolvable one', () => {
    const options = {
      config: { workspaceId: null, principalId: 'dsh' },
      workingDirectory: null,
      platform: 'linux' as const,
      realpath: noRealpath,
    };
    const agent = makeAgent('agent_1', { cwd: '/work/project' });
    const scope = resolveSessionScope(agent, options);
    expect(scope).toEqual({
      workspaceId: workspaceIdFromKey('/work/project'),
      workspaceSource: 'cwd',
      cwd: '/work/project',
      hostId: null,
      sessionId: 'agent_1',
      agentId: 'agent_1',
      principalId: 'dsh',
    });
    const noCwd = resolveSessionScope(makeAgent('agent_2'), options);
    expect(noCwd).toBeNull();
    const principalOverride = resolveSessionScope(agent, { ...options, config: { workspaceId: null, principalId: 'team-bot' } });
    expect(principalOverride?.principalId).toBe('team-bot');
  });

  it('shares a workspace across sessions/subagents in the same cwd but keeps session ids distinct', () => {
    const options = {
      config: { workspaceId: null, principalId: 'dsh' },
      workingDirectory: null,
      platform: 'linux' as const,
      realpath: noRealpath,
    };
    const parent = resolveSessionScope(makeAgent('parent_session', { cwd: '/work/project' }), options);
    const subagent = resolveSessionScope(makeAgent('subagent_session', { cwd: '/work/project' }), options);
    const worktree = resolveSessionScope(makeAgent('worktree_session', { cwd: '/work/project-wt' }), options);
    expect(parent?.workspaceId).toBe(subagent?.workspaceId);
    expect(parent?.sessionId).not.toBe(subagent?.sessionId);
    expect(worktree?.workspaceId).not.toBe(parent?.workspaceId);
  });
});
