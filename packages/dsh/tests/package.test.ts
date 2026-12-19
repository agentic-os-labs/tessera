import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PLUGIN_VERSION } from '../src/config.js';

const manifestUrl = new URL('../package.json', import.meta.url);
const manifest = JSON.parse(readFileSync(fileURLToPath(manifestUrl), 'utf8')) as Record<string, any>;
const patchUrl = new URL('../cordis.patch.yml', import.meta.url);
const patch = readFileSync(fileURLToPath(patchUrl), 'utf8');

const EXPECTED_FILES = ['lib', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg', 'README.md', 'LICENSE'];
const INSTALL_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];

describe('package manifest guard', () => {
  it('pins engines.dsh to the current 0.3.0 line only (no 0.1/0.2 back-support)', () => {
    // Keep the range narrow: ^0.3.0-rc.3 is accepted by 0.3.0-rc.4 and rejects
    // 0.1/0.2 and 0.4.0 under DSH's includePrerelease compatibility evaluator.
    expect(manifest.engines?.dsh).toBe('^0.3.0-rc.3');
    expect(String(manifest.engines?.dsh)).not.toContain('0.1.');
    expect(String(manifest.engines?.dsh)).not.toContain('0.2.');
    expect(String(manifest.engines?.dsh)).not.toContain('<0.4.0-0');
  });

  it('is a private self-contained DSH bundle with no runtime dependencies', () => {
    expect(manifest.name).toBe('@agenticos/tessera-dsh');
    expect(manifest.private).toBe(true);
    expect(manifest.type).toBe('module');
    expect(manifest.license).toBe('MIT');
    expect(manifest.author).toBe('Agentic OS Labs');
    expect(typeof manifest.description).toBe('string');
    expect(manifest.description).toMatch(/Tessera Local DSH adapter/i);
    expect(manifest.description).not.toMatch(/probe/i);
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml');
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.optionalDependencies).toBeUndefined();
    expect(manifest.peerDependencies).toBeUndefined();
    expect(JSON.stringify(manifest)).not.toContain('@deepseek-ai/');
    expect(manifest.scripts?.build).toContain('scripts/build.mjs');
    expect(manifest.scripts?.typecheck).toContain('tsc -p tsconfig.json --noEmit');
    expect(manifest.scripts?.test).toContain('vitest run');
  });

  it('declares the 0.1.0 release version and keeps it aligned with the runtime-reported PLUGIN_VERSION', () => {
    // ctx_doctor and the plugin/apply log report PLUGIN_VERSION; it must not drift
    // from the package version shown by Plugin Manager (version 0.1.0 = first local edition).
    expect(manifest.version).toBe('0.1.0');
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(PLUGIN_VERSION).toBe(manifest.version);
  });

  it('exports the runtime entry, locale resources, icon and package.json', () => {
    expect(manifest.exports).toEqual({
      '.': './lib/index.js',
      './locale/*.json': './locale/*.json',
      './icon': './icon.svg',
      './package.json': './package.json',
    });
    const exported = Object.values(manifest.exports as Record<string, string>);
    expect(exported).toContain('./lib/index.js');
    expect(exported).toContain('./locale/*.json');
    expect(exported).toContain('./icon.svg');
    expect(exported).toContain('./package.json');
  });

  it('packs runtime, patch, locale, docs, icon, README and LICENSE through files', () => {
    expect(manifest.files).toBeDefined();
    expect(Array.isArray(manifest.files)).toBe(true);
    expect([...manifest.files].sort()).toEqual([...EXPECTED_FILES].sort());
    expect(manifest.files).toEqual(expect.arrayContaining(EXPECTED_FILES));
    // The tarball is an installable bundle, not a source checkout: no src/tests/scripts.
    for (const devOnly of ['src', 'tests', 'scripts', 'tsconfig.json']) {
      expect(manifest.files).not.toContain(devOnly);
    }
    // The detail document and its preview live under docs/ (covered by the "docs" entry).
    expect(manifest.files).toContain('docs');
    expect(manifest.files).toContain('icon.svg');
  });

  it('has no install lifecycle scripts and builds the self-contained bundle before packing', () => {
    for (const script of INSTALL_LIFECYCLE_SCRIPTS) {
      expect(manifest.scripts?.[script]).toBeUndefined();
    }
    expect(manifest.scripts?.prepack).toContain('scripts/ensure-deps.mjs');
    expect(manifest.scripts?.prepack).toContain('scripts/build.mjs');
    // No registry/install-time hooks at all beyond build/typecheck/test/prepack.
    expect(Object.keys(manifest.scripts ?? {}).sort()).toEqual(['build', 'prepack', 'test', 'typecheck']);
  });

  it('keeps core, store-sqlite and client as build-time workspace devDependencies only', () => {
    expect(manifest.devDependencies?.['@agenticos/tessera-core']).toBe('workspace:*');
    expect(manifest.devDependencies?.['@agenticos/tessera-store-sqlite']).toBe('workspace:*');
    expect(manifest.devDependencies?.['@agenticos/tessera-client']).toBe('workspace:*');
    const runtimeDeps = Object.keys(manifest.dependencies ?? {});
    expect(runtimeDeps).toEqual([]);
    // `node:sqlite` and every other Node API stay builtins; no native module dependency.
    expect(JSON.stringify(manifest)).not.toMatch(/sqlite3|better-sqlite3|node-sqlite/i);
  });
});

describe('production cordis.patch.yml guard', () => {
  it('inserts the production row id/name (no probe row)', () => {
    expect(patch).toMatch(/-\s*insert:/);
    expect(patch).toMatch(/id:\s*tessera-dsh\b/);
    expect(patch).toMatch(/name:\s*'@agenticos\/tessera-dsh'/);
    expect(patch).not.toMatch(/tessera-dsh-probe|tessera_probe|tessera_probe_report/);
    expect(patch).not.toMatch(/observationDir|observeOuter|observeResult|injectResumeNote|replaceToolNames|replaceMinChars/);
  });

  it('sets the accepted production defaults explicitly (capture/replace/resume ON; admin/exec OFF)', () => {
    const active = patch.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
    expect(active).toMatch(/captureEnabled:\s*true/);
    expect(active).toMatch(/replaceLargeResults:\s*true/);
    expect(active).toMatch(/captureMinChars:\s*4000/);
    expect(active).toMatch(/replacePreviewChars:\s*480/);
    expect(active).toMatch(/excludeTools:\s*\[\]/);
    expect(active).toMatch(/capturePtcNested:\s*false/);
    expect(active).toMatch(/replacePtcNested:\s*false/);
    expect(active).toMatch(/resumeNoteEnabled:\s*true/);
    expect(active).toMatch(/resumeNoteMaxChars:\s*2000/);
    expect(active).toMatch(/resumeNoteTimeoutMs:\s*1000/);
    expect(active).toMatch(/adminTools:\s*false/);
    expect(active).toMatch(/execToolEnabled:\s*false/);
    expect(active).toMatch(/ledgerUsage:\s*true/);
    expect(active).toMatch(/ledgerRetrieval:\s*true/);
    expect(active).toMatch(/diagnosticsMax:\s*200/);
    expect(active).toMatch(/principalId:\s*dsh\b/);
  });

  it('documents every config key with its default and never embeds a remote token', () => {
    for (const key of [
      'workspaceId',
      'principalId',
      'dataDir',
      'remoteUrl',
      'remoteToken',
      'remoteTimeoutMs',
      'captureEnabled',
      'replaceLargeResults',
      'captureMinChars',
      'replacePreviewChars',
      'excludeTools',
      'capturePtcNested',
      'replacePtcNested',
      'resumeNoteEnabled',
      'resumeNoteMaxChars',
      'resumeNoteTimeoutMs',
      'resumeNotePreamble',
      'adminTools',
      'execToolEnabled',
      'ledgerUsage',
      'ledgerRetrieval',
      'diagnosticsMax',
    ]) {
      expect(patch).toMatch(new RegExp(`\\b${key}\\b`));
    }
    expect(patch).toContain('TESSERA_DSH_TOKEN');
    expect(patch).toContain('TESSERA_DSH_DATA_DIR');
    expect(patch).toContain('TESSERA_DSH_URL');
    // No literal token assignment (only env indirection / commented placeholders).
    expect(patch).not.toMatch(/remoteToken:\s*['"][A-Za-z0-9._-]{8,}['"]/);
    expect(patch).toMatch(/data\/tessera-dsh/);
    expect(patch).toMatch(/ctx_search, ctx_get, ctx_resume/);
    expect(patch).toMatch(/No ctx_execute exists/);
  });
});
