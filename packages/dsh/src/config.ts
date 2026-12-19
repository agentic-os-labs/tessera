/**
 * Raw configuration for the Tessera DSH adapter (D7: validated in `apply`,
 * no native Schemastery `Config` export).
 *
 * Keys and defaults follow the accepted design (dsh-recon §6.1 + coordinator
 * decisions D1–D15). The adapter fails activation with a clear message naming
 * the key when a value the user explicitly supplied has the wrong type or is
 * outside its documented bounds; `null`/`undefined` means "unset → default".
 * Unknown keys are collected (warned and reported by `ctx_doctor`) and never
 * fail activation, so config can survive upgrades while typos stay visible.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const PLUGIN_NAME = 'tessera-dsh';
export const PACKAGE_NAME = '@agenticos/tessera-dsh';
/** Kept in sync with package.json by the release lane. */
export const PLUGIN_VERSION = '0.0.1';

export const DEFAULT_PRINCIPAL_ID = 'dsh';
export const DEFAULT_DATA_DIR_OWNER = 'tessera-dsh';
export const DEFAULT_REMOTE_TIMEOUT_MS = 5_000;
export const DEFAULT_CAPTURE_MIN_CHARS = 4_000;
export const DEFAULT_REPLACE_PREVIEW_CHARS = 480;
export const DEFAULT_RESUME_NOTE_MAX_CHARS = 2_000;
export const DEFAULT_RESUME_NOTE_TIMEOUT_MS = 1_000;
export const DEFAULT_DIAGNOSTICS_MAX = 200;
export const DEFAULT_RESUME_NOTE_PREAMBLE = 'Tessera resume note for this session.';

export const CONFIG_BOUNDS = {
  workspaceIdMaxChars: 96,
  principalIdMaxChars: 64,
  dataDirMaxChars: 4096,
  remoteTokenMaxChars: 8192,
  remoteTimeoutMs: { min: 250, max: 60_000 },
  captureMinChars: { min: 500, max: 1_000_000 },
  replacePreviewChars: { min: 80, max: 4_000 },
  excludeToolsMax: 64,
  excludeToolNameMaxChars: 128,
  resumeNoteMaxChars: { min: 200, max: 4_000 },
  resumeNoteTimeoutMs: { min: 50, max: 5_000 },
  resumeNotePreambleMaxChars: 200,
  diagnosticsMax: { min: 100, max: 1_000 },
} as const;

export const ENV_KEYS = {
  dataDir: 'TESSERA_DSH_DATA_DIR',
  remoteUrl: 'TESSERA_DSH_URL',
  remoteToken: 'TESSERA_DSH_TOKEN',
} as const;

/** Flat row config accepted from `cordis.patch.yml`; every key is optional. */
export interface AdapterConfig {
  workspaceId?: string | null;
  principalId?: string | null;
  dataDir?: string | null;
  remoteUrl?: string | null;
  remoteToken?: string | null;
  remoteTimeoutMs?: number | null;
  captureEnabled?: boolean | null;
  replaceLargeResults?: boolean | null;
  captureMinChars?: number | null;
  replacePreviewChars?: number | null;
  excludeTools?: string[] | null;
  capturePtcNested?: boolean | null;
  replacePtcNested?: boolean | null;
  resumeNoteEnabled?: boolean | null;
  resumeNoteMaxChars?: number | null;
  resumeNoteTimeoutMs?: number | null;
  resumeNotePreamble?: string | null;
  /** Not implemented in v1 (D9): `true` is refused at activation. */
  resumeNoteOnCompaction?: boolean | null;
  adminTools?: boolean | null;
  execToolEnabled?: boolean | null;
  ledgerUsage?: boolean | null;
  ledgerRetrieval?: boolean | null;
  diagnosticsMax?: number | null;
}

export type DataDirSource = 'config' | 'env' | 'dsh-data';

export interface ResolvedConfig {
  workspaceId: string | null;
  principalId: string;
  /** Absolute local store directory; ignored in remote mode. */
  dataDir: string;
  dataDirSource: DataDirSource;
  /** Normalized http(s) base URL when remote mode is active; otherwise null. */
  remote: { url: string; token: string } | null;
  /** Sanitized display URL of the remote service (never credentials); empty in local mode. */
  remoteUrl: string;
  remoteWarning: string;
  /**
   * Per-request remote timeout in milliseconds (250–60000, default 5000). This is
   * NOT a whole-operation deadline: one tool call can issue several requests
   * (see the remote request-count table in `packages/dsh/README.md`).
   */
  remoteTimeoutMs: number;
  captureEnabled: boolean;
  replaceLargeResults: boolean;
  captureMinChars: number;
  replacePreviewChars: number;
  excludeTools: string[];
  capturePtcNested: boolean;
  replacePtcNested: boolean;
  resumeNoteEnabled: boolean;
  resumeNoteMaxChars: number;
  resumeNoteTimeoutMs: number;
  /** Explicit preamble override; null uses `DEFAULT_RESUME_NOTE_PREAMBLE`. */
  resumeNotePreamble: string | null;
  adminTools: boolean;
  execToolEnabled: boolean;
  ledgerUsage: boolean;
  ledgerRetrieval: boolean;
  diagnosticsMax: number;
  /** Sorted config keys that are not recognized (warned, never fatal). */
  unknownKeys: string[];
}

/** Configuration error thrown during activation validation. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(`tessera-dsh: ${message}`);
    this.name = 'ConfigError';
  }
}

const KNOWN_KEYS = new Set<string>([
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
  'resumeNoteOnCompaction',
  'adminTools',
  'execToolEnabled',
  'ledgerUsage',
  'ledgerRetrieval',
  'diagnosticsMax',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function expandHomePath(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * Mirror the documented `@deepseek-ai/dsh-home-paths` resolution: explicit
 * `$DSH_HOME` (empty/whitespace treated as unset, `~` expanded), else `~/.dsh`.
 * The bundle adds no `@deepseek-ai/*` runtime import, so the same rule is
 * applied here.
 */
export function resolveDshHome(env: Record<string, string | undefined> = process.env): string {
  const raw = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  return resolve(expandHomePath(raw.length > 0 ? raw : join(homedir(), '.dsh')));
}

/** Default local store directory: `<DSH_HOME>/data/tessera-dsh` (D4, data category). */
export function defaultDataDir(env: Record<string, string | undefined> = process.env): string {
  return join(resolveDshHome(env), 'data', DEFAULT_DATA_DIR_OWNER);
}

function readBoolean(input: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = input[key];
  if (!isSet(value)) return fallback;
  if (typeof value !== 'boolean') throw new ConfigError(`config.${key} must be a boolean (got ${typeof value})`);
  return value;
}

function readInteger(
  input: Record<string, unknown>,
  key: string,
  bounds: { min: number; max: number },
  fallback: number,
): number {
  const value = input[key];
  if (!isSet(value)) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new ConfigError(`config.${key} must be an integer (got ${typeof value})`);
  }
  if (value < bounds.min || value > bounds.max) {
    throw new ConfigError(`config.${key} must be between ${bounds.min} and ${bounds.max} (got ${value})`);
  }
  return value;
}

function readOptionalString(
  input: Record<string, unknown>,
  key: string,
  maxChars: number,
  options: { allowBlank?: boolean; rejectWhitespace?: boolean } = {},
): string | null {
  const value = input[key];
  if (!isSet(value)) return null;
  if (typeof value !== 'string') throw new ConfigError(`config.${key} must be a string (got ${typeof value})`);
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    if (options.allowBlank === true) return null;
    throw new ConfigError(`config.${key} must be a non-empty string`);
  }
  if (trimmed.length > maxChars) {
    throw new ConfigError(`config.${key} must be at most ${maxChars} characters (got ${trimmed.length})`);
  }
  if (options.rejectWhitespace === true && /\s/.test(trimmed)) {
    throw new ConfigError(`config.${key} must be a single token without whitespace`);
  }
  if (trimmed.includes('\u0000')) throw new ConfigError(`config.${key} must not contain NUL characters`);
  return trimmed;
}

function readExcludeTools(input: Record<string, unknown>): string[] {
  const value = input.excludeTools;
  if (!isSet(value)) return [];
  if (!Array.isArray(value)) throw new ConfigError('config.excludeTools must be an array of tool names');
  const names: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string') {
      throw new ConfigError(`config.excludeTools[${index}] must be a string (got ${typeof item})`);
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) throw new ConfigError(`config.excludeTools[${index}] must be a non-empty tool name`);
    if (trimmed.length > CONFIG_BOUNDS.excludeToolNameMaxChars) {
      throw new ConfigError(`config.excludeTools[${index}] must be at most ${CONFIG_BOUNDS.excludeToolNameMaxChars} characters`);
    }
    if (!names.includes(trimmed)) names.push(trimmed);
  }
  if (names.length > CONFIG_BOUNDS.excludeToolsMax) {
    throw new ConfigError(`config.excludeTools must contain at most ${CONFIG_BOUNDS.excludeToolsMax} names (got ${names.length})`);
  }
  return names;
}

/** Validate and normalize one remote service URL; errors never echo credentials. */
export function normalizeRemoteUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError('config.remoteUrl must be a valid absolute http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`config.remoteUrl must use http or https (got ${parsed.protocol.replace(/:$/, '')})`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new ConfigError('config.remoteUrl must not contain credentials; supply the token via remoteToken or TESSERA_DSH_TOKEN');
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new ConfigError('config.remoteUrl must not contain a query string or fragment');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * Resolve effective config from the row config and the environment.
 * Config values win per field over env (`TESSERA_DSH_DATA_DIR`, `TESSERA_DSH_URL`,
 * `TESSERA_DSH_TOKEN`). Throws `ConfigError` on an explicitly invalid value.
 */
export function resolveConfig(
  raw: unknown,
  env: Record<string, string | undefined> = process.env,
): ResolvedConfig {
  if (raw !== undefined && raw !== null && !isRecord(raw)) {
    throw new ConfigError('config must be an object when supplied');
  }
  const input: Record<string, unknown> = isRecord(raw) ? raw : {};
  const unknownKeys = Object.keys(input).filter((key) => !KNOWN_KEYS.has(key)).sort();

  // Data directory: config > env > <DSH_HOME>/data/tessera-dsh.
  const configuredDataDir = readOptionalString(input, 'dataDir', CONFIG_BOUNDS.dataDirMaxChars, { allowBlank: true });
  const envDataDir = typeof env[ENV_KEYS.dataDir] === 'string' ? env[ENV_KEYS.dataDir]!.trim() : '';
  let dataDir: string;
  let dataDirSource: DataDirSource;
  if (configuredDataDir !== null) {
    dataDir = resolve(expandHomePath(configuredDataDir));
    dataDirSource = 'config';
  } else if (envDataDir.length > 0) {
    dataDir = resolve(expandHomePath(envDataDir));
    dataDirSource = 'env';
  } else {
    dataDir = defaultDataDir(env);
    dataDirSource = 'dsh-data';
  }

  // Workspace/principal identity.
  const workspaceId = readOptionalString(input, 'workspaceId', CONFIG_BOUNDS.workspaceIdMaxChars, { allowBlank: true });
  const principalRaw = readOptionalString(input, 'principalId', CONFIG_BOUNDS.principalIdMaxChars);
  const principalId = principalRaw ?? DEFAULT_PRINCIPAL_ID;

  // Remote mode: both halves required; config wins per field over env.
  const configUrl = readOptionalString(input, 'remoteUrl', 2048, { allowBlank: true });
  const envUrl = typeof env[ENV_KEYS.remoteUrl] === 'string' ? env[ENV_KEYS.remoteUrl]!.trim() : '';
  const remoteUrlRaw = configUrl ?? (envUrl.length > 0 ? envUrl : null);
  const configToken = readOptionalString(input, 'remoteToken', CONFIG_BOUNDS.remoteTokenMaxChars, {
    allowBlank: true,
    rejectWhitespace: true,
  });
  const envToken = typeof env[ENV_KEYS.remoteToken] === 'string' ? env[ENV_KEYS.remoteToken]!.trim() : '';
  const remoteTokenRaw = configToken ?? (envToken.length > 0 ? envToken : null);

  let remote: { url: string; token: string } | null = null;
  let remoteWarning = '';
  if (remoteUrlRaw !== null && remoteTokenRaw !== null) {
    const normalized = normalizeRemoteUrl(remoteUrlRaw);
    remote = { url: normalized, token: remoteTokenRaw };
  } else if (remoteUrlRaw !== null) {
    remoteWarning = `remote mode ignored: ${ENV_KEYS.remoteToken}/remoteToken is missing; using the local store`;
  } else if (remoteTokenRaw !== null) {
    remoteWarning = `remote mode ignored: ${ENV_KEYS.remoteUrl}/remoteUrl is missing; using the local store`;
  }

  const captureEnabled = readBoolean(input, 'captureEnabled', true);
  const replaceLargeResults = readBoolean(input, 'replaceLargeResults', true);
  const captureMinChars = readInteger(input, 'captureMinChars', CONFIG_BOUNDS.captureMinChars, DEFAULT_CAPTURE_MIN_CHARS);
  const replacePreviewChars = readInteger(
    input,
    'replacePreviewChars',
    CONFIG_BOUNDS.replacePreviewChars,
    DEFAULT_REPLACE_PREVIEW_CHARS,
  );
  const excludeTools = readExcludeTools(input);
  const capturePtcNested = readBoolean(input, 'capturePtcNested', false);
  const replacePtcNested = readBoolean(input, 'replacePtcNested', false);
  if (replacePtcNested && !capturePtcNested) {
    throw new ConfigError('config.replacePtcNested requires capturePtcNested: true (a nested PTC result must be captured before it can be replaced)');
  }

  const resumeNoteEnabled = readBoolean(input, 'resumeNoteEnabled', true);
  const resumeNoteMaxChars = readInteger(
    input,
    'resumeNoteMaxChars',
    CONFIG_BOUNDS.resumeNoteMaxChars,
    DEFAULT_RESUME_NOTE_MAX_CHARS,
  );
  const resumeNoteTimeoutMs = readInteger(
    input,
    'resumeNoteTimeoutMs',
    CONFIG_BOUNDS.resumeNoteTimeoutMs,
    DEFAULT_RESUME_NOTE_TIMEOUT_MS,
  );
  const resumeNotePreamble = readOptionalString(input, 'resumeNotePreamble', CONFIG_BOUNDS.resumeNotePreambleMaxChars, {
    allowBlank: true,
  });

  // D9: no post-compaction re-inject in v1. A false flag is accepted; true is refused clearly.
  const resumeNoteOnCompaction = input.resumeNoteOnCompaction;
  if (isSet(resumeNoteOnCompaction)) {
    if (typeof resumeNoteOnCompaction !== 'boolean') {
      throw new ConfigError('config.resumeNoteOnCompaction must be a boolean');
    }
    if (resumeNoteOnCompaction) {
      throw new ConfigError('config.resumeNoteOnCompaction=true is not supported in v1: no dedicated post-compaction injection path exists (D9); resume notes are injected on agent/created only');
    }
  }

  const adminTools = readBoolean(input, 'adminTools', false);
  const execToolEnabled = readBoolean(input, 'execToolEnabled', false);
  const ledgerUsage = readBoolean(input, 'ledgerUsage', true);
  const ledgerRetrieval = readBoolean(input, 'ledgerRetrieval', true);
  const diagnosticsMax = readInteger(input, 'diagnosticsMax', CONFIG_BOUNDS.diagnosticsMax, DEFAULT_DIAGNOSTICS_MAX);
  const remoteTimeoutMs = readInteger(input, 'remoteTimeoutMs', CONFIG_BOUNDS.remoteTimeoutMs, DEFAULT_REMOTE_TIMEOUT_MS);

  return {
    workspaceId,
    principalId,
    dataDir,
    dataDirSource,
    remote,
    remoteUrl: remote === null ? '' : remote.url,
    remoteWarning,
    remoteTimeoutMs,
    captureEnabled,
    replaceLargeResults,
    captureMinChars,
    replacePreviewChars,
    excludeTools,
    capturePtcNested,
    replacePtcNested,
    resumeNoteEnabled,
    resumeNoteMaxChars,
    resumeNoteTimeoutMs,
    resumeNotePreamble,
    adminTools,
    execToolEnabled,
    ledgerUsage,
    ledgerRetrieval,
    diagnosticsMax,
    unknownKeys,
  };
}
