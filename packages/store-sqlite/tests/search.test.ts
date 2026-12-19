import { afterEach, describe, expect, it } from 'vitest';
import type { ChunkRecord } from '@agenticos/tessera-core';
import {
  PRINCIPAL,
  SESSION,
  StoreFixture,
  WORKSPACE,
} from './helpers.js';

const fixture = new StoreFixture();
afterEach(async () => {
  await fixture.cleanup();
});

function capture(handle: ReturnType<StoreFixture['open']>, text: string, extra: { sessionId?: string } = {}) {
  return handle.tessera.ingest({
    workspaceId: WORKSPACE,
    sessionId: extra.sessionId ?? SESSION,
    principalId: PRINCIPAL,
    source: { kind: 'tool', name: 'read' },
    content: [{ kind: 'text', text }],
  });
}

function chunk(id: string, text: string, extra: Partial<ChunkRecord> = {}): ChunkRecord {
  return {
    id,
    workspaceId: WORKSPACE,
    artifactId: id.split(':')[0]!,
    ordinal: 0,
    text,
    sourcePath: ['blocks', 0],
    start: 0,
    end: Array.from(text).length,
    source: { kind: 'tool', name: 'port' },
    createdAt: '2026-12-18T00:00:00.000Z',
    ...extra,
  };
}

describe('SQLite FTS5 search safety, ordering and bounds', () => {
  it('never throws for FTS operators, punctuation, structural syntax or injection-shaped queries', async () => {
    const handle = fixture.open();
    const one = await capture(handle, 'alpha and beta');
    const two = await capture(handle, 'gamma or delta');
    const three = await capture(handle, 'not near something');
    const four = await capture(handle, 'path: value* (group) -minus +plus ^caret "quote" foo_bar');
    const ids = [one.artifact.id, two.artifact.id, three.artifact.id, four.artifact.id];
    const query = async (text: string) =>
      (await handle.tessera.search({ workspaceId: WORKSPACE, query: text, limit: 50 })).hits.map((hit) => hit.artifactId).sort();

    // Literal word matches for operator names.
    expect(await query('AND')).toEqual([one.artifact.id]);
    expect(await query('OR')).toEqual([two.artifact.id]);
    expect(await query('NOT NEAR')).toEqual([three.artifact.id]);
    expect(await query('alpha AND beta')).toEqual([one.artifact.id]);
    // "NOT" is a literal term, not an exclusion operator: one matches alpha/beta, three matches "not".
    expect(await query('alpha NOT beta')).toEqual([one.artifact.id, three.artifact.id].sort());
    expect(await query('NEAR(alpha beta)')).toEqual([one.artifact.id, three.artifact.id].sort());
    // Column-filter, phrase and prefix syntax are tokenized and quoted, never interpreted.
    expect(await query('chunks_fts: alpha')).toEqual([one.artifact.id]);
    expect(await query('^alpha')).toEqual([one.artifact.id]);
    expect(await query('alpha*')).toEqual([one.artifact.id]);
    expect(await query('-alpha')).toEqual([one.artifact.id]);
    expect(await query('+alpha')).toEqual([one.artifact.id]);
    expect(await query('"alpha beta"')).toEqual([one.artifact.id]);
    expect(await query('(alpha OR gamma)')).toEqual([one.artifact.id, two.artifact.id].sort());
    expect(await query('path: value*')).toEqual([four.artifact.id]);
    expect(await query('foo_bar')).toEqual([four.artifact.id]);
    expect(await query('foo')).toEqual([four.artifact.id]);
    expect(await query('foo*')).toEqual([four.artifact.id]);

    // Syntactically hostile queries return a well-formed (usually empty) result rather than an FTS error.
    const hostile = [
      '*',
      '**',
      '()',
      '((',
      '""',
      '"',
      '""""',
      ':',
      ':', '&&', '||', '^', '-', '+', '~',
      'a OR',
      'OR OR OR',
      'NEAR/2',
      'NEAR(a b',
      'col:',
      'col: value',
      'foo:bar:baz',
      'alpha &&& beta',
      'alpha ||| beta',
      'alpha NOT',
      'NOT alpha',
      ';)',
      '; DROP TABLE chunks_fts; --',
      "'; DROP TABLE artifacts; --",
      '" OR 1=1 --',
      '\\',
      '\\"',
      '%',
      '_',
      '%_',
      '[]{}<>|`~',
      '\u0000',
      'alpha\u0000beta',
      'a:b:c',
    ];
    for (const text of hostile) {
      const found = await handle.tessera.search({ workspaceId: WORKSPACE, query: text, limit: 50 });
      expect(Array.isArray(found.hits), JSON.stringify(text)).toBe(true);
      expect(found.truncated).toBe(false);
      expect(found.estimatedTokens).toBe(found.hits.reduce((sum, hit) => sum + Math.ceil(Array.from(hit.snippet).length / 4), 0));
      for (const hit of found.hits) {
        expect(ids).toContain(hit.artifactId);
        expect(Number.isFinite(hit.score)).toBe(true);
      }
    }
    // NUL and punctuation are separators: the tokens still search normally.
    expect(await query('alpha\u0000beta')).toEqual([one.artifact.id]);
    expect(await query('foo:bar:baz')).toEqual([four.artifact.id]);
    // Injection strings that happen to contain real terms match only those literal terms.
    expect(await query('; DROP TABLE artifacts; --')).toEqual([]);

    // No table was dropped or damaged by any of the hostile queries.
    expect((await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: one.artifact.id })).blocks).toHaveLength(1);
    const late = await capture(handle, 'store still healthy after hostile queries');
    expect(late.created).toBe(true);
    expect(await query('healthy')).toEqual([late.artifact.id]);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'alpha' })).hits).toHaveLength(1);
    expect(await handle.diagnostics()).toMatchObject({ ok: true, artifacts: 5, chunks: 5 });
  });

  it('handles very long queries and dense repeated terms without error or blow-up', async () => {
    const handle = fixture.open();
    const target = await capture(handle, 'target token appears once here');
    const manyTerms = Array.from({ length: 400 }, (_, index) => `term${index}`).join(' ');
    const many = await handle.tessera.search({ workspaceId: WORKSPACE, query: manyTerms, limit: 8 });
    expect(many.hits).toEqual([]);
    expect(many.truncated).toBe(false);
    const mixed = await handle.tessera.search({ workspaceId: WORKSPACE, query: `${manyTerms} target`, limit: 8 });
    expect(mixed.hits.map((hit) => hit.artifactId)).toEqual([target.artifact.id]);
    const repeated = await handle.tessera.search({ workspaceId: WORKSPACE, query: 'target '.repeat(500), limit: 8 });
    expect(repeated.hits.map((hit) => hit.artifactId)).toEqual([target.artifact.id]);
    // Duplicate terms are deduplicated; a term that occurs inside a longer word is only matched by token prefix.
    const prefix = await handle.tessera.search({ workspaceId: WORKSPACE, query: 'targe', limit: 8 });
    expect(prefix.hits.map((hit) => hit.artifactId)).toEqual([target.artifact.id]);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'arget', limit: 8 })).hits).toEqual([]);
  });

  it('orders equal scores by chunk id and keeps ordering stable across repeated queries', async () => {
    const handle = fixture.open();
    const { ports } = handle;
    const identical = 'identical score text for tie breaking';
    await ports.search.indexChunks([
      chunk('art_tie_b:0', identical),
      chunk('art_tie_a:0', identical),
      chunk('art_tie_c:0', identical),
    ]);
    const first = await ports.search.search({ workspaceId: WORKSPACE, query: 'identical', limit: 10 });
    expect(first.truncated).toBe(false);
    expect(first.hits.map((hit) => hit.chunkId)).toEqual(['art_tie_a:0', 'art_tie_b:0', 'art_tie_c:0']);
    expect(first.hits[0]!.score).toBe(first.hits[1]!.score);
    expect(first.hits[1]!.score).toBe(first.hits[2]!.score);
    expect(first.hits[0]!.score).toBeGreaterThan(0);
    for (let index = 0; index < 5; index += 1) {
      expect(await ports.search.search({ workspaceId: WORKSPACE, query: 'identical', limit: 10 })).toEqual(first);
    }
    // Previewing with a smaller limit takes the deterministic prefix of that order.
    const limited = await ports.search.search({ workspaceId: WORKSPACE, query: 'identical', limit: 2 });
    expect(limited.hits.map((hit) => hit.chunkId)).toEqual(['art_tie_a:0', 'art_tie_b:0']);
    expect(limited.truncated).toBe(true);
  });

  it('matches tokens with Unicode, underscores and hyphens consistently and honours prefix matching', async () => {
    const handle = fixture.open();
    const { artifact } = await capture(handle, 'Northwind Invoice foo_bar structured-only-token café CAFÉ 数据');
    const q = async (text: string) =>
      (await handle.tessera.search({ workspaceId: WORKSPACE, query: text, limit: 10 })).hits.map((hit) => hit.artifactId);
    for (const text of [
      'northwind',
      'NORTHWIND',
      'North',
      'northw',
      'invoic',
      'invoice',
      'foo_bar',
      'foo',
      'foo_',
      'structured-only-token',
      'structured',
      'only',
      'token',
      'café',
      'CAFÉ',
      'caf',
      '数据',
      '数据',
      '数',
    ]) {
      expect(await q(text), text).toEqual([artifact.id]);
    }
    for (const text of ['northwindx', 'bar_foo', 'tructured', 'cafe', '据数']) {
      expect(await q(text), text).toEqual([]);
    }
  });

  it('caps snippets by Unicode code points and keeps locators exact for long Unicode text', async () => {
    const handle = fixture.open();
    const text = `${'😀 '.repeat(150)}needle-unicode-marker ${'数据 '.repeat(80)}`;
    const { artifact } = await capture(handle, text);
    const marker = 'needle-unicode-marker';
    const markerPoint = Array.from(text.slice(0, text.indexOf(marker))).length;
    for (const maxSnippetChars of [80, 120, 400, 4000]) {
      const found = await handle.tessera.search({ workspaceId: WORKSPACE, query: 'needle', maxSnippetChars });
      expect(found.hits, `cap ${maxSnippetChars}`).toHaveLength(1);
      const hit = found.hits[0]!;
      expect(hit.artifactId).toBe(artifact.id);
      expect(hit.sourcePath).toEqual(['blocks', 0]);
      expect(hit.start).toBeLessThanOrEqual(markerPoint);
      expect(hit.end).toBeGreaterThan(markerPoint);
      expect(hit.snippet).toContain('needle');
      expect(Array.from(hit.snippet).length).toBeLessThanOrEqual(maxSnippetChars + 2);
      expect(() => encodeURIComponent(hit.snippet)).not.toThrow();
      expect(found.estimatedTokens).toBe(Math.ceil(Array.from(hit.snippet).length / 4));
      if (maxSnippetChars < 4000) {
        expect(hit.snippet.startsWith('…')).toBe(true);
        const payload = hit.snippet.replace(/^…|…$/gu, '');
        expect(Array.from(payload).length).toBeLessThanOrEqual(maxSnippetChars);
        if (maxSnippetChars <= 120) expect(hit.snippet.endsWith('…')).toBe(true);
      }
    }
    const content = await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: artifact.id });
    expect(content.blocks).toEqual([{ kind: 'text', text }]);
  });

  it('validates direct SearchIndex requests and normalises harmful limits safely', async () => {
    const handle = fixture.open();
    const { ports } = handle;
    const { artifact } = await capture(handle, 'direct search request validation');

    await expect(ports.search.search({ workspaceId: '', query: 'x' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(ports.search.search({ workspaceId: WORKSPACE, query: 5 as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(ports.search.search({ workspaceId: WORKSPACE, query: 'x', sessionId: 5 as never })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(ports.search.search({ workspaceId: WORKSPACE, query: 'x', artifactIds: 'art' as never })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(ports.search.search({ workspaceId: WORKSPACE, query: 'x', artifactIds: [5] as never })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    // Empty / punctuation-only queries are valid direct port requests and return no hits.
    for (const text of ['', '   ', '***', '\u0000']) {
      expect(await ports.search.search({ workspaceId: WORKSPACE, query: text })).toEqual({ hits: [], truncated: false });
    }
    // A tiny snippet cap still yields a bounded, non-empty, well-formed snippet.
    const tiny = await ports.search.search({ workspaceId: WORKSPACE, query: 'direct', maxSnippetChars: 0 });
    expect(tiny.hits).toHaveLength(1);
    expect(Array.from(tiny.hits[0]!.snippet).length).toBeLessThanOrEqual(4);
    const hugeSnippet = await ports.search.search({ workspaceId: WORKSPACE, query: 'direct', maxSnippetChars: 1_000_000 });
    expect(hugeSnippet.hits[0]!.snippet).toContain('direct');
    expect(hugeSnippet.hits[0]!.artifactId).toBe(artifact.id);
    // Repeating direct requests is deterministic.
    expect(await ports.search.search({ workspaceId: WORKSPACE, query: 'direct', limit: 10 })).toEqual(
      await ports.search.search({ workspaceId: WORKSPACE, query: 'direct', limit: 10 }),
    );
  });

  it('enforces limit clamping and truncation with more than 50 matching chunks', async () => {
    const handle = fixture.open();
    const { ports } = handle;
    // 55 matching chunks, so default/clamped limits and the truncated flag are actually exercised.
    const chunks = Array.from({ length: 55 }, (_, index) =>
      chunk(`art_limit_${String(index).padStart(2, '0')}:0`, `commonlimit token ${index} filler`),
    );
    await ports.search.indexChunks(chunks);

    // Non-finite limit falls back to the default of 8.
    const defaulted = await ports.search.search({ workspaceId: WORKSPACE, query: 'commonlimit', limit: Number.NaN });
    expect(defaulted.hits).toHaveLength(8);
    expect(defaulted.truncated).toBe(true);

    // Negative/zero limits clamp to 1.
    for (const limit of [-5, 0]) {
      const clamped = await ports.search.search({ workspaceId: WORKSPACE, query: 'commonlimit', limit });
      expect(clamped.hits, `limit ${limit}`).toHaveLength(1);
      expect(clamped.truncated, `limit ${limit}`).toBe(true);
    }

    // Huge limits clamp to 50; 55 matches remain truncated.
    for (const limit of [50, 51, 55, 10_000]) {
      const clamped = await ports.search.search({ workspaceId: WORKSPACE, query: 'commonlimit', limit });
      expect(clamped.hits, `limit ${limit}`).toHaveLength(50);
      expect(clamped.truncated, `limit ${limit}`).toBe(true);
    }

    // With exactly 50 matches, limit 50 is complete (not truncated): the clamp boundary is observable.
    for (let index = 50; index < 55; index += 1) {
      expect(await ports.search.deleteByArtifact(WORKSPACE, `art_limit_${String(index).padStart(2, '0')}`)).toBe(1);
    }
    const exact = await ports.search.search({ workspaceId: WORKSPACE, query: 'commonlimit', limit: 50 });
    expect(exact.hits).toHaveLength(50);
    expect(exact.truncated).toBe(false);
    const exactDefault = await ports.search.search({ workspaceId: WORKSPACE, query: 'commonlimit' });
    expect(exactDefault.hits).toHaveLength(8);
    expect(exactDefault.truncated).toBe(true);
  });
});
