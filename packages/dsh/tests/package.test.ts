import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const manifestUrl = new URL('../package.json', import.meta.url);
const manifest = JSON.parse(readFileSync(fileURLToPath(manifestUrl), 'utf8')) as Record<string, any>;

describe('package manifest guard', () => {
  it('pins engines.dsh to the current 0.3.0 line only (no 0.1/0.2 back-support)', () => {
    // Keep the range narrow: ^0.3.0-rc.3 is accepted by 0.3.0-rc.4 and rejects
    // 0.1/0.2 and 0.4.0 under DSH's includePrerelease compatibility evaluator.
    expect(manifest.engines?.dsh).toBe('^0.3.0-rc.3');
    expect(String(manifest.engines?.dsh)).not.toContain('0.1.');
    expect(String(manifest.engines?.dsh)).not.toContain('0.2.');
    expect(String(manifest.engines?.dsh)).not.toContain('<0.4.0-0');
  });

  it('stays a private DSH bundle with no runtime dependencies (core/client are build-time only)', () => {
    expect(manifest.name).toBe('@agenticos/tessera-dsh');
    expect(manifest.private).toBe(true);
    expect(manifest.type).toBe('module');
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml');
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.devDependencies?.['@agenticos/tessera-core']).toBe('workspace:*');
    expect(manifest.devDependencies?.['@agenticos/tessera-client']).toBe('workspace:*');
    expect(JSON.stringify(manifest)).not.toContain('@deepseek-ai/');
  });
});
