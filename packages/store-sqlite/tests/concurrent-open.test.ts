import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { StoreFixture, queryOnDatabase } from './helpers.js';

const fixture = new StoreFixture();
afterEach(async () => {
  await fixture.cleanup();
});

// Child processes import the built package (`lib/`), which the package test script builds before vitest runs.
const storeLibUrl = pathToFileURL(fileURLToPath(new URL('../lib/index.js', import.meta.url))).href;

function openInChild(dataDir: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const script = `
    const { createSqliteTessera } = await import(${JSON.stringify(storeLibUrl)});
    try {
      const store = createSqliteTessera({ dataDir: ${JSON.stringify(dataDir)}, busyTimeoutMs: 10000 });
      await store.close();
      process.stdout.write('ok');
    } catch (error) {
      process.stderr.write(String(error && error.stack ? error.stack : error));
      process.exitCode = 1;
    }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('concurrent first-open migration race', () => {
  it('lets 10 processes open a fresh database simultaneously without migration or WAL races', async () => {
    const dataDir = fixture.dir('tessera-open-race-');
    const results = await Promise.all(Array.from({ length: 10 }, () => openInChild(dataDir)));
    const failures = results
      .filter((result) => result.code !== 0 || result.stdout !== 'ok')
      .map((result) => `code=${String(result.code)} stdout=${JSON.stringify(result.stdout)} stderr=${result.stderr.trim().split('\n').slice(0, 4).join(' | ')}`);
    expect(failures).toEqual([]);

    const handle = fixture.open({ dataDir });
    expect(await handle.diagnostics()).toMatchObject({ ok: true, schemaVersion: 1 });
    expect(await queryOnDatabase<{ version: number; name: string }>(handle.paths.databasePath, 'SELECT version, name FROM schema_migrations')).toEqual([
      { version: 1, name: 'initial-store' },
    ]);
    expect(await queryOnDatabase<{ user_version: number }>(handle.paths.databasePath, 'PRAGMA user_version')).toEqual([{ user_version: 1 }]);

    // The concurrently created database is fully usable afterwards.
    const ingested = await handle.tessera.ingest({
      workspaceId: 'ws_race',
      principalId: 'u_race',
      source: { kind: 'tool', name: 'race' },
      content: [{ kind: 'text', text: 'post race ingest' }],
    });
    expect(ingested.created).toBe(true);
    expect((await handle.tessera.search({ workspaceId: 'ws_race', query: 'race' })).hits).toHaveLength(1);
  }, 30_000);
});
