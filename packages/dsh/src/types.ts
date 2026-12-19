/**
 * Minimal structural types for the DSH 0.3.0 extension points the Tessera
 * adapter uses, verified against the installed 0.3.0-rc.4 sources. They are
 * intentionally local: the bundle is built without importing any
 * `@deepseek-ai/*` package, and plain JSON schemas are accepted by
 * `ctx.tools.register` (the native Schemastery `defineTool` helper is optional).
 *
 * Shapes mirror the installed sources:
 * - `dsh-tools/src/contracts.ts` (ToolDefinition, ToolExecution, results, decisions)
 * - `dsh-tools/src/events.ts` (tools/post-execute, tools/result)
 * - `dsh-agent/src/runtime-types.ts` (agent/created, Agent.inject, SessionStartSource)
 * - `dsh-session/src/types.ts` (Session, SessionHeader, SessionEvent, TokenUsage)
 * - `dsh-working-directory/src/index.ts` (workingDirectory.get/host)
 * - `dsh-llm/src/message.ts` (UserMessage shape used by Agent.inject)
 * - `cordis/src/fiber.ts` (ctx.effect / ctx.on / ctx.get)
 */

export type Disposer = () => void | Promise<void>;

export interface ContentBlockLike {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface SessionHeaderLike {
  id?: string;
  cwd?: string;
  parentSession?: string;
  [key: string]: unknown;
}

export interface SessionLike {
  id?: string;
  header?: SessionHeaderLike;
}

export interface AgentLike {
  id?: string;
  session?: SessionLike;
  /** `Agent.inject(message: UserMessage): void` — queues model-facing context for the next pre-step. */
  inject?(message: unknown): unknown;
}

export interface ToolExecutionLike {
  name: string;
  callId?: string;
  rootCallId?: string;
  arguments?: unknown;
  agent?: AgentLike;
  /** Set for a nested PTC program call (the enclosing program execution). */
  parent?: unknown;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface ToolExecutionResultLike {
  isError: boolean;
  content?: ContentBlockLike[];
  error?: { message?: string; info?: { name?: string; code?: string } };
  value?: unknown;
  meta?: unknown;
}

export interface PostToolDecisionLike {
  kind: string;
  content?: ContentBlockLike[];
  feedback?: ContentBlockLike[];
  value?: unknown;
  additionalContexts?: unknown[];
  [key: string]: unknown;
}

export interface AgentCreatedPayloadLike {
  agent?: AgentLike;
  source?: string;
  signal?: AbortSignal;
}

export interface SessionEventLike {
  type: string;
  /** Monotonic sequence number within the session. */
  seq?: number;
  /** Unix epoch milliseconds. */
  time?: number;
  data?: unknown;
  [key: string]: unknown;
}

export interface WorkingDirectoryServiceLike {
  /** Authoritative committed directory projection for a session. */
  get?(session: SessionLike): string | null | undefined;
  /** Non-local execution host selected for the session, if any. */
  host?(session: SessionLike): { id?: string; cwd?: string } | null | undefined;
}

export interface ToolOutputLike {
  schema: Record<string, unknown>;
  render(args: unknown, value: unknown): ContentBlockLike[];
}

export interface ToolDefinitionLike {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Tessera tools touch no execution host, so they are callable under any host selection. */
  host?: 'independent';
  output: ToolOutputLike;
  execute(args: unknown, exec: ToolExecutionLike): Promise<unknown>;
}

export interface LoggerLike {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
  debug?(message: string): void;
}

export interface PluginContextLike {
  tools: {
    register(tool: ToolDefinitionLike): () => void;
  };
  on(event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): () => void;
  /** Cordis effect: `setup()` runs now and the returned disposer is owned by the plugin fiber. */
  effect(setup: () => Disposer, label?: string): unknown;
  /** Optional services (`workingDirectory`, …); undefined when the service is absent. */
  get?(name: string): unknown;
  logger?: LoggerLike;
}

/** Structural mirror of the DSH `UserMessage` accepted by `Agent.inject`. */
export interface ResumeUserMessageLike {
  readonly id: string;
  readonly role: 'user';
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>;
  readonly source: {
    readonly kind: string;
    readonly form: 'notice';
    readonly summary: string;
  };
}
