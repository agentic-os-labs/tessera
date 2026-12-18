export type WorkspaceId = string;
export type PrincipalId = string;
export type SessionId = string;
export type ArtifactId = string;
export type CheckpointId = string;
export type ChunkId = string;
export type LedgerEntryId = string;
export type ChangeId = string;

/** Opaque string identity used in every durable record. */
export interface IdGenerator {
  newId(prefix: string): string;
}

/** Explicit time source; keeps the core deterministic in tests. */
export interface Clock {
  now(): string;
}

export function randomId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID()}`;
}

export const systemClock: Clock = {
  now: () => new Date().toISOString(),
};

export const randomIds: IdGenerator = {
  newId: randomId,
};
