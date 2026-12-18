/**
 * Minimal structural types for the DSH 0.3.0 extension points this probe uses,
 * verified against the installed 0.3.0-rc.4 sources. They are intentionally
 * local: the bundle is built without importing any @deepseek-ai/* package, and
 * plain JSON schemas are accepted by ctx.tools.register (defineTool is
 * optional).
 *
 * Shapes mirror the installed sources:
 * - dsh-tools/src/contracts.ts (ToolDefinition, ToolExecution, results, decisions)
 * - dsh-tools/src/events.ts (tools/pre-execute, tools/post-execute, tools/result)
 * - dsh-tool-registry-ptc/src/runtime-types.ts (tools/ptc-dispatch-log)
 * - dsh-agent/src/runtime-types.ts (agent/created, Agent.inject)
 * - dsh-llm/src/message.ts (UserMessage shape used by Agent.inject)
 */

export type Disposer = () => void;

export interface ContentBlockLike {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface AgentLike {
  id?: string;
  session?: { header?: { id?: string } };
  /** `Agent.inject(message: UserMessage): void` — queues model-facing context for the next pre-step. */
  inject?(message: unknown): unknown;
}

export interface ToolExecutionLike {
  name: string;
  callId?: string;
  arguments?: unknown;
  agent?: AgentLike;
  parent?: unknown;
}

export interface ToolExecutionResultLike {
  isError: boolean;
  content?: ContentBlockLike[];
  error?: { message?: string; info?: { name?: string; code?: string } };
  value?: unknown;
  meta?: unknown;
}

export interface PreToolDecisionLike {
  kind: string;
  reason?: string;
  info?: { name?: string; code?: string };
  [key: string]: unknown;
}

export interface PostToolDecisionLike {
  kind: string;
  content?: ContentBlockLike[];
  feedback?: ContentBlockLike[];
  value?: unknown;
  [key: string]: unknown;
}

export interface PtcDispatchLike {
  exec?: ToolExecutionLike;
  agent?: AgentLike;
  subCallId?: string;
  name: string;
  isError: boolean;
  content?: ContentBlockLike[];
}

export interface AgentCreatedPayloadLike {
  agent?: AgentLike;
  source?: string;
  signal?: AbortSignal;
}

export interface ProbeToolOutput {
  schema: Record<string, unknown>;
  render(args: unknown, value: unknown): ContentBlockLike[];
}

export interface ProbeToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: ProbeToolOutput;
  execute(args: unknown, exec: ToolExecutionLike): Promise<unknown>;
}

export interface ProbeLogger {
  warn?(message: string): void;
  info?(message: string): void;
}

export interface ProbeContext {
  tools: {
    register(tool: ProbeToolDefinition): Disposer;
  };
  on(event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): Disposer;
  logger?: ProbeLogger;
}
