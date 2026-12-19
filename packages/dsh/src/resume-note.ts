/**
 * Bounded resume-note construction for DSH's `Agent.inject`.
 *
 * DSH 0.3.0-rc.4 defines `Agent.inject(message: UserMessage): void` with
 * `UserMessage = { id, role: 'user', content, source }`; producer source kinds
 * are merge-extensible. Plan mode is the shipped precedent for a notice
 * (`source: { kind, form: 'notice', summary }`). This module builds the same
 * structural shape locally and freezes it, so the self-contained bundle gains
 * no `@deepseek-ai/*` build dependency.
 *
 * The note is derived from the session's latest checkpoint (D8/D9):
 * `goal → next-step → decision → fact → open-question`, each item bounded,
 * the whole note bounded by `resumeNoteMaxChars` (default 2000). Evidence refs
 * stay out of the note (they are available through `ctx_resume load`).
 */
import { randomUUID } from 'node:crypto';
import type { Checkpoint, CheckpointItem, CheckpointItemKind } from '@agenticos/tessera-core';
import { DEFAULT_RESUME_NOTE_PREAMBLE } from './config.js';
import { boundInline, boundText } from './text.js';
import type { ResumeUserMessageLike } from './types.js';

/** Producer source kind declared for notice messages this adapter injects. */
export const RESUME_NOTE_SOURCE_KIND = 'tessera-dsh';
/** One-line summary bound (`CONTEXT_SUMMARY_MAX_CHARS` in DSH is 120). */
export const RESUME_NOTE_SUMMARY_MAX_CHARS = 120;
/** Per-item text bound inside the note. */
export const RESUME_NOTE_ITEM_MAX_CHARS = 240;
/** Maximum title characters shown in the note header. */
export const RESUME_NOTE_TITLE_MAX_CHARS = 120;

export const RESUME_NOTE_TAIL_FULL = 'Recover the full checkpoint with ctx_resume load or search captured results with ctx_search.';
export const RESUME_NOTE_TAIL_TRUNCATED = '(truncated; call ctx_resume load for the full checkpoint)';
export const RESUME_NOTE_TAIL_COMPACT = 'Full checkpoint: call ctx_resume load.';

/** Section priority for the bounded note; within a kind, checkpoint order is preserved. */
export const RESUME_NOTE_SECTIONS: ReadonlyArray<{ readonly kind: CheckpointItemKind; readonly label: string }> = [
  { kind: 'goal', label: 'Goal' },
  { kind: 'next-step', label: 'Next steps' },
  { kind: 'decision', label: 'Decisions' },
  { kind: 'fact', label: 'Verified facts' },
  { kind: 'open-question', label: 'Open questions' },
];

export interface ResumeNoteOptions {
  /** Whole-note bound in UTF-16 code units (config `resumeNoteMaxChars`, 200–4000). */
  readonly maxChars: number;
  /** Optional preamble override; blank/null uses the built-in first line. */
  readonly preamble?: string | null;
  /** Per-item bound (default {@link RESUME_NOTE_ITEM_MAX_CHARS}). */
  readonly itemMaxChars?: number;
}

export interface ResumeNoteBuild {
  readonly text: string;
  readonly truncated: boolean;
  readonly omittedItems: number;
  readonly includedItems: number;
  readonly totalItems: number;
  readonly chars: number;
}

interface ItemLine {
  readonly fullText: string;
  readonly line: string;
  readonly itemTruncated: boolean;
}

function sectionItemLines(items: readonly CheckpointItem[], kind: CheckpointItemKind, itemMax: number): ItemLine[] {
  return items
    .filter((item) => item.kind === kind)
    .map((item) => {
      const fullText = typeof item.text === 'string' ? item.text : '';
      const bounded = boundText(fullText, itemMax);
      return {
        fullText,
        line: `- ${bounded}`,
        itemTruncated: bounded.length < fullText.length,
      };
    });
}

function headerFor(checkpoint: Checkpoint, preamble: string): string {
  const title = typeof checkpoint.title === 'string' && checkpoint.title.trim().length > 0
    ? `, title: ${boundInline(checkpoint.title, RESUME_NOTE_TITLE_MAX_CHARS)}`
    : '';
  return `${preamble}\ncheckpoint ${checkpoint.id} rev ${checkpoint.revision}, updated ${checkpoint.updatedAt}${title}`;
}

/**
 * Build the bounded note text for one checkpoint. Total length never exceeds
 * `options.maxChars`; item lines never exceed `itemMaxChars` (ellipsis included).
 * `truncated` is true only when checkpoint content was cut or omitted.
 */
export function buildResumeNote(checkpoint: Checkpoint, options: ResumeNoteOptions): ResumeNoteBuild {
  const maxChars = Math.max(1, Math.trunc(options.maxChars));
  const itemMax = Math.max(16, Math.trunc(options.itemMaxChars ?? RESUME_NOTE_ITEM_MAX_CHARS));
  const items = Array.isArray(checkpoint.items) ? checkpoint.items : [];
  const preambleRaw = typeof options.preamble === 'string' ? options.preamble.trim() : '';
  const preamble = boundText(preambleRaw.length > 0 ? preambleRaw : DEFAULT_RESUME_NOTE_PREAMBLE, 200);
  const header = headerFor(checkpoint, preamble);
  const tailFull = `\n${RESUME_NOTE_TAIL_FULL}`;
  const tailTrunc = `\n${RESUME_NOTE_TAIL_TRUNCATED}`;
  const tailCompact = `\n${RESUME_NOTE_TAIL_COMPACT}`;

  const sections: Array<{ label: string; lines: ItemLine[] }> = [];
  let totalItems = 0;
  let anyItemTruncated = false;
  for (const section of RESUME_NOTE_SECTIONS) {
    const lines = sectionItemLines(items, section.kind, itemMax);
    if (lines.length === 0) continue;
    totalItems += lines.length;
    if (lines.some((line) => line.itemTruncated)) anyItemTruncated = true;
    sections.push({ label: section.label, lines });
  }

  // Fast path: the whole note (bounded items + full tail) fits without cutting content.
  const fullBody: string[] = [];
  for (const section of sections) {
    fullBody.push(`${section.label}:`);
    for (const line of section.lines) fullBody.push(line.line);
  }
  if (totalItems === 0) fullBody.push('(checkpoint has no items)');
  const fullNote = `${header}\n${fullBody.join('\n')}${tailFull}`;
  if (!anyItemTruncated && fullNote.length <= maxChars) {
    return {
      text: fullNote,
      truncated: false,
      omittedItems: 0,
      includedItems: totalItems,
      totalItems,
      chars: fullNote.length,
    };
  }

  // Bounded path: reserve the truncated footer, fit the header, add sections/items greedily.
  let headerText = header;
  if (headerText.length + tailTrunc.length > maxChars) {
    headerText = boundText(headerText, Math.max(0, maxChars - tailTrunc.length));
  }
  let current = headerText;
  let includedItems = 0;
  let itemWasCut = anyItemTruncated;
  let stopped = false;

  if (totalItems === 0) {
    const emptyLine = '(checkpoint has no items)';
    if (current.length + 1 + emptyLine.length + tailTrunc.length <= maxChars) {
      current = `${current}\n${emptyLine}`;
    }
  } else {
    for (const section of sections) {
      if (stopped) break;
      const headerLine = `${section.label}:`;
      if (current.length + 1 + headerLine.length + tailTrunc.length > maxChars) {
        stopped = true;
        break;
      }
      const beforeSection = current;
      current = `${current}\n${headerLine}`;
      let sectionHasItem = false;
      for (const entry of section.lines) {
        if (current.length + 1 + entry.line.length + tailTrunc.length <= maxChars) {
          current = `${current}\n${entry.line}`;
          includedItems += 1;
          sectionHasItem = true;
          continue;
        }
        // Boundary item: keep as much of its text as fits, then stop adding items.
        const remaining = maxChars - tailTrunc.length - current.length - 1 - 2; // newline + "- "
        if (remaining >= 8) {
          const cut = boundText(entry.fullText, remaining);
          if (cut.length > 0) {
            current = `${current}\n- ${cut}`;
            includedItems += 1;
            sectionHasItem = true;
            itemWasCut = true;
          }
        }
        stopped = true;
        break;
      }
      if (!sectionHasItem) {
        // A heading with no items is noise; drop it and stop.
        current = beforeSection;
        stopped = true;
        break;
      }
    }
  }

  const omittedItems = Math.max(0, totalItems - includedItems);
  const truncated = omittedItems > 0 || itemWasCut;
  let tail: string;
  if (truncated) {
    tail = tailTrunc;
  } else if (current.length + tailFull.length <= maxChars) {
    tail = tailFull;
  } else {
    tail = tailCompact;
  }
  let text = `${current}${tail}`;
  if (text.length > maxChars) text = boundText(text, maxChars);
  return {
    text,
    truncated,
    omittedItems,
    includedItems,
    totalItems,
    chars: text.length,
  };
}

/** One-line bounded summary for the message source (`CONTEXT_SUMMARY_MAX_CHARS` = 120). */
export function resumeNoteSummary(note: string): string {
  return boundText(note.replace(/\s+/g, ' ').trim(), RESUME_NOTE_SUMMARY_MAX_CHARS);
}

/**
 * Build the frozen user-role notice message handed to `Agent.inject`.
 * The source kind is `tessera-dsh`.
 */
export function buildResumeMessage(note: string): ResumeUserMessageLike {
  const text = boundText(note, 4000);
  const block = Object.freeze({ type: 'text' as const, text });
  const content = Object.freeze([block]);
  const source = Object.freeze({
    kind: RESUME_NOTE_SOURCE_KIND,
    form: 'notice' as const,
    summary: resumeNoteSummary(text),
  });
  return Object.freeze({ id: randomUUID(), role: 'user' as const, content, source });
}
