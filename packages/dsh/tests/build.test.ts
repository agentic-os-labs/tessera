import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FakeContext,
  invokePost,
  makeAgent,
  makeExec,
  makeTempDir,
  textResult,
} from './harness.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = join(packageRoot, 'lib', 'index.js');

function buildBundle(): string {
  execFileSync(process.execPath, [join(packageRoot, 'scripts', 'build.mjs')], {
    cwd: packageRoot,
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: 120_000,
  });
  return readFileSync(outfile, 'utf8');
}

describe('self-contained production bundle', () => {
  it('inlines core, store-sqlite and client, keeps node:sqlite as a host builtin, and leaves no workspace runtime imports', () => {
    const output = buildBundle();
    const bytes = Buffer.byteLength(output, 'utf8');
    expect(bytes).toBeGreaterThan(150_000);
    expect(existsSync(outfile)).toBe(true);
    expect(statSync(outfile).size).toBe(bytes);

    // No runtime workspace package import of any kind remains.
    expect(output).not.toMatch(/(?:from\s+|import\s*\(|require\s*\()\s*["']@agenticos\/tessera-[a-z-]+["']/);
    // No @deepseek-ai/* runtime import (the bundle is host-only and self-contained).
    expect(output).not.toMatch(/(?:from\s+|import\s*\(|require\s*\()\s*["']@deepseek-ai\//);
    // The local store stays on the host's node:sqlite builtin (never bundled or replaced by a native module).
    expect(output).toMatch(/from\s+["']node:sqlite["']|require\(\s*["']node:sqlite["']\s*\)|import\(\s*["']node:sqlite["']\s*\)/);
    expect(output).not.toMatch(/better-sqlite3|node_modules[\\/]sqlite3/);

    // Bundled modules are identifiable by their runtime markers:
    // core (TesseraError/domain), store-sqlite (backend names, SQLite file), client (HTTP operation path).
    expect(output).toContain('sqlite-content-files');
    expect(output).toContain('sqlite-fts5');
    expect(output).toContain('tessera.sqlite');
    expect(output).toContain('/v1/ops/');
    // Probe-only surface is gone: no probe tool names or JSONL observation code in the production bundle.
    expect(output).not.toContain('tessera_probe');
    expect(output).not.toContain('observations.jsonl');
    expect(output).toContain('ctx_search');
    expect(output).toContain('ctx_get');
    expect(output).toContain('ctx_resume');
    expect(output).toContain('ctx_doctor');
    expect(output).toContain('ctx_purge');
    expect(output).toContain('ctx_stats');
  });

  it('exports the plugin contract (name, inject, apply, tool lists) from the built bundle', async () => {
    buildBundle();
    const imported = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
    expect(imported.name).toBe('tessera-dsh');
    expect(imported.inject).toEqual(['tools']);
    expect(typeof imported.apply).toBe('function');
    expect(imported.EXECUTION_DECISION).toBe('disabled-by-default');
    expect(imported.DEFAULT_TOOL_NAMES).toEqual(['ctx_search', 'ctx_get', 'ctx_resume']);
    expect(imported.ADMIN_TOOL_NAMES).toEqual(['ctx_stats', 'ctx_doctor', 'ctx_purge']);
    expect(imported.POINTER_MARKER).toBe('[Tessera artifact]');
    expect(imported.RESUME_NOTE_SOURCE_KIND).toBe('tessera-dsh');
  });

  it('runs the built bundle end to end: registers tools, captures a large result through node:sqlite and recovers it via ctx_get', async () => {
    buildBundle();
    const imported = await import(`${pathToFileURL(outfile).href}?t=${Date.now() + 1}`);
    const temp = makeTempDir();
    const ctx = new FakeContext();
    try {
      imported.apply(ctx, { dataDir: temp.dir, workspaceId: 'ws_built' });
      expect(ctx.registered.map((tool: any) => tool.name)).toEqual(['ctx_search', 'ctx_get', 'ctx_resume']);
      const agent = makeAgent('session_1', { cwd: temp.dir });
      const original = `BUILT-BUNDLE ${'b'.repeat(6000)}`;
      const captured = await invokePost(ctx, makeExec(agent, { name: 'pwsh', callId: 'c_built' }), textResult(original));
      const pointer = captured.returned.content?.[0]?.text ?? '';
      expect(pointer.startsWith('[Tessera artifact]')).toBe(true);
      const artifactId = /artifact: (art_[0-9a-f]{32})/.exec(pointer)?.[1];
      expect(artifactId).toBeDefined();
      const getTool = ctx.tool('ctx_get');
      const got = await getTool.execute({ artifactId, maxChars: 16000 }, makeExec(agent)) as any;
      expect(got.text).toBe(original);
      expect(got.totalChars).toBe(original.length);
      const searchTool = ctx.tool('ctx_search');
      const search = await searchTool.execute({ query: 'BUILT-BUNDLE' }, makeExec(agent)) as any;
      expect(search.hitCount).toBe(1);
      expect(search.hits[0].artifactId).toBe(artifactId);
      const resumeTool = ctx.tool('ctx_resume');
      const saved = await resumeTool.execute({ action: 'save', items: [{ kind: 'goal', text: 'built bundle checkpoint' }] }, makeExec(agent)) as any;
      expect(saved.revision).toBe(1);
      await ctx.dispose();
      expect(ctx.disposeErrors).toEqual([]);
    } finally {
      await ctx.dispose();
      temp.cleanup();
    }
  });

  it('keeps the built artifact independent of the workspace checkout (no relative paths to packages/)', () => {
    const output = readFileSync(outfile, 'utf8');
    // Bundled code should not contain runtime paths into the monorepo layout.
    expect(output).not.toMatch(/packages[\\/](core|store-sqlite|client)[\\/]src/);
    expect(output).not.toMatch(/\.\.\/\.\.\/packages/);
  });
});
