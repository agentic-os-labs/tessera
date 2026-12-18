import { afterEach, describe, expect, it } from 'vitest';
import {
  TESSERA_API_VERSION,
  TesseraError,
  createInMemoryTessera,
  type Runner,
  type Tessera,
} from '@agenticos/tessera-core';
import {
  DEFAULT_MAX_REQUEST_BYTES,
  startService,
  type RunningService,
  type StartServiceOptions,
} from '../src/index.js';

const TOKEN = 'service-test-token';
const WORKSPACE = 'ws_service';
const PRINCIPAL = 'user_service';
const SESSION = 'session_service';

const services: RunningService[] = [];

async function launch(overrides: Partial<StartServiceOptions> = {}): Promise<RunningService> {
  const service = await startService({ port: 0, token: TOKEN, ...overrides });
  services.push(service);
  return service;
}

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
});

interface RequestOptions {
  method?: string;
  /** `null` omits the Authorization header; defaults to the shared test token. */
  token?: string | null;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

interface RawResponse {
  status: number;
  // Tests intentionally assert against arbitrary JSON envelopes.
  body: any;
  headers: Headers;
}

async function request(service: RunningService, path: string, options: RequestOptions = {}): Promise<RawResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token !== null) headers['Authorization'] = `Bearer ${options.token ?? TOKEN}`;
  const body = options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  if (body !== undefined) headers['Content-Type'] ??= 'application/json';
  const method = options.method ?? (body === undefined ? 'GET' : 'POST');
  const response = await fetch(`${service.url}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  let parsed: unknown = text;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      // Non-JSON bodies stay as text so the test can assert on them.
    }
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

const fakeRunner: Runner = {
  async run(runnerRequest) {
    return {
      output: [
        { kind: 'text', text: `analysis result: answer is 42 for ${runnerRequest.artifacts.length} artifact(s)` },
        {
          kind: 'data',
          value: { answer: 42, artifacts: runnerRequest.artifacts.length, code: runnerRequest.code },
        },
      ],
      value: { answer: 42, artifacts: runnerRequest.artifacts.length },
    };
  },
};

function ingestPayload(text: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspaceId: WORKSPACE,
    sessionId: SESSION,
    principalId: PRINCIPAL,
    source: { kind: 'tool', name: 'read', callId: 'call_1' },
    content: [{ kind: 'text', text }],
    ...overrides,
  };
}

describe('Tessera HTTP service', () => {
  it('binds an ephemeral loopback port and serves unauthenticated health', async () => {
    const service = await launch();
    expect(service.port).toBeGreaterThan(0);
    expect(service.url).toBe(`http://127.0.0.1:${service.port}`);

    const health = await request(service, '/health', { token: null });
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true, service: 'tessera', apiVersion: TESSERA_API_VERSION });

    // Health is open even with a wrong token.
    const healthWithBadToken = await request(service, '/health', { token: 'not-the-token' });
    expect(healthWithBadToken.status).toBe(200);

    // close() is idempotent and stops the listener.
    await service.close();
    await expect(fetch(`${service.url}/health`)).rejects.toThrow();
    await service.close();
  });

  it('requires a matching bearer token on versioned operations', async () => {
    const service = await launch();

    const missing = await request(service, '/v1/ops/doctor', { token: null, body: {} });
    expect(missing.status).toBe(401);
    expect(missing.body).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN', retryable: false, details: { reason: 'missing_token' } },
    });
    expect(missing.headers.get('www-authenticate')).toBe('Bearer');

    const malformed = await request(service, '/v1/ops/doctor', {
      token: null,
      body: {},
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(malformed.status).toBe(401);
    expect(malformed.body).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN', details: { reason: 'malformed_authorization' } },
    });

    const wrong = await request(service, '/v1/ops/doctor', { token: 'wrong-token', body: {} });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN', retryable: false, details: { reason: 'invalid_token' } },
    });

    // Auth applies to both operation forms and before method/op validation.
    const missingEnvelope = await request(service, '/v1/ops', { token: null, body: { op: 'doctor' } });
    expect(missingEnvelope.status).toBe(401);
    const missingUnknownOp = await request(service, '/v1/ops/nope', { token: null, body: {} });
    expect(missingUnknownOp.status).toBe(401);

    const authorized = await request(service, '/v1/ops/doctor', { body: {} });
    expect(authorized.status).toBe(200);
    expect(authorized.body.ok).toBe(true);
    expect(authorized.body.result).toMatchObject({ ok: true, service: 'tessera', apiVersion: TESSERA_API_VERSION });
  });

  it('exposes ingest, search, get, checkpoint, record, stats, purge, analyze and doctor over POST /v1/ops/{operation}', async () => {
    const service = await launch({ runner: fakeRunner });

    // ingest
    const ingest = await request(service, '/v1/ops/ingest', {
      body: ingestPayload('The northwind invoice total is 420 CAD for account 42.'),
    });
    expect(ingest.status).toBe(200);
    expect(ingest.body.result).toMatchObject({ created: true, deduplicated: false, searchable: true });
    const artifactId = ingest.body.result.artifact.id as string;
    expect(artifactId).toMatch(/^art_/);

    // dedupe in the same workspace
    const duplicate = await request(service, '/v1/ops/ingest', {
      body: ingestPayload('The northwind invoice total is 420 CAD for account 42.'),
    });
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.result).toMatchObject({ created: false, deduplicated: true });
    expect(duplicate.body.result.artifact.id).toBe(artifactId);

    // search
    const search = await request(service, '/v1/ops/search', {
      body: { workspaceId: WORKSPACE, query: 'northwind invoice' },
    });
    expect(search.status).toBe(200);
    expect(search.body.result.hits).toHaveLength(1);
    expect(search.body.result.hits[0].artifactId).toBe(artifactId);
    expect(search.body.result.estimatedTokens).toBeGreaterThan(0);

    // get (full and ranged)
    const content = await request(service, '/v1/ops/get', {
      body: { ref: { workspaceId: WORKSPACE, artifactId } },
    });
    expect(content.status).toBe(200);
    expect(content.body.result.blocks).toEqual([{ kind: 'text', text: 'The northwind invoice total is 420 CAD for account 42.' }]);

    const ranged = await request(service, '/v1/ops/get', {
      body: { ref: { workspaceId: WORKSPACE, artifactId }, range: { fromBlock: 0, toBlockExclusive: 1 } },
    });
    expect(ranged.status).toBe(200);
    expect(ranged.body.result).toMatchObject({ totalBlocks: 1, truncated: false });

    // explicit workspace scope: another workspace cannot read the artifact
    const crossWorkspace = await request(service, '/v1/ops/get', {
      body: { ref: { workspaceId: 'ws_other', artifactId } },
    });
    expect(crossWorkspace.status).toBe(404);
    expect(crossWorkspace.body).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', retryable: false } });

    // checkpoints: revisioned, session-private, conflict -> 409
    const checkpointItems = [
      { id: 'i1', kind: 'goal', text: 'Ship Phase 0', evidence: [{ artifactId, blockIndex: 0, start: 0, end: 7 }] },
    ];
    const first = await request(service, '/v1/ops/saveCheckpoint', {
      body: { workspaceId: WORKSPACE, sessionId: SESSION, principalId: PRINCIPAL, title: 'Goal', items: checkpointItems },
    });
    expect(first.status).toBe(200);
    expect(first.body.result).toMatchObject({ revision: 1, workspaceId: WORKSPACE, sessionId: SESSION, createdBy: PRINCIPAL });
    const firstCheckpointId = first.body.result.id as string;

    const second = await request(service, '/v1/ops/saveCheckpoint', {
      body: {
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        expectedRevision: 1,
        items: checkpointItems,
      },
    });
    expect(second.status).toBe(200);
    expect(second.body.result).toMatchObject({ revision: 2, previousCheckpointId: firstCheckpointId });

    const staleRevision = await request(service, '/v1/ops/saveCheckpoint', {
      body: { workspaceId: WORKSPACE, sessionId: SESSION, principalId: PRINCIPAL, expectedRevision: 1, items: [] },
    });
    expect(staleRevision.status).toBe(409);
    expect(staleRevision.body).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', retryable: false },
    });

    const missingRevision = await request(service, '/v1/ops/saveCheckpoint', {
      body: { workspaceId: WORKSPACE, sessionId: SESSION, principalId: PRINCIPAL, items: [] },
    });
    expect(missingRevision.status).toBe(409);
    expect(missingRevision.body.error.code).toBe('CONFLICT');

    const loaded = await request(service, '/v1/ops/loadCheckpoint', {
      body: { workspaceId: WORKSPACE, sessionId: SESSION },
    });
    expect(loaded.status).toBe(200);
    expect(loaded.body.result.revision).toBe(2);

    // session-private: another session sees null
    const otherSession = await request(service, '/v1/ops/loadCheckpoint', {
      body: { workspaceId: WORKSPACE, sessionId: 'session_other' },
    });
    expect(otherSession.status).toBe(200);
    expect(otherSession.body.result).toBeNull();

    // record
    const recorded = await request(service, '/v1/ops/record', {
      body: {
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        action: 'retrieved',
        outcome: 'ok',
        tool: 'ctx_search',
        artifactId,
        originalBytes: 1000,
        displayedBytes: 200,
        avoidedTokensEstimate: 150,
        retrievalTokensEstimate: 20,
        occurredAt: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(recorded.status).toBe(200);
    expect(recorded.body.result).toMatchObject({
      workspaceId: WORKSPACE,
      action: 'retrieved',
      outcome: 'ok',
      artifactId,
      at: '2026-01-01T00:00:00.000Z',
    });
    expect(recorded.body.result.id).toMatch(/^ledger_/);

    // stats
    const stats = await request(service, '/v1/ops/stats', { body: { workspaceId: WORKSPACE } });
    expect(stats.status).toBe(200);
    expect(stats.body.result.counts).toMatchObject({
      artifacts: 1,
      captures: 1,
      deduplicated: 1,
      retrievals: 1,
      checkpoints: 2,
    });
    expect(stats.body.result.tokens).toEqual({
      avoidedGrossEstimate: 150,
      retrievalCostEstimate: 20,
      netAvoidedEstimate: 130,
    });

    // analyze with a service-configured fake runner
    const analysis = await request(service, '/v1/ops/analyze', {
      body: {
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        artifactRefs: [{ workspaceId: WORKSPACE, artifactId }],
        language: 'javascript',
        code: 'return 42',
        input: { foo: 'bar' },
      },
    });
    expect(analysis.status).toBe(200);
    expect(analysis.body.result.value).toEqual({ answer: 42, artifacts: 1 });
    expect(analysis.body.result.artifactId).toMatch(/^art_/);
    expect(analysis.body.result.output[0]).toEqual({ kind: 'text', text: 'analysis result: answer is 42 for 1 artifact(s)' });

    const analysisSearch = await request(service, '/v1/ops/search', {
      body: { workspaceId: WORKSPACE, query: 'answer 42' },
    });
    expect(analysisSearch.status).toBe(200);
    expect(analysisSearch.body.result.hits.length).toBeGreaterThanOrEqual(1);

    // purge honors dryRun and removes searchable content
    const dryRun = await request(service, '/v1/ops/purge', {
      body: { workspaceId: WORKSPACE, principalId: PRINCIPAL, artifactIds: [artifactId], dryRun: true },
    });
    expect(dryRun.status).toBe(200);
    expect(dryRun.body.result).toMatchObject({ dryRun: true, artifactsRemoved: 1, chunksRemoved: 0 });

    const purge = await request(service, '/v1/ops/purge', {
      body: { workspaceId: WORKSPACE, principalId: PRINCIPAL, artifactIds: [artifactId] },
    });
    expect(purge.status).toBe(200);
    expect(purge.body.result).toMatchObject({ dryRun: false, artifactsRemoved: 1, chunksRemoved: 1 });
    expect(purge.body.result.bytesReleased).toBe(ingest.body.result.artifact.byteSize);

    const afterPurge = await request(service, '/v1/ops/get', {
      body: { ref: { workspaceId: WORKSPACE, artifactId } },
    });
    expect(afterPurge.status).toBe(404);
    expect(afterPurge.body.error.code).toBe('NOT_FOUND');
    const searchAfterPurge = await request(service, '/v1/ops/search', {
      body: { workspaceId: WORKSPACE, query: 'northwind' },
    });
    expect(searchAfterPurge.body.result.hits).toHaveLength(0);

    // doctor
    const doctor = await request(service, '/v1/ops/doctor', { body: {} });
    expect(doctor.status).toBe(200);
    expect(doctor.body.result).toMatchObject({ ok: true, service: 'tessera', apiVersion: TESSERA_API_VERSION });
  });

  it('also accepts POST /v1/ops with {op, input}', async () => {
    const service = await launch();

    const ingest = await request(service, '/v1/ops', {
      body: { op: 'ingest', input: ingestPayload('envelope-style body works') },
    });
    expect(ingest.status).toBe(200);
    expect(ingest.body.result.created).toBe(true);
    const artifactId = ingest.body.result.artifact.id as string;

    const get = await request(service, '/v1/ops', {
      body: {
        op: 'get',
        input: { ref: { workspaceId: WORKSPACE, artifactId }, range: { fromBlock: 0, toBlockExclusive: 1 } },
      },
    });
    expect(get.status).toBe(200);
    expect(get.body.result.artifact.id).toBe(artifactId);
    expect(get.body.result.totalBlocks).toBe(1);

    const doctor = await request(service, '/v1/ops', { body: { op: 'doctor', input: {} } });
    expect(doctor.status).toBe(200);
    expect(doctor.body.result.ok).toBe(true);

    const unknownOp = await request(service, '/v1/ops', { body: { op: 'frobnicate', input: {} } });
    expect(unknownOp.status).toBe(404);
    expect(unknownOp.body).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND', details: { operation: 'frobnicate' } },
    });

    const missingOp = await request(service, '/v1/ops', { body: { input: {} } });
    expect(missingOp.status).toBe(400);
    expect(missingOp.body.error.code).toBe('INVALID_ARGUMENT');

    const notAnObject = await request(service, '/v1/ops', { rawBody: '[]' });
    expect(notAnObject.status).toBe(400);
    expect(notAnObject.body.error.code).toBe('INVALID_ARGUMENT');

    const malformedJson = await request(service, '/v1/ops', { rawBody: '{"op":' });
    expect(malformedJson.status).toBe(400);
    expect(malformedJson.body).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'malformed_json' } },
    });
  });

  it('maps validation, routing and method errors to JSON error envelopes', async () => {
    const service = await launch();

    const invalidIngest = await request(service, '/v1/ops/ingest', {
      body: { workspaceId: WORKSPACE, principalId: PRINCIPAL, source: { kind: 'tool', name: 'read' }, content: [] },
    });
    expect(invalidIngest.status).toBe(400);
    expect(invalidIngest.body).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', retryable: false },
    });

    const invalidSearch = await request(service, '/v1/ops/search', {
      body: { workspaceId: WORKSPACE, query: '   ' },
    });
    expect(invalidSearch.status).toBe(400);
    expect(invalidSearch.body.error.code).toBe('INVALID_ARGUMENT');

    const notFound = await request(service, '/v1/ops/get', {
      body: { ref: { workspaceId: WORKSPACE, artifactId: 'art_missing' } },
    });
    expect(notFound.status).toBe(404);
    expect(notFound.body.error.code).toBe('NOT_FOUND');

    const unknownOperation = await request(service, '/v1/ops/frobnicate', { body: {} });
    expect(unknownOperation.status).toBe(404);
    expect(unknownOperation.body).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND', details: { operation: 'frobnicate' } },
    });

    const unknownRoute = await request(service, '/v1/nope', { body: {} });
    expect(unknownRoute.status).toBe(404);
    expect(unknownRoute.body.error.code).toBe('NOT_FOUND');

    const unknownRootRoute = await request(service, '/nope', { token: null });
    expect(unknownRootRoute.status).toBe(404);
    expect(unknownRootRoute.body.error.code).toBe('NOT_FOUND');

    const wrongMethod = await request(service, '/v1/ops/doctor');
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');
    expect(wrongMethod.body).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', details: { allow: 'POST' } },
    });

    const healthWrongMethod = await request(service, '/health', { method: 'POST', body: {} });
    expect(healthWrongMethod.status).toBe(405);
    expect(healthWrongMethod.headers.get('allow')).toBe('GET');
  });

  it('maps RUNNER_UNAVAILABLE to 503 when no runner is configured', async () => {
    const service = await launch();
    const ingest = await request(service, '/v1/ops/ingest', { body: ingestPayload('needs a runner to analyze') });
    expect(ingest.status).toBe(200);
    const artifactId = ingest.body.result.artifact.id as string;

    const analyze = await request(service, '/v1/ops/analyze', {
      body: {
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        artifactRefs: [{ workspaceId: WORKSPACE, artifactId }],
        language: 'javascript',
        code: 'return 1',
      },
    });
    expect(analyze.status).toBe(503);
    expect(analyze.body).toMatchObject({
      ok: false,
      error: { code: 'RUNNER_UNAVAILABLE', retryable: false },
    });
  });

  it('supports injecting a Tessera and maps unexpected errors to 500 INTERNAL', async () => {
    const base = createInMemoryTessera();
    const injected: Tessera = {
      ...base.tessera,
      async stats() {
        throw new Error('backend exploded');
      },
      async search() {
        throw new TesseraError('UNAVAILABLE', 'search store offline', {
          retryable: true,
          details: { backend: 'search' },
        });
      },
      async purge() {
        throw new TesseraError('FORBIDDEN', 'workspace access denied', { details: { workspaceId: 'ws_denied' } });
      },
    };
    const service = await launch({ tessera: injected });

    // The injected implementation is used for normal operations.
    const doctor = await request(service, '/v1/ops/doctor', { body: {} });
    expect(doctor.status).toBe(200);
    expect(doctor.body.result.ok).toBe(true);

    const internal = await request(service, '/v1/ops/stats', { body: { workspaceId: WORKSPACE } });
    expect(internal.status).toBe(500);
    expect(internal.body).toEqual({
      ok: false,
      error: { code: 'INTERNAL', message: 'backend exploded', retryable: false },
    });

    const unavailable = await request(service, '/v1/ops/search', {
      body: { workspaceId: WORKSPACE, query: 'anything' },
    });
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.error).toEqual({
      code: 'UNAVAILABLE',
      message: 'search store offline',
      retryable: true,
      details: { backend: 'search' },
    });

    const forbidden = await request(service, '/v1/ops/purge', {
      body: { workspaceId: WORKSPACE, principalId: PRINCIPAL, everything: true },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toEqual({
      code: 'FORBIDDEN',
      message: 'workspace access denied',
      retryable: false,
      details: { workspaceId: 'ws_denied' },
    });
  });

  it('enforces the request body size limit (default 8 MiB, overridable)', async () => {
    expect(DEFAULT_MAX_REQUEST_BYTES).toBe(8 * 1024 * 1024);

    const service = await launch({ maxBodyBytes: 512 });
    const oversized = await request(service, '/v1/ops/ingest', {
      body: ingestPayload('x'.repeat(2048)),
    });
    expect(oversized.status).toBe(413);
    expect(oversized.body).toMatchObject({
      ok: false,
      error: { code: 'LIMIT_EXCEEDED', retryable: false, details: { limitBytes: 512 } },
    });

    // The service remains usable after rejecting an oversized request.
    const health = await request(service, '/health', { token: null });
    expect(health.status).toBe(200);
    const small = await request(service, '/v1/ops/ingest', { body: ingestPayload('small enough') });
    expect(small.status).toBe(200);
    expect(small.body.result.created).toBe(true);

    // Oversized body sent without Content-Length (chunked stream) is also rejected with 413.
    const chunk = new Uint8Array(1024).fill(0x78);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 8; i += 1) controller.enqueue(chunk);
        controller.close();
      },
    });
    const chunked = await fetch(`${service.url}/v1/ops/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(chunked.status).toBe(413);
    expect(await chunked.json()).toMatchObject({
      ok: false,
      error: { code: 'LIMIT_EXCEEDED', retryable: false, details: { limitBytes: 512 } },
    });

    // The default 8 MiB cap is enforced for bodies with Content-Length and returns a clean 413
    // (no connection reset) before the request is parsed; the connection remains usable.
    const defaultService = await launch();
    const defaultOversized = await request(defaultService, '/v1/ops/ingest', {
      body: ingestPayload('x'.repeat(DEFAULT_MAX_REQUEST_BYTES + 1)),
    });
    expect(defaultOversized.status).toBe(413);
    expect(defaultOversized.body).toMatchObject({
      ok: false,
      error: {
        code: 'LIMIT_EXCEEDED',
        retryable: false,
        message: `request body exceeds ${DEFAULT_MAX_REQUEST_BYTES} bytes`,
        details: { limitBytes: DEFAULT_MAX_REQUEST_BYTES },
      },
    });
    const afterDefaultOversized = await request(defaultService, '/v1/ops/ingest', {
      body: ingestPayload('after the oversized default request'),
    });
    expect(afterDefaultOversized.status).toBe(200);
    expect(afterDefaultOversized.body.result.created).toBe(true);
  });

  it('rejects invalid startService configuration before listening', async () => {
    await expect(startService({ port: 0, token: '   ' })).rejects.toThrow(/token/i);
    const base = createInMemoryTessera();
    await expect(
      startService({ port: 0, token: TOKEN, tessera: base.tessera, runner: fakeRunner }),
    ).rejects.toThrow(/either tessera or runner/i);
    await expect(startService({ port: 70000, token: TOKEN })).rejects.toThrow(/port/i);
    await expect(startService({ port: 0, token: TOKEN, maxBodyBytes: 0 })).rejects.toThrow(/maxBodyBytes/i);
  });
});
