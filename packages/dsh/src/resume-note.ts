/**
 * Bounded resume-note message construction for DSH's `Agent.inject` API.
 *
 * DSH 0.3.0-rc.4 defines `Agent.inject(message: UserMessage): void` and
 * `UserMessage = { id, role: 'user', content, source }`, where producer source
 * kinds are merge-extensible (`MessageSourceMap`). Plan mode is the shipped
 * precedent: it builds a notice with `createUserMessage({ content, source: {
 * kind, form: 'notice', summary } })` and passes it to `agent.inject`. The
 * probe constructs the same structural shape locally so the self-contained
 * bundle gains no `@deepseek-ai/*` build dependency.
 */
import { randomUUID } from 'node:crypto';

/** Hard upper bound applied to any configured or default resume note. */
export const RESUME_NOTE_MAX_CHARS = 4000;
/** Producer source kind declared for notice messages this probe injects. */
export const RESUME_NOTE_SOURCE_KIND = 'tessera-probe';
/** One-line summary bound (`CONTEXT_SUMMARY_MAX_CHARS` in DSH is 120). */
export const RESUME_NOTE_SUMMARY_MAX_CHARS = 120;
/** Default note used when injection is enabled without explicit text. */
export const DEFAULT_RESUME_NOTE = 'Tessera probe resume note: prior session context is available through the Tessera probe workspace (ws_dsh_probe).';

export interface ResumeNoteSourceLike {
  readonly kind: string;
  readonly form: 'notice';
  readonly summary: string;
}

/** Structural mirror of the DSH `UserMessage` accepted by `Agent.inject`. */
export interface ResumeUserMessageLike {
  readonly id: string;
  readonly role: 'user';
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>;
  readonly source: ResumeNoteSourceLike;
}

/** Strictly bound text to at most `max` UTF-16 code units (ellipsis included). */
function boundText(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/**
 * Normalize the configured note: trim, fall back to the default when blank,
 * and bound to {@link RESUME_NOTE_MAX_CHARS}.
 */
export function boundResumeNoteText(raw: unknown): string {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  const selected = candidate.length > 0 ? candidate : DEFAULT_RESUME_NOTE;
  return boundText(selected, RESUME_NOTE_MAX_CHARS);
}

/**
 * Build the immutable user-role notice message handed to `Agent.inject`.
 * @param text - already-bounded note text.
 * @returns a frozen structural `UserMessage` with a fresh id and notice source.
 */
export function buildResumeUserMessage(text: string): ResumeUserMessageLike {
  const bounded = boundResumeNoteText(text);
  const summary = boundText(bounded.replace(/\s+/g, ' ').trim(), RESUME_NOTE_SUMMARY_MAX_CHARS);
  const block = Object.freeze({ type: 'text' as const, text: bounded });
  const content = Object.freeze([block]);
  const source = Object.freeze({ kind: RESUME_NOTE_SOURCE_KIND, form: 'notice' as const, summary });
  return Object.freeze({ id: randomUUID(), role: 'user' as const, content, source });
}
