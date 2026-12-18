/**
 * The two model-callable tools:
 * - tessera_probe: exercises the bundled in-memory Tessera Core (ingest+search)
 *   and optionally pads its rendered output to exercise DSH result retention.
 * - tessera_probe_report: summarizes the probe's recorded hook observations.
 */
import { contentFingerprint, inspectContent, previewJson, truncateText } from './content.js';
import { coreErrorFields, type CoreBridge } from './core-bridge.js';
import type { ObservationRecord, ProbeObserver } from './observe.js';
import { SCHEMA_COST_METHOD, type ToolSchemaCostSummary } from './schema-cost.js';
import type { ContentBlockLike, ProbeToolDefinition, ToolExecutionLike } from './types.js';

export interface ToolDeps {
  readonly observer: ProbeObserver;
  readonly core: CoreBridge;
  readonly maxPreviewChars: number;
  /** P-06: measured schema costs for the registered probe tools, when known. */
  readonly schemaCosts?: ToolSchemaCostSummary;
  /** P-04: recorded execution decision for the report. */
  readonly execution?: { readonly tool: string; readonly reason: string };
}

function isNestedExecution(exec: unknown): boolean {
  try {
    return (exec as { parent?: unknown } | undefined)?.parent !== undefined;
  } catch {
    return false;
  }
}

export interface ProbeValue {
  ok: true;
  message: string;
  coreApiVersion: number;
  coreModelVersion: number;
  coreMode: 'local' | 'remote';
  remoteUrl: string;
  workspaceId: string;
  artifactId: string;
  created: boolean;
  searchable: boolean;
  searchHits: number;
  padChars: number;
  emittedChars: number;
  callId: string;
  observationDir: string;
  observationFile: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  return Math.min(max, Math.max(min, rounded));
}

function renderProbeText(value: Omit<ProbeValue, 'emittedChars'>, padChars: number): string {
  const lines = [
    'Tessera core probe ok.',
    `message: ${value.message}`,
    `core: mode=${value.coreMode}${value.remoteUrl.length > 0 ? ` url=${value.remoteUrl}` : ''} apiVersion=${value.coreApiVersion} modelVersion=${value.coreModelVersion} workspace=${value.workspaceId}`,
    `artifact: ${value.artifactId} created=${value.created} searchable=${value.searchable}`,
    `search: ${value.searchHits} hit(s)`,
    `callId: ${value.callId}`,
    `observation: ${value.observationFile}`,
  ];
  let text = lines.join('\n');
  if (padChars > text.length) text += `\n${'x'.repeat(padChars - text.length - 1)}`;
  return text;
}

const PROBE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'True when the bundled Tessera Core ingest and search completed.' },
    message: { type: 'string', description: 'The exact text ingested and searched.' },
    coreApiVersion: { type: 'integer', description: 'TESSERA_API_VERSION from @agenticos/tessera-core.' },
    coreModelVersion: { type: 'integer', description: 'TESSERA_MODEL_VERSION from @agenticos/tessera-core.' },
    coreMode: { type: 'string', enum: ['local', 'remote'], description: 'Whether the probe used the in-memory core (local) or the remote service (remote).' },
    remoteUrl: { type: 'string', description: 'Display-safe remote service base URL, or empty in local mode.' },
    workspaceId: { type: 'string', description: 'In-memory probe workspace.' },
    artifactId: { type: 'string', description: 'Artifact id returned by the core ingest.' },
    created: { type: 'boolean', description: 'Whether the ingest created a new artifact.' },
    searchable: { type: 'boolean', description: 'Whether the ingested artifact was searchable.' },
    searchHits: { type: 'integer', description: 'Hits returned by the core search for the ingested text.' },
    padChars: { type: 'integer', description: 'Filler target that was requested for the rendered text.' },
    emittedChars: { type: 'integer', description: 'Character length of the rendered text before DSH retention.' },
    callId: { type: 'string', description: 'The DSH tool call id, or a local fallback.' },
    observationDir: { type: 'string', description: 'Directory holding the probe JSONL observations.' },
    observationFile: { type: 'string', description: 'JSONL file path.' },
  },
  required: [
    'ok', 'message', 'coreApiVersion', 'coreModelVersion', 'coreMode', 'remoteUrl', 'workspaceId', 'artifactId',
    'created', 'searchable', 'searchHits', 'padChars', 'emittedChars', 'callId',
    'observationDir', 'observationFile',
  ],
  additionalProperties: false,
};

/** Build the `tessera_probe` tool definition. */
export function buildProbeTool(deps: ToolDeps): ProbeToolDefinition {
  const { observer, core } = deps;
  return {
    name: 'tessera_probe',
    description: 'Probe the Tessera DSH adapter and its bundled in-memory Tessera Core. Ingests the message, searches for it, and returns a receipt. Set padChars to append filler so DSH result retention can be observed; set fail to throw an intentional error.',
    parameters: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: 'Text to ingest into the probe workspace and search for. Defaults to a unique probe phrase.',
        },
        padChars: {
          type: 'integer',
          description: 'Target length for the rendered text (0-200000). Values larger than the base text append x filler; 0 disables padding.',
        },
        fail: {
          type: 'boolean',
          description: 'When true, throw an intentional error instead of returning a receipt (exercises error results).',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: PROBE_OUTPUT_SCHEMA,
      render(_args, rawValue) {
        const value = rawValue as ProbeValue;
        const text = renderProbeText(value, value.padChars);
        return [{ type: 'text', text }];
      },
    },
    async execute(rawArgs, exec) {
      const args = isRecord(rawArgs) ? rawArgs : {};
      const requestedMessage = asString(args.message).trim();
      const message = requestedMessage.length > 0 ? requestedMessage : `tessera probe ${Date.now()}`;
      const padChars = clampInt(args.padChars, 0, 200_000, 0);
      const shouldFail = args.fail === true;
      const callId = asString(exec.callId).length > 0 ? asString(exec.callId) : `tessera_probe_${Date.now()}`;
      const agentId = asString(exec.agent?.id);
      const sessionId = agentId.length > 0 ? agentId : 'session_dsh_probe';
      const nested = isNestedExecution(exec);

      observer.append('tool/execute', {
        phase: 'enter',
        tool: 'tessera_probe',
        callId,
        agentId,
        nested,
        message: truncateText(message, deps.maxPreviewChars),
        padChars,
        fail: shouldFail,
      });
      if (shouldFail) {
        const reason = 'tessera_probe intentional failure (fail=true)';
        observer.append('tool/execute', { phase: 'exit', tool: 'tessera_probe', callId, ok: false, nested, error: reason, errorName: 'Error' });
        throw new Error(reason);
      }

      let result;
      try {
        result = await core.exercise({ text: message, sessionId, callId });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        observer.append('tool/execute', {
          phase: 'exit',
          tool: 'tessera_probe',
          callId,
          ok: false,
          nested,
          error: reason,
          ...coreErrorFields(error),
        });
        throw error;
      }

      const fields: Omit<ProbeValue, 'emittedChars'> = {
        ok: true,
        message,
        coreApiVersion: result.apiVersion,
        coreModelVersion: result.modelVersion,
        coreMode: result.mode,
        remoteUrl: result.remoteUrl,
        workspaceId: result.workspaceId,
        artifactId: result.artifactId,
        created: result.created,
        searchable: result.searchable,
        searchHits: result.searchHits,
        padChars,
        callId,
        observationDir: observer.observationDir,
        observationFile: observer.observationFile,
      };
      const text = renderProbeText(fields, padChars);
      const value: ProbeValue = { ...fields, emittedChars: text.length };
      observer.append('tool/execute', {
        phase: 'exit',
        tool: 'tessera_probe',
        callId,
        ok: true,
        nested,
        coreMode: value.coreMode,
        artifactId: value.artifactId,
        created: value.created,
        searchable: value.searchable,
        searchHits: value.searchHits,
        emittedChars: value.emittedChars,
        padChars,
      });
      return value;
    },
  };
}

interface ReportEvent {
  seq: number;
  kind: string;
  summary: string;
  stage?: string;
  tool?: string;
  isError?: boolean;
}

interface SpillObservation {
  seq: number;
  kind: string;
  tool: string;
  stage: string;
  firstTextHasSpillNotice: boolean;
  anyTextHasSpillNotice: boolean;
}

interface InjectionObservation {
  seq: number;
  agentId: string;
  source: string;
  injected: boolean;
  injectFailure: string;
  injectDuplicate: boolean;
}

interface ReplacementObservation {
  seq: number;
  tool: string;
  callId: string;
  isPtc: boolean;
  replaced: boolean;
  reason: string;
  artifactId: string;
  originalChars: number;
  pointerChars: number;
}

interface ReportValue {
  observationDir: string;
  observationFile: string;
  fileExists: boolean;
  fileLines: number;
  total: number;
  droppedFromMemory: number;
  writeErrors: number;
  lastWriteError: string;
  coreApiVersion: number;
  coreModelVersion: number;
  coreMode: 'local' | 'remote';
  remoteUrl: string;
  counts: Array<{ kind: string; count: number }>;
  spillObservations: SpillObservation[];
  injections: InjectionObservation[];
  replacements: ReplacementObservation[];
  toolSchemaCosts: Array<{ name: string; chars: number; bytes: number; estimatedTokens: number }>;
  toolSchemaTotalChars: number;
  toolSchemaTotalBytes: number;
  toolSchemaEstimatedTokens: number;
  toolSchemaEstimateMethod: string;
  executionTool: string;
  executionReason: string;
  events: ReportEvent[];
  limit: number;
  sinceSeq: number;
}

function blockList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

function fieldName(prefix: string, name: string): string {
  return prefix.length === 0 ? name : `${prefix}${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

function contentSummary(record: ObservationRecord, prefix = ''): string {
  const blocks = blockList(record[fieldName(prefix, 'blockTypes')]);
  const lengths = blockList(record[fieldName(prefix, 'textLengths')]);
  const first = record[fieldName(prefix, 'firstTextHasSpillNotice')] === true;
  const any = record[fieldName(prefix, 'anyTextHasSpillNotice')] === true;
  return `blocks=${blocks.join('+') || 'none'} textLengths=${lengths.join('+') || '0'} firstSpill=${first} anySpill=${any}`;
}

function summarizeRecord(record: ObservationRecord): string {
  try {
    const kind = asString(record.kind);
    const phase = asString(record.phase);
    const stage = asString(record.stage);
    const tool = asString(record.tool);
    switch (kind) {
      case 'plugin/apply':
        return `plugin applied: core v${String(record.coreApiVersion)}/${String(record.coreModelVersion)}, observations -> ${asString(record.observationFile)}, captureArguments=${String(record.captureArguments)}, observeOuter=${String(record.observeOuter)}, observeResult=${String(record.observeResult)}, injectOnCreate=${String(record.injectOnCreate)}`;
      case 'agent/created':
        return `agent/created id=${asString(record.agentId) || '?'} source=${asString(record.source) || '?'} injected=${String(record.injected === true)} failure=${asString(record.injectFailure) || 'none'}`;
      case 'tools/replace':
        return `tools/replace tool=${tool} call=${asString(record.callId)} isPtc=${String(record.isPtc === true)} replaced=${String(record.replaced === true)} reason=${asString(record.reason)}${record.artifactId !== undefined ? ` artifact=${asString(record.artifactId)}` : ''}${record.originalChars !== undefined ? ` originalChars=${String(record.originalChars)} pointerChars=${String(record.pointerChars ?? 0)}` : ''}`;
      case 'tools/pre-execute':
        if (phase === 'enter') {
          return `pre-execute enter tool=${tool}${record.argumentsPreview !== undefined ? ` args=${String(record.argumentsPreview)}` : ''}`;
        }
        if (phase === 'decision') {
          return `pre-execute decision=${asString(record.decisionKind)} tool=${tool}`;
        }
        return `pre-execute error tool=${tool}: ${asString(record.error)}`;
      case 'tools/post-execute':
        if (phase === 'enter') {
          return `post-execute[${stage}] enter tool=${tool} isError=${String(record.isError)} ${contentSummary(record)}`;
        }
        if (phase === 'decision') {
          return `post-execute[${stage}] decision=${asString(record.decisionKind)} replacedContent=${String(record.decisionReplacedContent)} source=${asString(record.decisionContentFrom)} ${contentSummary(record, 'decision')}`;
        }
        return `post-execute[${stage}] error tool=${tool}: ${asString(record.error)}`;
      case 'tools/ptc-dispatch-log':
        if (phase === 'enter') {
          return `ptc-dispatch-log[${stage}] enter tool=${tool} parent=${asString(record.parentTool) || '?'} isError=${String(record.isError)} ${contentSummary(record)}`;
        }
        if (phase === 'decision') {
          return `ptc-dispatch-log[${stage}] decision changed=${String(record.decisionChanged)} ${contentSummary(record, 'decision')}`;
        }
        return `ptc-dispatch-log[${stage}] error tool=${tool}: ${asString(record.error)}`;
      case 'tools/result':
        return `tools/result tool=${tool} isError=${String(record.isError)} ${contentSummary(record)}`;
      case 'tool/execute':
        if (phase === 'enter') {
          return `tool/execute enter tool=${tool}${record.message !== undefined ? ` message=${String(record.message)}` : ''}${record.padChars !== undefined ? ` padChars=${String(record.padChars)}` : ''}`;
        }
        if (record.ok === true) {
          return `tool/execute exit tool=${tool} ok=true artifact=${asString(record.artifactId)} emittedChars=${String(record.emittedChars)}`;
        }
        return `tool/execute exit tool=${tool} ok=false error=${asString(record.error)}`;
      default:
        return `${kind}${phase.length > 0 ? `[${phase}]` : ''} ${previewJson(record, 120)}`;
    }
  } catch {
    return `${asString(record.kind)} (summary failed)`;
  }
}

function toEvent(record: ObservationRecord): ReportEvent {
  const event: ReportEvent = {
    seq: typeof record.seq === 'number' ? record.seq : 0,
    kind: asString(record.kind) || 'unknown',
    summary: summarizeRecord(record),
  };
  if (typeof record.stage === 'string' && record.stage.length > 0) event.stage = record.stage;
  if (typeof record.tool === 'string' && record.tool.length > 0) event.tool = record.tool;
  if (typeof record.isError === 'boolean') event.isError = record.isError;
  return event;
}

function isSpillRecord(record: ObservationRecord): boolean {
  const kind = asString(record.kind);
  if (kind !== 'tools/post-execute' && kind !== 'tools/ptc-dispatch-log' && kind !== 'tools/result') return false;
  return record.firstTextHasSpillNotice === true
    || record.anyTextHasSpillNotice === true
    || record.decisionFirstTextHasSpillNotice === true
    || record.decisionAnyTextHasSpillNotice === true;
}

function toSpillObservation(record: ObservationRecord): SpillObservation {
  const kind = asString(record.kind);
  return {
    seq: typeof record.seq === 'number' ? record.seq : 0,
    kind,
    tool: asString(record.tool) || 'unknown',
    stage: asString(record.stage) || (kind === 'tools/result' ? 'final' : 'unknown'),
    firstTextHasSpillNotice: record.firstTextHasSpillNotice === true || record.decisionFirstTextHasSpillNotice === true,
    anyTextHasSpillNotice: record.anyTextHasSpillNotice === true || record.decisionAnyTextHasSpillNotice === true,
  };
}

const REPORT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    observationDir: { type: 'string' },
    observationFile: { type: 'string' },
    fileExists: { type: 'boolean' },
    fileLines: { type: 'integer' },
    total: { type: 'integer' },
    droppedFromMemory: { type: 'integer' },
    writeErrors: { type: 'integer' },
    lastWriteError: { type: 'string' },
    coreApiVersion: { type: 'integer' },
    coreModelVersion: { type: 'integer' },
    coreMode: { type: 'string', enum: ['local', 'remote'] },
    remoteUrl: { type: 'string' },
    counts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { kind: { type: 'string' }, count: { type: 'integer' } },
        required: ['kind', 'count'],
        additionalProperties: false,
      },
    },
    spillObservations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'integer' },
          kind: { type: 'string' },
          tool: { type: 'string' },
          stage: { type: 'string' },
          firstTextHasSpillNotice: { type: 'boolean' },
          anyTextHasSpillNotice: { type: 'boolean' },
        },
        required: ['seq', 'kind', 'tool', 'stage', 'firstTextHasSpillNotice', 'anyTextHasSpillNotice'],
        additionalProperties: false,
      },
    },
    injections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'integer' },
          agentId: { type: 'string' },
          source: { type: 'string' },
          injected: { type: 'boolean' },
          injectFailure: { type: 'string' },
          injectDuplicate: { type: 'boolean' },
        },
        required: ['seq', 'agentId', 'source', 'injected', 'injectFailure', 'injectDuplicate'],
        additionalProperties: false,
      },
    },
    replacements: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'integer' },
          tool: { type: 'string' },
          callId: { type: 'string' },
          isPtc: { type: 'boolean' },
          replaced: { type: 'boolean' },
          reason: { type: 'string' },
          artifactId: { type: 'string' },
          originalChars: { type: 'integer' },
          pointerChars: { type: 'integer' },
        },
        required: ['seq', 'tool', 'callId', 'isPtc', 'replaced', 'reason', 'artifactId', 'originalChars', 'pointerChars'],
        additionalProperties: false,
      },
    },
    toolSchemaCosts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          chars: { type: 'integer' },
          bytes: { type: 'integer' },
          estimatedTokens: { type: 'integer' },
        },
        required: ['name', 'chars', 'bytes', 'estimatedTokens'],
        additionalProperties: false,
      },
    },
    toolSchemaTotalChars: { type: 'integer' },
    toolSchemaTotalBytes: { type: 'integer' },
    toolSchemaEstimatedTokens: { type: 'integer' },
    toolSchemaEstimateMethod: { type: 'string' },
    executionTool: { type: 'string' },
    executionReason: { type: 'string' },
    events: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'integer' },
          kind: { type: 'string' },
          summary: { type: 'string' },
          stage: { type: 'string' },
          tool: { type: 'string' },
          isError: { type: 'boolean' },
        },
        required: ['seq', 'kind', 'summary'],
        additionalProperties: false,
      },
    },
    limit: { type: 'integer' },
    sinceSeq: { type: 'integer' },
  },
  required: [
    'observationDir', 'observationFile', 'fileExists', 'fileLines', 'total', 'droppedFromMemory',
    'writeErrors', 'lastWriteError', 'coreApiVersion', 'coreModelVersion', 'coreMode', 'remoteUrl', 'counts',
    'spillObservations', 'injections', 'replacements', 'toolSchemaCosts', 'toolSchemaTotalChars',
    'toolSchemaTotalBytes', 'toolSchemaEstimatedTokens', 'toolSchemaEstimateMethod', 'executionTool',
    'executionReason', 'events', 'limit', 'sinceSeq',
  ],
  additionalProperties: false,
};

function injectionObservations(records: readonly ObservationRecord[]): InjectionObservation[] {
  return records
    .filter((record) => asString(record.kind) === 'agent/created')
    .slice(-10)
    .map((record) => ({
      seq: typeof record.seq === 'number' ? record.seq : 0,
      agentId: asString(record.agentId),
      source: asString(record.source),
      injected: record.injected === true,
      injectFailure: asString(record.injectFailure),
      injectDuplicate: record.injectDuplicate === true,
    }));
}

function replacementObservations(records: readonly ObservationRecord[]): ReplacementObservation[] {
  return records
    .filter((record) => asString(record.kind) === 'tools/replace')
    .slice(-10)
    .map((record) => ({
      seq: typeof record.seq === 'number' ? record.seq : 0,
      tool: asString(record.tool),
      callId: asString(record.callId),
      isPtc: record.isPtc === true,
      replaced: record.replaced === true,
      reason: asString(record.reason),
      artifactId: asString(record.artifactId),
      originalChars: typeof record.originalChars === 'number' ? record.originalChars : 0,
      pointerChars: typeof record.pointerChars === 'number' ? record.pointerChars : 0,
    }));
}

/** Build the `tessera_probe_report` tool definition. */
export function buildReportTool(deps: ToolDeps): ProbeToolDefinition {
  const { observer, core } = deps;
  const execution = deps.execution ?? { tool: 'disabled', reason: '' };
  return {
    name: 'tessera_probe_report',
    description: 'Read the Tessera DSH probe observations: counts by hook, recent events in sequence order, every post-execute / PTC dispatch-log / final result where a DSH spill notice was detected, resume-note injection outcomes, result-replacement outcomes, and probe tool schema cost estimates.',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: 'How many recent observation events to include (1-100, default 20).',
        },
        sinceSeq: {
          type: 'integer',
          description: 'Only include observations with sequence greater than this (default 0).',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: REPORT_OUTPUT_SCHEMA,
      render(_args, rawValue) {
        const value = rawValue as ReportValue;
        const lines = [
          'Tessera DSH probe report.',
          `observations: ${value.total} retained in memory (${value.droppedFromMemory} dropped); file=${value.observationFile} exists=${value.fileExists} lines=${value.fileLines}`,
          `write errors: ${value.writeErrors}${value.lastWriteError.length > 0 ? ` (${value.lastWriteError})` : ''}`,
          `core: mode=${value.coreMode}${value.remoteUrl.length > 0 ? ` url=${value.remoteUrl}` : ''} apiVersion=${value.coreApiVersion} modelVersion=${value.coreModelVersion}`,
          `execution: ${value.executionTool}${value.executionReason.length > 0 ? ` (${value.executionReason})` : ''}`,
          `tool schema: ${value.toolSchemaCosts.map((cost) => `${cost.name}=${cost.bytes}B/~${cost.estimatedTokens}tok`).join(', ') || 'none'}; total ${value.toolSchemaTotalBytes}B / ~${value.toolSchemaEstimatedTokens} tok (estimate: ${value.toolSchemaEstimateMethod})`,
          `counts: ${value.counts.map((item) => `${item.kind}=${item.count}`).join(', ') || 'none'}`,
          `spill observations: ${value.spillObservations.length}`,
          ...value.spillObservations.map((item) => `  #${item.seq} ${item.kind}[${item.stage}] tool=${item.tool} first=${item.firstTextHasSpillNotice} any=${item.anyTextHasSpillNotice}`),
          `injections: ${value.injections.length}`,
          ...value.injections.map((item) => `  #${item.seq} agent=${item.agentId || '?'} source=${item.source || '?'} injected=${item.injected} duplicate=${item.injectDuplicate} failure=${item.injectFailure || 'none'}`),
          `replacements: ${value.replacements.length}`,
          ...value.replacements.map((item) => `  #${item.seq} tool=${item.tool} call=${item.callId} isPtc=${item.isPtc} replaced=${item.replaced} reason=${item.reason}${item.artifactId.length > 0 ? ` artifact=${item.artifactId}` : ''} originalChars=${item.originalChars} pointerChars=${item.pointerChars}`),
          `events (last ${value.events.length}, sinceSeq=${value.sinceSeq}):`,
          ...value.events.map((event) => `  #${event.seq} ${event.kind}${event.stage !== undefined ? `[${event.stage}]` : ''} ${event.summary}`),
        ];
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(rawArgs) {
      const args = isRecord(rawArgs) ? rawArgs : {};
      const limit = clampInt(args.limit, 1, 100, 20);
      const sinceSeq = clampInt(args.sinceSeq, 0, Number.MAX_SAFE_INTEGER, 0);
      // Read at execution time: the summary is computed once the report tool's
      // own definition exists (its schema is part of the measured surface).
      const schemaCosts = deps.schemaCosts;
      const status = observer.fileStatus();
      const spillObservations = observer.records
        .filter(isSpillRecord)
        .slice(-10)
        .map(toSpillObservation);
      const value: ReportValue = {
        observationDir: observer.observationDir,
        observationFile: observer.observationFile,
        fileExists: status.exists,
        fileLines: status.lines,
        total: observer.total,
        droppedFromMemory: observer.dropped,
        writeErrors: observer.writeErrors,
        lastWriteError: observer.lastWriteError ?? '',
        coreApiVersion: core.apiVersion,
        coreModelVersion: core.modelVersion,
        coreMode: core.mode,
        remoteUrl: core.remoteUrl,
        counts: observer.countByKind(),
        spillObservations,
        injections: injectionObservations(observer.records),
        replacements: replacementObservations(observer.records),
        toolSchemaCosts: (schemaCosts?.tools ?? []).map((cost) => ({
          name: cost.name,
          chars: cost.chars,
          bytes: cost.bytes,
          estimatedTokens: cost.estimatedTokens,
        })),
        toolSchemaTotalChars: schemaCosts?.totalChars ?? 0,
        toolSchemaTotalBytes: schemaCosts?.totalBytes ?? 0,
        toolSchemaEstimatedTokens: schemaCosts?.totalEstimatedTokens ?? 0,
        toolSchemaEstimateMethod: schemaCosts?.estimateMethod ?? SCHEMA_COST_METHOD,
        executionTool: execution.tool,
        executionReason: execution.reason,
        events: observer.recent(limit, sinceSeq).map(toEvent),
        limit,
        sinceSeq,
      };
      return value;
    },
  };
}

/** Exported for tests: detects whether two content lists are byte-for-byte identical as JSON. */
export function sameContent(left: unknown, right: unknown): boolean {
  return contentFingerprint(left) === contentFingerprint(right);
}

/** Exported for tests: preview helper re-exported to keep a single implementation. */
export { inspectContent };

export type { ContentBlockLike, ToolExecutionLike };
