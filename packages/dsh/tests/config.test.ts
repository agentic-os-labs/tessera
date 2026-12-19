import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  CONFIG_BOUNDS,
  DEFAULT_CAPTURE_MIN_CHARS,
  DEFAULT_DATA_DIR_OWNER,
  DEFAULT_DIAGNOSTICS_MAX,
  DEFAULT_PRINCIPAL_ID,
  DEFAULT_REMOTE_TIMEOUT_MS,
  DEFAULT_REPLACE_PREVIEW_CHARS,
  DEFAULT_RESUME_NOTE_MAX_CHARS,
  DEFAULT_RESUME_NOTE_TIMEOUT_MS,
  defaultDataDir,
  normalizeRemoteUrl,
  resolveConfig,
  resolveDshHome,
} from '../src/config.js';

function expectConfigError(raw: unknown, env: Record<string, string | undefined>, pattern: RegExp): void {
  let caught: unknown;
  try {
    resolveConfig(raw, env);
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected ConfigError for ${JSON.stringify(raw)}`).toBeInstanceOf(ConfigError);
  expect((caught as Error).message).toMatch(pattern);
  expect((caught as Error).message.startsWith('tessera-dsh: ')).toBe(true);
}

describe('config resolution (D1–D7, D9–D11)', () => {
  it('applies the accepted production defaults (capture/replace/resume ON, admin/exec OFF)', () => {
    const config = resolveConfig({}, {});
    expect(config.workspaceId).toBeNull();
    expect(config.principalId).toBe('dsh');
    expect(config.dataDir).toBe(join(homedir(), '.dsh', 'data', 'tessera-dsh'));
    expect(config.dataDirSource).toBe('dsh-data');
    expect(config.remote).toBeNull();
    expect(config.remoteUrl).toBe('');
    expect(config.remoteWarning).toBe('');
    expect(config.remoteTimeoutMs).toBe(5000);
    expect(config.captureEnabled).toBe(true);
    expect(config.replaceLargeResults).toBe(true);
    expect(config.captureMinChars).toBe(4000);
    expect(config.replacePreviewChars).toBe(480);
    expect(config.excludeTools).toEqual([]);
    expect(config.capturePtcNested).toBe(false);
    expect(config.replacePtcNested).toBe(false);
    expect(config.resumeNoteEnabled).toBe(true);
    expect(config.resumeNoteMaxChars).toBe(2000);
    expect(config.resumeNoteTimeoutMs).toBe(1000);
    expect(config.resumeNotePreamble).toBeNull();
    expect(config.adminTools).toBe(false);
    expect(config.execToolEnabled).toBe(false);
    expect(config.ledgerUsage).toBe(true);
    expect(config.ledgerRetrieval).toBe(true);
    expect(config.diagnosticsMax).toBe(200);
    expect(config.unknownKeys).toEqual([]);
    // Constants mirror the resolved defaults.
    expect(DEFAULT_PRINCIPAL_ID).toBe('dsh');
    expect(DEFAULT_CAPTURE_MIN_CHARS).toBe(4000);
    expect(DEFAULT_REPLACE_PREVIEW_CHARS).toBe(480);
    expect(DEFAULT_RESUME_NOTE_MAX_CHARS).toBe(2000);
    expect(DEFAULT_RESUME_NOTE_TIMEOUT_MS).toBe(1000);
    expect(DEFAULT_REMOTE_TIMEOUT_MS).toBe(5000);
    expect(DEFAULT_DIAGNOSTICS_MAX).toBe(200);
    expect(DEFAULT_DATA_DIR_OWNER).toBe('tessera-dsh');
  });

  it('resolves <DSH_HOME>/data/tessera-dsh mirroring DSH home-paths (data category, D4)', () => {
    expect(defaultDataDir({ DSH_HOME: 'C:\\dsh-home' })).toBe(resolve('C:\\dsh-home', 'data', 'tessera-dsh'));
    expect(resolveDshHome({ DSH_HOME: '  C:\\dsh-home  ' })).toBe(resolve('C:\\dsh-home'));
    // Empty/whitespace DSH_HOME is unset → ~/.dsh.
    expect(resolveDshHome({ DSH_HOME: '   ' })).toBe(resolve(join(homedir(), '.dsh')));
    expect(resolveDshHome({})).toBe(resolve(join(homedir(), '.dsh')));
    // ~ expansion.
    expect(resolveDshHome({ DSH_HOME: '~/custom-dsh' })).toBe(resolve(join(homedir(), 'custom-dsh')));
    const config = resolveConfig({}, { DSH_HOME: 'C:\\dsh-home' });
    expect(config.dataDir).toBe(join(resolve('C:\\dsh-home'), 'data', 'tessera-dsh'));
    expect(config.dataDirSource).toBe('dsh-data');
  });

  it('resolves dataDir config > env > default and makes it absolute', () => {
    const env = { TESSERA_DSH_DATA_DIR: 'C:\\env-data', DSH_HOME: 'C:\\dsh-home' };
    const fromEnv = resolveConfig({}, env);
    expect(fromEnv.dataDir).toBe(resolve('C:\\env-data'));
    expect(fromEnv.dataDirSource).toBe('env');

    const fromConfig = resolveConfig({ dataDir: 'C:\\config-data' }, env);
    expect(fromConfig.dataDir).toBe(resolve('C:\\config-data'));
    expect(fromConfig.dataDirSource).toBe('config');

    const relative = resolveConfig({ dataDir: 'relative/data' }, {});
    expect(relative.dataDir).toBe(resolve('relative/data'));
    expect(relative.dataDirSource).toBe('config');

    const home = resolveConfig({ dataDir: '~/tessera-data' }, {});
    expect(home.dataDir).toBe(resolve(join(homedir(), 'tessera-data')));

    // Blank explicit dataDir falls back to env/default rather than throwing.
    expect(resolveConfig({ dataDir: '   ' }, env).dataDir).toBe(resolve('C:\\env-data'));
    expect(resolveConfig({ dataDir: null }, {}).dataDirSource).toBe('dsh-data');
  });

  it('resolves remote mode only when both URL and token are present; config wins per field over env', () => {
    const env = { TESSERA_DSH_URL: 'http://127.0.0.1:8797', TESSERA_DSH_TOKEN: 'env-token' };
    const fromEnv = resolveConfig({}, env);
    expect(fromEnv.remote).toEqual({ url: 'http://127.0.0.1:8797', token: 'env-token' });
    expect(fromEnv.remoteUrl).toBe('http://127.0.0.1:8797');
    expect(fromEnv.remoteWarning).toBe('');

    const explicit = resolveConfig({ remoteUrl: 'http://127.0.0.1:9000/prefix/', remoteToken: 'config-token' }, env);
    expect(explicit.remote).toEqual({ url: 'http://127.0.0.1:9000/prefix', token: 'config-token' });
    expect(explicit.remoteUrl).toBe('http://127.0.0.1:9000/prefix');

    const mixedUrl = resolveConfig({ remoteUrl: 'http://127.0.0.1:9000' }, env);
    expect(mixedUrl.remote).toEqual({ url: 'http://127.0.0.1:9000', token: 'env-token' });
    const mixedToken = resolveConfig({ remoteToken: 'config-token' }, env);
    expect(mixedToken.remote).toEqual({ url: 'http://127.0.0.1:8797', token: 'config-token' });

    const urlOnly = resolveConfig({ remoteUrl: 'http://127.0.0.1:9000' }, {});
    expect(urlOnly.remote).toBeNull();
    expect(urlOnly.remoteUrl).toBe('');
    expect(urlOnly.remoteWarning).toContain('TESSERA_DSH_TOKEN');
    expect(urlOnly.remoteWarning).toContain('local store');

    const tokenOnly = resolveConfig({}, { TESSERA_DSH_TOKEN: 'orphan-token' });
    expect(tokenOnly.remote).toBeNull();
    expect(tokenOnly.remoteWarning).toContain('TESSERA_DSH_URL');
  });

  it('validates the remote URL strictly without echoing credentials', () => {
    expect(normalizeRemoteUrl('https://tessera.example:8443/api/')).toBe('https://tessera.example:8443/api');
    expect(normalizeRemoteUrl('http://127.0.0.1:8797')).toBe('http://127.0.0.1:8797');

    expectConfigError({ remoteUrl: 'not a url', remoteToken: 't' }, {}, /config\.remoteUrl/);
    expectConfigError({ remoteUrl: 'ftp://example.com', remoteToken: 't' }, {}, /http or https/);
    let caught: unknown;
    try {
      resolveConfig({ remoteUrl: 'http://user:sup3r-secret@127.0.0.1:9000', remoteToken: 't' }, {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toMatch(/config\.remoteUrl/);
    expect((caught as Error).message).not.toContain('sup3r-secret');
    expectConfigError({ remoteUrl: 'http://127.0.0.1:9000?x=1', remoteToken: 't' }, {}, /query string or fragment/);
    expectConfigError({ remoteUrl: 'http://127.0.0.1:9000#frag', remoteToken: 't' }, {}, /query string or fragment/);
    expectConfigError({ remoteUrl: 'http://127.0.0.1:9000', remoteToken: 'has space' }, {}, /config\.remoteToken/);
    expectConfigError({ remoteUrl: 'http://127.0.0.1:9000', remoteToken: 123 }, {}, /config\.remoteToken/);
    // Half-configured remote with an invalid URL stays local and warns instead of failing.
    const half = resolveConfig({ remoteUrl: 'not a url' }, {});
    expect(half.remote).toBeNull();
    expect(half.remoteWarning).toContain('TESSERA_DSH_TOKEN');
  });

  it('treats null/undefined as unset but rejects wrong types and out-of-range values naming the key', () => {
    const cleared = resolveConfig({
      workspaceId: null,
      dataDir: null,
      remoteUrl: null,
      remoteToken: null,
      captureEnabled: null,
      captureMinChars: null,
      excludeTools: null,
      resumeNoteMaxChars: null,
      adminTools: null,
      diagnosticsMax: null,
    }, {});
    expect(cleared.captureEnabled).toBe(true);
    expect(cleared.captureMinChars).toBe(4000);
    expect(cleared.excludeTools).toEqual([]);

    expectConfigError('not-an-object', {}, /config must be an object/);
    expectConfigError([], {}, /config must be an object/);
    expectConfigError({ captureEnabled: 'yes' }, {}, /config\.captureEnabled must be a boolean/);
    expectConfigError({ captureEnabled: 1 }, {}, /config\.captureEnabled must be a boolean/);
    expectConfigError({ replaceLargeResults: 'true' }, {}, /config\.replaceLargeResults/);
    expectConfigError({ adminTools: 'false' }, {}, /config\.adminTools/);
    expectConfigError({ execToolEnabled: 'no' }, {}, /config\.execToolEnabled/);
    expectConfigError({ ledgerUsage: 1 }, {}, /config\.ledgerUsage/);
    expectConfigError({ ledgerRetrieval: 0 }, {}, /config\.ledgerRetrieval/);
    expectConfigError({ capturePtcNested: 'yes' }, {}, /config\.capturePtcNested/);
    expectConfigError({ captureMinChars: '4000' }, {}, /config\.captureMinChars must be an integer/);
    expectConfigError({ captureMinChars: 4000.5 }, {}, /config\.captureMinChars must be an integer/);
    expectConfigError({ captureMinChars: 499 }, {}, /config\.captureMinChars must be between 500 and 1000000/);
    expectConfigError({ captureMinChars: 1_000_001 }, {}, /config\.captureMinChars must be between/);
    expectConfigError({ replacePreviewChars: 79 }, {}, /config\.replacePreviewChars must be between 80 and 4000/);
    expectConfigError({ replacePreviewChars: 4001 }, {}, /config\.replacePreviewChars must be between/);
    expectConfigError({ remoteTimeoutMs: 249 }, {}, /config\.remoteTimeoutMs must be between 250 and 60000/);
    expectConfigError({ remoteTimeoutMs: 60_001 }, {}, /config\.remoteTimeoutMs must be between/);
    expectConfigError({ resumeNoteMaxChars: 199 }, {}, /config\.resumeNoteMaxChars must be between 200 and 4000/);
    expectConfigError({ resumeNoteMaxChars: 4001 }, {}, /config\.resumeNoteMaxChars must be between/);
    expectConfigError({ resumeNoteTimeoutMs: 49 }, {}, /config\.resumeNoteTimeoutMs must be between 50 and 5000/);
    expectConfigError({ resumeNoteTimeoutMs: 5001 }, {}, /config\.resumeNoteTimeoutMs must be between/);
    expectConfigError({ diagnosticsMax: 99 }, {}, /config\.diagnosticsMax must be between 100 and 1000/);
    expectConfigError({ diagnosticsMax: 1001 }, {}, /config\.diagnosticsMax must be between/);
    expectConfigError({ principalId: '' }, {}, /config\.principalId must be a non-empty string/);
    expectConfigError({ principalId: 'x'.repeat(65) }, {}, /config\.principalId must be at most 64 characters/);
    expectConfigError({ workspaceId: 'w'.repeat(97) }, {}, /config\.workspaceId must be at most 96 characters/);
    expectConfigError({ dataDir: 'd'.repeat(4097) }, {}, /config\.dataDir must be at most 4096 characters/);
    expectConfigError({ excludeTools: 'read' }, {}, /config\.excludeTools must be an array/);
    expectConfigError({ excludeTools: ['read', 7] }, {}, /config\.excludeTools\[1\] must be a string/);
    expectConfigError({ excludeTools: ['ok', '   '] }, {}, /config\.excludeTools\[1\] must be a non-empty tool name/);
    expectConfigError({ excludeTools: Array.from({ length: 65 }, (_, index) => `tool_${index}`) }, {}, /at most 64 names/);
    expectConfigError({ resumeNotePreamble: 'p'.repeat(201) }, {}, /config\.resumeNotePreamble must be at most 200 characters/);
    expectConfigError({ remoteToken: 't'.repeat(8193) }, {}, /config\.remoteToken must be at most 8192 characters/);
    expectConfigError({ remoteToken: 'bad\ntoken' }, {}, /config\.remoteToken must be a single token/);
  });

  it('validates PTC nested options and refuses resumeNoteOnCompaction=true (D3/D9)', () => {
    const ptc = resolveConfig({ capturePtcNested: true, replacePtcNested: true }, {});
    expect(ptc.capturePtcNested).toBe(true);
    expect(ptc.replacePtcNested).toBe(true);
    expectConfigError({ replacePtcNested: true }, {}, /replacePtcNested requires capturePtcNested: true/);
    // capturePtcNested alone (capture-only) is allowed; capture off just means nothing is captured.
    expect(resolveConfig({ capturePtcNested: true }, {}).replacePtcNested).toBe(false);

    const allowedFalse = resolveConfig({ resumeNoteOnCompaction: false }, {});
    expect(allowedFalse.unknownKeys).toEqual([]);
    expectConfigError({ resumeNoteOnCompaction: true }, {}, /resumeNoteOnCompaction=true is not supported in v1/);
    expectConfigError({ resumeNoteOnCompaction: 'yes' }, {}, /resumeNoteOnCompaction must be a boolean/);
  });

  it('accepts explicit valid values and normalizes excludeTools / preamble / workspace override', () => {
    const config = resolveConfig({
      workspaceId: 'ws_shared',
      principalId: 'team-bot',
      captureEnabled: false,
      replaceLargeResults: false,
      captureMinChars: 500,
      replacePreviewChars: 80,
      excludeTools: [' read ', 'pwsh', 'read'],
      capturePtcNested: true,
      replacePtcNested: true,
      resumeNoteEnabled: false,
      resumeNoteMaxChars: 4000,
      resumeNoteTimeoutMs: 50,
      resumeNotePreamble: '  Custom resume preamble.  ',
      adminTools: true,
      ledgerUsage: false,
      ledgerRetrieval: false,
      diagnosticsMax: 1000,
      remoteTimeoutMs: 250,
    }, {});
    expect(config.workspaceId).toBe('ws_shared');
    expect(config.principalId).toBe('team-bot');
    expect(config.captureEnabled).toBe(false);
    expect(config.replaceLargeResults).toBe(false);
    expect(config.captureMinChars).toBe(500);
    expect(config.replacePreviewChars).toBe(80);
    expect(config.excludeTools).toEqual(['read', 'pwsh']);
    expect(config.capturePtcNested).toBe(true);
    expect(config.replacePtcNested).toBe(true);
    expect(config.resumeNoteEnabled).toBe(false);
    expect(config.resumeNoteMaxChars).toBe(4000);
    expect(config.resumeNoteTimeoutMs).toBe(50);
    expect(config.resumeNotePreamble).toBe('Custom resume preamble.');
    expect(config.adminTools).toBe(true);
    expect(config.ledgerUsage).toBe(false);
    expect(config.ledgerRetrieval).toBe(false);
    expect(config.diagnosticsMax).toBe(1000);
    expect(config.remoteTimeoutMs).toBe(250);
    // Bounds table matches the enforced values.
    expect(CONFIG_BOUNDS.captureMinChars).toEqual({ min: 500, max: 1_000_000 });
    expect(CONFIG_BOUNDS.replacePreviewChars).toEqual({ min: 80, max: 4_000 });
  });

  it('warns about unknown keys (including removed probe keys) without failing activation', () => {
    const config = resolveConfig({
      observationDir: 'C:\\old',
      replaceToolNames: ['tessera_probe'],
      replaceMinChars: 1000,
      injectResumeNote: true,
      somethingNew: 1,
      captureEnabled: true,
    }, {});
    expect(config.unknownKeys).toEqual(['injectResumeNote', 'observationDir', 'replaceMinChars', 'replaceToolNames', 'somethingNew']);
    expect(config.captureEnabled).toBe(true);
    // Known keys with null are not unknown.
    expect(resolveConfig({ remoteUrl: null, workspaceId: null }, {}).unknownKeys).toEqual([]);
  });
});
