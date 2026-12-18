/**
 * Bounded in-memory observation log with an append-only JSONL mirror.
 * Every write is best-effort: a read-only or missing directory never affects
 * tool execution or agent creation.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorText } from './content.js';

export interface ObservationRecord {
  seq: number;
  at: string;
  pid: number;
  kind: string;
  [key: string]: unknown;
}

export interface ObserverOptions {
  /** Directory that holds the JSONL file. */
  readonly observationDir: string;
  /** File name inside `observationDir`. */
  readonly fileName: string;
  /** In-memory ring capacity; older records are dropped from memory only. */
  readonly maxRecords: number;
}

export class ProbeObserver {
  readonly observationDir: string;
  readonly observationFile: string;
  readonly records: ObservationRecord[] = [];
  private readonly maxRecords: number;
  private sequence = 0;
  private droppedFromMemory = 0;
  private writeFailures = 0;
  private lastWriteFailure: string | undefined;
  private directoryReady = false;

  constructor(options: ObserverOptions) {
    this.observationDir = options.observationDir;
    this.observationFile = join(options.observationDir, options.fileName);
    this.maxRecords = Math.max(1, options.maxRecords);
  }

  /**
   * Append one observation to memory and (best-effort) to the JSONL file.
   * @returns the stored record, or undefined when record construction failed.
   */
  append(kind: string, fields: Record<string, unknown> = {}): ObservationRecord | undefined {
    let record: ObservationRecord;
    try {
      record = {
        seq: ++this.sequence,
        at: new Date().toISOString(),
        pid: process.pid,
        kind,
        ...fields,
      };
    } catch {
      return undefined;
    }
    try {
      this.records.push(record);
      if (this.records.length > this.maxRecords) {
        this.records.shift();
        this.droppedFromMemory += 1;
      }
    } catch {
      // Memory bookkeeping is best-effort too.
    }
    this.writeLine(record);
    return record;
  }

  private writeLine(record: ObservationRecord): void {
    try {
      const line = `${JSON.stringify(record)}\n`;
      if (!this.directoryReady) {
        mkdirSync(this.observationDir, { recursive: true });
        this.directoryReady = true;
      }
      appendFileSync(this.observationFile, line, 'utf8');
      this.lastWriteFailure = undefined;
    } catch (error) {
      this.writeFailures += 1;
      this.lastWriteFailure = errorText(error);
    }
  }

  /** Last `limit` records in memory (optionally after a sequence). */
  recent(limit: number, sinceSeq = 0): ObservationRecord[] {
    const filtered = this.records.filter((record) => record.seq > sinceSeq);
    if (limit <= 0) return [];
    return filtered.slice(-limit);
  }

  /** Number of records currently retained in memory. */
  get total(): number {
    return this.records.length;
  }

  get dropped(): number {
    return this.droppedFromMemory;
  }

  get writeErrors(): number {
    return this.writeFailures;
  }

  get lastWriteError(): string | undefined {
    return this.lastWriteFailure;
  }

  /** Count retained records by `kind`. */
  countByKind(): Array<{ kind: string; count: number }> {
    const counts = new Map<string, number>();
    for (const record of this.records) {
      counts.set(record.kind, (counts.get(record.kind) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([kind, count]) => ({ kind, count }))
      .sort((left, right) => left.kind.localeCompare(right.kind));
  }

  /** Line count and size of the persisted JSONL file; never throws. */
  fileStatus(): { exists: boolean; lines: number; error?: string } {
    try {
      const content = readFileSync(this.observationFile, 'utf8');
      const lines = content.length === 0 ? 0 : content.split('\n').filter((line) => line.length > 0).length;
      return { exists: true, lines };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'ENOENT') return { exists: false, lines: 0 };
      return { exists: false, lines: 0, error: errorText(error) };
    }
  }
}
