import { afterEach, describe, expect, it } from 'vitest';
import { chunkText } from '@agenticos/tessera-core';
import { PRINCIPAL, SESSION, StoreFixture, WORKSPACE } from './helpers.js';

const fixture = new StoreFixture();
afterEach(async () => {
  await fixture.cleanup();
});

const TARGET_CHARS = 60_000;

/** Deterministic 60,000-character text with a unique marker at a fixed offset. */
function buildSixtyThousandCharText(marker: string): string {
  const base =
    'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua ';
  let text = '';
  while (text.length < TARGET_CHARS) text += base;
  text = text.slice(0, TARGET_CHARS);
  const at = 29_990;
  const patched = `${text.slice(0, at)} ${marker} ${text.slice(at + marker.length + 2)}`;
  if (patched.length !== TARGET_CHARS) throw new Error(`perf fixture is ${patched.length} chars, expected ${TARGET_CHARS}`);
  return patched;
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

describe('SQLite store performance baseline', () => {
  it('measures ingest, search and get for a 60,000-character artifact (median of 6 runs)', async () => {
    const handle = fixture.open();
    const runs = 6;
    const ingestMs: number[] = [];
    const searchMs: number[] = [];
    const getMs: number[] = [];
    const dedupeMs: number[] = [];
    const commonSearchMs: number[] = [];
    let chunks = 0;
    let lastText = '';
    let lastArtifactId = '';

    for (let index = 0; index < runs; index += 1) {
      const marker = `perfmarker${String(index).padStart(4, '0')}`;
      const text = buildSixtyThousandCharText(marker);
      if (index === 0) {
        chunks = chunkText(text).length;
        expect(chunks).toBeGreaterThan(20);
      }

      const ingestStart = performance.now();
      const ingested = await handle.tessera.ingest({
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        source: { kind: 'tool', name: 'perf' },
        content: [{ kind: 'text', text }],
      });
      ingestMs.push(performance.now() - ingestStart);
      expect(ingested.created).toBe(true);

      const searchStart = performance.now();
      const found = await handle.tessera.search({ workspaceId: WORKSPACE, query: marker, limit: 8, maxSnippetChars: 200 });
      searchMs.push(performance.now() - searchStart);
      expect(found.hits).toHaveLength(1);
      expect(found.hits[0]!.artifactId).toBe(ingested.artifact.id);
      expect(found.hits[0]!.snippet).toContain('perfmarker');

      const getStart = performance.now();
      const retrieved = await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: ingested.artifact.id });
      getMs.push(performance.now() - getStart);
      expect(retrieved.blocks).toEqual([{ kind: 'text', text }]);
      expect(retrieved.artifact.byteSize).toBe(TARGET_CHARS);

      const dedupeStart = performance.now();
      const deduplicated = await handle.tessera.ingest({
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        source: { kind: 'tool', name: 'perf' },
        content: [{ kind: 'text', text }],
      });
      dedupeMs.push(performance.now() - dedupeStart);
      expect(deduplicated.created).toBe(false);
      expect(deduplicated.deduplicated).toBe(true);
      expect(deduplicated.artifact.id).toBe(ingested.artifact.id);

      const commonStart = performance.now();
      const common = await handle.tessera.search({ workspaceId: WORKSPACE, query: 'lorem', limit: 8, maxSnippetChars: 400 });
      commonSearchMs.push(performance.now() - commonStart);
      expect(common.hits.length).toBeGreaterThan(0);
      expect(common.hits.length).toBeLessThanOrEqual(8);

      lastText = text;
      lastArtifactId = ingested.artifact.id;
    }

    const diagnostics = await handle.diagnostics();
    const summary = {
      chars: lastText.length,
      chunks,
      runs,
      ingestMedianMs: round(median(ingestMs)),
      ingestMinMs: round(Math.min(...ingestMs)),
      ingestMaxMs: round(Math.max(...ingestMs)),
      searchMedianMs: round(median(searchMs)),
      searchMinMs: round(Math.min(...searchMs)),
      searchMaxMs: round(Math.max(...searchMs)),
      getMedianMs: round(median(getMs)),
      getMinMs: round(Math.min(...getMs)),
      getMaxMs: round(Math.max(...getMs)),
      dedupeIngestMedianMs: round(median(dedupeMs)),
      commonSearchMedianMs: round(median(commonSearchMs)),
      artifacts: diagnostics.artifacts,
      chunksIndexed: diagnostics.chunks,
    };
    // Kept as a single line so the baseline is easy to copy into the README and progress ledger.
    console.log(`PERF_BASELINE ${JSON.stringify(summary)}`);

    expect(summary.artifacts).toBe(runs);
    expect(summary.chunksIndexed).toBe(runs * chunks);
    expect(summary.ingestMedianMs).toBeLessThan(2_000);
    expect(summary.searchMedianMs).toBeLessThan(1_000);
    expect(summary.getMedianMs).toBeLessThan(1_000);
    expect(summary.dedupeIngestMedianMs).toBeLessThan(2_000);
    expect(summary.commonSearchMedianMs).toBeLessThan(1_000);
    // The hot path must stay far below the context it saves (60,000 chars ~ 15,000 estimated tokens).
    expect(summary.ingestMedianMs + summary.searchMedianMs + summary.getMedianMs).toBeLessThan(3_000);
    expect(lastArtifactId).toMatch(/^art_/);
    expect((await handle.diagnostics()).ok).toBe(true);
  }, 60_000);
});
