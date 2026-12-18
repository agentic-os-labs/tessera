import { afterEach, describe, expect, it } from 'vitest';
import {
  TESSERA_API_VERSION,
  TesseraError,
  isTesseraError,
  type IngestInput,
} from '@agenticos/tessera-core';
import {
  startService,
  type RunningService,
  type StartServiceOptions,
} from '@agenticos/tessera-service';
import { createRemoteTessera, type FetchLike } from '../src/index.js';
import {
  TEST_PRINCIPAL,
  TEST_SESSION,
  TEST_TOKEN,
  TEST_WORKSPACE,
  createFakeRunner,
} from './helpers.js';

const services: RunningService[] = [];

async function launch(overrides: Partial<StartServiceOptions> = {}): Promise<RunningService> {
  const service = await startService({ port: 0, token: TEST_TOKEN, ...overrides });
  services.push(service);
  return service;
}

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
});

async function expectTesseraError(run: () => Promise<unknown>): Promise<TesseraError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(TesseraError);
    expect(isTesseraError(error)).toBe(true);
    return error as TesseraError;
  }
  throw new Error('expected the operation to reject with a TesseraError');
}

function throwingFetch(error: unknown): FetchLike {
  return async () => {
    throw error;
  };
}

function staticFetch(status: number, body: string, contentType = 'application/json'): FetchLike {
  return async () =>
    new Response(body, {
      status,
      headers: contentType.length > 0 ? { 'Content-Type': contentType } : {},
    });
}

function hangingFetch(): FetchLike {
  return (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = (): void => reject(new DOMException('The operation was aborted.', 'AbortError'));
      if (signal?.aborted === true) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
    });
}

function alphaIngest(overrides: Partial<IngestInput> = {}): IngestInput {
  return {
    workspaceId: TEST_WORKSPACE,
    sessionId: TEST_SESSION,
    principalId: TEST_PRINCIPAL,
    source: { kind: 'tool', name: 'read', callId: 'call_alpha' },
    content: [{ kind: 'text', text: 'The northwind invoice total is 420 CAD for account 42.' }],
    ...overrides,
  };
}

describe('createRemoteTessera', () => {
  it('POSTs to /v1/ops/{operation} with the configured fetch, base URL and bearer token', async () => {
    const service = await launch();
    const seen: Array<Record<string, unknown>> = [];
    const wrapped: FetchLike = async (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(input),
        method: init?.method,
        authorization: headers.get('authorization'),
        contentType: headers.get('content-type'),
      });
      return globalThis.fetch(input, init);
    };

    // Trailing slash and path prefix are normalised.
    const remote = createRemoteTessera({ baseUrl: `${service.url}/`, token: TEST_TOKEN, fetch: wrapped });
    const report = await remote.doctor();
    expect(report).toMatchObject({ ok: true, service: 'tessera', apiVersion: TESSERA_API_VERSION });
    expect(seen).toEqual([
      {
        url: `${service.url}/v1/ops/doctor`,
        method: 'POST',
        authorization: `Bearer ${TEST_TOKEN}`,
        contentType: 'application/json',
      },
    ]);

    // Path-prefixed base URLs are supported (verified without touching the network).
    const prefixedSeen: string[] = [];
    const prefixed = createRemoteTessera({
      baseUrl: 'https://tessera.example.test/api/',
      token: TEST_TOKEN,
      fetch: async (input) => {
        prefixedSeen.push(String(input));
        return new Response(JSON.stringify({ ok: true, result: { ok: true, service: 'tessera', apiVersion: 1 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    await prefixed.doctor();
    expect(prefixedSeen).toEqual(['https://tessera.example.test/api/v1/ops/doctor']);

    // Defaults to globalThis.fetch when no fetch implementation is supplied.
    const defaultFetchRemote = createRemoteTessera({ baseUrl: service.url, token: TEST_TOKEN });
    await expect(defaultFetchRemote.doctor()).resolves.toMatchObject({ ok: true, service: 'tessera' });
  });

  it('implements the full Tessera contract against a real ephemeral HTTP service', async () => {
    const service = await launch({ runner: createFakeRunner() });
    const remote = createRemoteTessera({ baseUrl: service.url, token: TEST_TOKEN });

    // doctor
    await expect(remote.doctor()).resolves.toMatchObject({ ok: true, service: 'tessera', apiVersion: TESSERA_API_VERSION });

    // ingest + dedupe
    const first = await remote.ingest(alphaIngest());
    expect(first).toMatchObject({ created: true, deduplicated: false, searchable: true });
    const artifactId = first.artifact.id;
    expect(artifactId).toMatch(/^art_/);
    expect(first.artifact.origin).toMatchObject({
      workspaceId: TEST_WORKSPACE,
      sessionId: TEST_SESSION,
      principalId: TEST_PRINCIPAL,
      source: { kind: 'tool', name: 'read', callId: 'call_alpha' },
    });
    const duplicate = await remote.ingest(alphaIngest());
    expect(duplicate).toMatchObject({ created: false, deduplicated: true });
    expect(duplicate.artifact.id).toBe(artifactId);

    // search
    const found = await remote.search({ workspaceId: TEST_WORKSPACE, query: 'northwind invoice' });
    expect(found.hits).toHaveLength(1);
    expect(found.hits[0]).toMatchObject({
      artifactId,
      ordinal: 0,
      sourcePath: ['blocks', 0],
      source: { kind: 'tool', name: 'read', callId: 'call_alpha' },
    });
    expect(found.estimatedTokens).toBeGreaterThan(0);

    // get (full and ranged)
    const content = await remote.get({ workspaceId: TEST_WORKSPACE, artifactId });
    expect(content.blocks).toEqual([{ kind: 'text', text: 'The northwind invoice total is 420 CAD for account 42.' }]);
    expect(content).toMatchObject({ totalBlocks: 1, truncated: false });
    const ranged = await remote.get({ workspaceId: TEST_WORKSPACE, artifactId }, { fromBlock: 0, toBlockExclusive: 1 });
    expect(ranged).toMatchObject({ totalBlocks: 1, truncated: false });

    // checkpoints
    const items = [{ id: 'i1', kind: 'goal', text: 'Ship Phase 0', evidence: [{ artifactId, blockIndex: 0, start: 0, end: 7 }] }];
    const rev1 = await remote.saveCheckpoint({
      workspaceId: TEST_WORKSPACE,
      sessionId: TEST_SESSION,
      principalId: TEST_PRINCIPAL,
      title: 'Goal',
      items,
    });
    expect(rev1).toMatchObject({
      workspaceId: TEST_WORKSPACE,
      sessionId: TEST_SESSION,
      revision: 1,
      createdBy: TEST_PRINCIPAL,
    });
    const rev2 = await remote.saveCheckpoint({
      workspaceId: TEST_WORKSPACE,
      sessionId: TEST_SESSION,
      principalId: TEST_PRINCIPAL,
      expectedRevision: 1,
      items,
    });
    expect(rev2).toMatchObject({ revision: 2, previousCheckpointId: rev1.id });
    await expect(remote.loadCheckpoint({ workspaceId: TEST_WORKSPACE, sessionId: TEST_SESSION })).resolves.toMatchObject({
      id: rev2.id,
      revision: 2,
      items,
    });
    await expect(remote.loadCheckpoint({ workspaceId: TEST_WORKSPACE, sessionId: 'session_other' })).resolves.toBeNull();

    // record + stats
    const ledgerEntry = await remote.record({
      workspaceId: TEST_WORKSPACE,
      sessionId: TEST_SESSION,
      principalId: TEST_PRINCIPAL,
      action: 'retrieved',
      outcome: 'ok',
      tool: 'ctx_search',
      artifactId,
      originalBytes: 1000,
      displayedBytes: 200,
      avoidedTokensEstimate: 150,
      retrievalTokensEstimate: 20,
      occurredAt: '2026-01-01T00:00:00.000Z',
    });
    expect(ledgerEntry).toMatchObject({
      workspaceId: TEST_WORKSPACE,
      sessionId: TEST_SESSION,
      action: 'retrieved',
      outcome: 'ok',
      artifactId,
      at: '2026-01-01T00:00:00.000Z',
    });
    expect(ledgerEntry.id).toMatch(/^ledger_/);

    const stats = await remote.stats({ workspaceId: TEST_WORKSPACE });
    expect(stats.counts).toMatchObject({ artifacts: 1, captures: 1, deduplicated: 1, retrievals: 1, checkpoints: 2 });
    expect(stats.tokens).toEqual({ avoidedGrossEstimate: 150, retrievalCostEstimate: 20, netAvoidedEstimate: 130 });

    // analyze through the service backend's fake runner
    const analysis = await remote.analyze({
      workspaceId: TEST_WORKSPACE,
      sessionId: TEST_SESSION,
      principalId: TEST_PRINCIPAL,
      artifactRefs: [{ workspaceId: TEST_WORKSPACE, artifactId }],
      language: 'javascript',
      code: 'return 42',
      input: { question: 'answer' },
    });
    expect(analysis.value).toEqual({ answer: 42, artifacts: 1 });
    expect(analysis.artifactId).toMatch(/^art_/);
    expect(analysis.output[0]).toEqual({ kind: 'text', text: 'analysis result: answer is 42 for 1 artifact(s)' });
    const analysisHits = await remote.search({ workspaceId: TEST_WORKSPACE, query: 'answer 42' });
    expect(analysisHits.hits.length).toBeGreaterThanOrEqual(1);
    expect(analysisHits.hits.some((hit) => hit.artifactId === analysis.artifactId)).toBe(true);

    // purge
    const dryRun = await remote.purge({ workspaceId: TEST_WORKSPACE, principalId: TEST_PRINCIPAL, artifactIds: [artifactId], dryRun: true });
    expect(dryRun).toMatchObject({ workspaceId: TEST_WORKSPACE, dryRun: true, artifactsRemoved: 1, chunksRemoved: 0 });
    expect((await remote.get({ workspaceId: TEST_WORKSPACE, artifactId })).artifact.id).toBe(artifactId);
    const purged = await remote.purge({ workspaceId: TEST_WORKSPACE, principalId: TEST_PRINCIPAL, artifactIds: [artifactId] });
    expect(purged).toMatchObject({ dryRun: false, artifactsRemoved: 1, chunksRemoved: 1 });
    expect(purged.bytesReleased).toBe(first.artifact.byteSize);
    await expect(remote.get({ workspaceId: TEST_WORKSPACE, artifactId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await remote.search({ workspaceId: TEST_WORKSPACE, query: 'northwind' })).hits).toHaveLength(0);
  });

  it('reconstructs TesseraError from service error envelopes', async () => {
    const service = await launch();
    const remote = createRemoteTessera({ baseUrl: service.url, token: TEST_TOKEN });

    // INVALID_ARGUMENT -> 400
    const invalid = await expectTesseraError(() => remote.ingest(alphaIngest({ content: [] })));
    expect(invalid.code).toBe('INVALID_ARGUMENT');
    expect(invalid.retryable).toBe(false);
    expect(invalid.name).toBe('TesseraError');
    expect(invalid.message).toMatch(/content/i);

    // NOT_FOUND -> 404
    const notFound = await expectTesseraError(() => remote.get({ workspaceId: TEST_WORKSPACE, artifactId: 'art_missing' }));
    expect(notFound.code).toBe('NOT_FOUND');
    expect(notFound.retryable).toBe(false);
    expect(notFound.message).toContain('art_missing');

    // CONFLICT -> 409
    const ingested = await remote.ingest(alphaIngest());
    await remote.saveCheckpoint({
      workspaceId: TEST_WORKSPACE,
      sessionId: TEST_SESSION,
      principalId: TEST_PRINCIPAL,
      items: [{ id: 'i1', kind: 'goal', text: 'First', evidence: [{ artifactId: ingested.artifact.id, blockIndex: 0 }] }],
    });
    await remote.saveCheckpoint({
      workspaceId: TEST_WORKSPACE,
      sessionId: TEST_SESSION,
      principalId: TEST_PRINCIPAL,
      expectedRevision: 1,
      items: [],
    });
    const conflict = await expectTesseraError(() =>
      remote.saveCheckpoint({
        workspaceId: TEST_WORKSPACE,
        sessionId: TEST_SESSION,
        principalId: TEST_PRINCIPAL,
        expectedRevision: 1,
        items: [],
      }),
    );
    expect(conflict.code).toBe('CONFLICT');
    expect(conflict.retryable).toBe(false);
    expect(conflict.message).toContain('revision');
    const missingRevision = await expectTesseraError(() =>
      remote.saveCheckpoint({ workspaceId: TEST_WORKSPACE, sessionId: TEST_SESSION, principalId: TEST_PRINCIPAL, items: [] }),
    );
    expect(missingRevision.code).toBe('CONFLICT');

    // RUNNER_UNAVAILABLE -> 503
    const noRunnerService = await launch();
    const noRunner = createRemoteTessera({ baseUrl: noRunnerService.url, token: TEST_TOKEN });
    const captured = await noRunner.ingest(alphaIngest({ workspaceId: 'ws_no_runner' }));
    const runnerUnavailable = await expectTesseraError(() =>
      noRunner.analyze({
        workspaceId: 'ws_no_runner',
        sessionId: TEST_SESSION,
        principalId: TEST_PRINCIPAL,
        artifactRefs: [{ workspaceId: 'ws_no_runner', artifactId: captured.artifact.id }],
        language: 'javascript',
        code: 'return 1',
      }),
    );
    expect(runnerUnavailable.code).toBe('RUNNER_UNAVAILABLE');
    expect(runnerUnavailable.retryable).toBe(false);
    expect(runnerUnavailable.message).toMatch(/runner/i);

    // FORBIDDEN -> 403 (wrong token)
    const wrongToken = createRemoteTessera({ baseUrl: service.url, token: 'not-the-token' });
    const forbidden = await expectTesseraError(() => wrongToken.doctor());
    expect(forbidden.code).toBe('FORBIDDEN');
    expect(forbidden.retryable).toBe(false);
    expect(forbidden.details).toEqual({ reason: 'invalid_token' });
  });

  it('maps transport failures, timeouts, aborts and non-conforming responses', async () => {
    // Network failure (custom fetch throws) -> UNAVAILABLE, retryable.
    const network = createRemoteTessera({
      baseUrl: 'http://127.0.0.1:1',
      token: TEST_TOKEN,
      fetch: throwingFetch(new TypeError('fetch failed')),
    });
    const networkError = await expectTesseraError(() => network.doctor());
    expect(networkError.code).toBe('UNAVAILABLE');
    expect(networkError.retryable).toBe(true);
    expect(networkError.details).toEqual({ reason: 'network', operation: 'doctor' });

    // Real loopback connection refused after the service closes -> UNAVAILABLE.
    const closedService = await launch();
    const closedRemote = createRemoteTessera({ baseUrl: closedService.url, token: TEST_TOKEN });
    await closedService.close();
    const closedError = await expectTesseraError(() => closedRemote.doctor());
    expect(closedError.code).toBe('UNAVAILABLE');
    expect(closedError.retryable).toBe(true);
    expect(closedError.details).toEqual({ reason: 'network', operation: 'doctor' });

    // Timeout -> UNAVAILABLE, retryable, reason "timeout".
    const timedOut = createRemoteTessera({
      baseUrl: 'http://127.0.0.1:1',
      token: TEST_TOKEN,
      fetch: hangingFetch(),
      timeoutMs: 25,
    });
    const timeoutError = await expectTesseraError(() => timedOut.doctor());
    expect(timeoutError.code).toBe('UNAVAILABLE');
    expect(timeoutError.retryable).toBe(true);
    expect(timeoutError.details).toEqual({ reason: 'timeout', operation: 'doctor', timeoutMs: 25 });

    // Caller AbortSignal -> UNAVAILABLE, retryable, reason "aborted".
    const controller = new AbortController();
    const abortable = createRemoteTessera({
      baseUrl: 'http://127.0.0.1:1',
      token: TEST_TOKEN,
      fetch: hangingFetch(),
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    const pending = abortable.doctor();
    controller.abort();
    const abortError = await expectTesseraError(() => pending);
    expect(abortError.code).toBe('UNAVAILABLE');
    expect(abortError.retryable).toBe(true);
    expect(abortError.details).toEqual({ reason: 'aborted', operation: 'doctor' });

    // Non-conforming error responses fall back to status-based mapping.
    const unavailable503 = createRemoteTessera({
      baseUrl: 'http://127.0.0.1:1',
      token: TEST_TOKEN,
      fetch: staticFetch(503, 'upstream unavailable', 'text/plain'),
    });
    const err503 = await expectTesseraError(() => unavailable503.doctor());
    expect(err503.code).toBe('UNAVAILABLE');
    expect(err503.retryable).toBe(true);
    expect(err503.details).toEqual({ reason: 'invalid_error_response', status: 503, operation: 'doctor' });

    const notFound404 = createRemoteTessera({
      baseUrl: 'http://127.0.0.1:1',
      token: TEST_TOKEN,
      fetch: staticFetch(404, '<html>not found</html>', 'text/html'),
    });
    const err404 = await expectTesseraError(() => notFound404.doctor());
    expect(err404.code).toBe('NOT_FOUND');
    expect(err404.retryable).toBe(false);

    // A valid error envelope is authoritative even for an unexpected status.
    const envelopeAuthoritative = createRemoteTessera({
      baseUrl: 'http://127.0.0.1:1',
      token: TEST_TOKEN,
      fetch: staticFetch(
        400,
        JSON.stringify({
          ok: false,
          error: { code: 'CONFLICT', message: 'envelope wins', retryable: true, details: { expected: 2 } },
        }),
      ),
    });
    const errEnvelope = await expectTesseraError(() => envelopeAuthoritative.doctor());
    expect(errEnvelope.code).toBe('CONFLICT');
    expect(errEnvelope.retryable).toBe(true);
    expect(errEnvelope.details).toEqual({ expected: 2 });
    expect(errEnvelope.message).toBe('envelope wins');

    // 2xx with an invalid/missing success envelope -> INTERNAL protocol error.
    const malformedSuccess = createRemoteTessera({
      baseUrl: 'http://127.0.0.1:1',
      token: TEST_TOKEN,
      fetch: staticFetch(200, JSON.stringify({ ok: true })),
    });
    const errMalformed = await expectTesseraError(() => malformedSuccess.doctor());
    expect(errMalformed.code).toBe('INTERNAL');
    expect(errMalformed.retryable).toBe(false);
    expect(errMalformed.details).toEqual({ reason: 'invalid_response', operation: 'doctor', status: 200 });

    const notJsonSuccess = createRemoteTessera({
      baseUrl: 'http://127.0.0.1:1',
      token: TEST_TOKEN,
      fetch: staticFetch(200, '<html>oops</html>', 'text/html'),
    });
    const errNotJson = await expectTesseraError(() => notJsonSuccess.doctor());
    expect(errNotJson.code).toBe('INTERNAL');
    expect(errNotJson.details).toEqual({ reason: 'invalid_response', operation: 'doctor', status: 200 });
  });

  it('validates options and rejects non-JSON-serialisable input', async () => {
    const syncError = (run: () => unknown): unknown => {
      try {
        run();
      } catch (error) {
        return error;
      }
      throw new Error('expected creation to throw');
    };

    expect(syncError(() => createRemoteTessera({ baseUrl: '', token: TEST_TOKEN }))).toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(syncError(() => createRemoteTessera({ baseUrl: 'not a url', token: TEST_TOKEN }))).toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(syncError(() => createRemoteTessera({ baseUrl: 'ftp://example.test', token: TEST_TOKEN }))).toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(syncError(() => createRemoteTessera({ baseUrl: 'http://127.0.0.1:1', token: '   ' }))).toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(
      syncError(() => createRemoteTessera({ baseUrl: 'http://127.0.0.1:1', token: TEST_TOKEN, timeoutMs: 0 })),
    ).toMatchObject({ code: 'INVALID_ARGUMENT' });

    const remote = createRemoteTessera({
      baseUrl: 'http://127.0.0.1:1',
      token: TEST_TOKEN,
      fetch: throwingFetch(new Error('should not be called')),
    });
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const serialisationError = await expectTesseraError(() => remote.record(circular as never));
    expect(serialisationError.code).toBe('INVALID_ARGUMENT');
    expect(serialisationError.details).toEqual({ operation: 'record' });
  });
});
