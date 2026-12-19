/**
 * Token-cost measurement for the model-facing tool schemas the adapter registers.
 *
 * DSH offers tools to the model through the projected schema surface
 * (`name`, `description`, `parameters`; output schemas and host metadata are not
 * sent). This module measures that exact surface as compact JSON and reports
 * UTF-8 bytes plus a conservative token estimate. The estimate follows the same
 * `bytes / 4` convention the Tessera core uses for its rough token field; it is
 * an estimate, never a tokenizer count. For the actual payload the coordinator
 * can compare, the walk helper `scripts/mock-llm-server.mjs` records the same
 * size fields from the real `tools` array of each model request. `apply`
 * measures the registered set once and records it in the `plugin/apply`
 * diagnostic and `ctx_doctor`; this is an estimate, never a tokenizer count.
 */

/** Named estimation method reported beside every measurement. */
export const SCHEMA_COST_METHOD = 'utf8-bytes-div-4' as const;

/** The model-facing projection of a tool definition. */
export interface SchemaCostInput {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
}

export interface ToolSchemaCost {
  readonly name: string;
  /** UTF-16 code-unit length of the compact JSON schema surface. */
  readonly chars: number;
  /** UTF-8 byte length of the compact JSON schema surface. */
  readonly bytes: number;
  /** Conservative token estimate: ceil(bytes / 4). */
  readonly estimatedTokens: number;
}

export interface ToolSchemaCostSummary {
  readonly tools: ToolSchemaCost[];
  readonly totalChars: number;
  readonly totalBytes: number;
  readonly totalEstimatedTokens: number;
  readonly estimateMethod: typeof SCHEMA_COST_METHOD;
}

/** Conservative token estimate from a UTF-8 byte count; non-positive input is zero. */
export function estimateSchemaTokens(bytes: number): number {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 4);
}

/** Compact JSON of the projected model-facing schema surface for one tool. */
export function schemaSurfaceJson(tool: SchemaCostInput): string {
  const description = typeof tool.description === 'string' ? tool.description : '';
  const parameters = tool.parameters === undefined ? {} : tool.parameters;
  const serialized = JSON.stringify({ name: tool.name, description, parameters });
  return typeof serialized === 'string' ? serialized : '{}';
}

/** Measure one tool's projected schema surface. */
export function measureToolSchemaCost(tool: SchemaCostInput): ToolSchemaCost {
  const text = schemaSurfaceJson(tool);
  const bytes = Buffer.byteLength(text, 'utf8');
  return {
    name: tool.name,
    chars: text.length,
    bytes,
    estimatedTokens: estimateSchemaTokens(bytes),
  };
}

/** Measure a set of tools and total their schema costs. */
export function measureToolSchemaCosts(tools: readonly SchemaCostInput[]): ToolSchemaCostSummary {
  const measured = tools.map((tool) => measureToolSchemaCost(tool));
  const totalChars = measured.reduce((total, entry) => total + entry.chars, 0);
  const totalBytes = measured.reduce((total, entry) => total + entry.bytes, 0);
  return {
    tools: measured,
    totalChars,
    totalBytes,
    totalEstimatedTokens: estimateSchemaTokens(totalBytes),
    estimateMethod: SCHEMA_COST_METHOD,
  };
}
