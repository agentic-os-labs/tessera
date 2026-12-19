/**
 * Pure search helpers shared by the in-memory reference and the SQLite/FTS5 store, so query
 * tokenization, matching semantics and snippet bounds are identical across backends.
 *
 * Semantics: case-insensitive, token-prefix matching. Tokens are runs of Unicode letters,
 * numbers and underscore, lowercased. A query token matches an indexed token that starts
 * with it; multiple query tokens are OR-ed and ranked by the backend (occurrence counts in
 * memory, BM25 in SQLite). FTS operators are treated as literal words, never as syntax.
 */
const SEARCH_TOKEN = /[\p{L}\p{N}_]+/gu;

/** All tokens of a text, lowercased, in order and with repetitions (for occurrence scoring). */
export function tokenizeText(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  return text.toLowerCase().match(SEARCH_TOKEN) ?? [];
}

/** Unique, lowercased query terms in first-occurrence order. Empty for punctuation-only queries. */
export function tokenizeSearchTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const token of tokenizeText(query)) {
    if (seen.has(token)) continue;
    seen.add(token);
    terms.push(token);
  }
  return terms;
}

/**
 * Builds a bounded snippet around the earliest occurrence of any query term. The result is
 * measured in Unicode code points: the payload is at most `maxChars` code points and at most
 * two ellipsis code points are added, so the snippet never exceeds `maxChars + 2` code points.
 */
export function buildSnippet(text: string, terms: readonly string[], maxChars: number): string {
  const safeMax = Math.max(1, Math.floor(Number.isFinite(maxChars) ? maxChars : 400));
  const points = Array.from(text);
  if (points.length <= safeMax) return text;
  const lower = text.toLowerCase();
  let anchor = -1;
  for (const term of terms) {
    if (term.length === 0) continue;
    const index = lower.indexOf(term);
    if (index === -1) continue;
    // Convert the UTF-16 index from the lowercased text to a code point index in the source.
    const codePointIndex = Array.from(text.slice(0, index)).length;
    if (anchor === -1 || codePointIndex < anchor) anchor = codePointIndex;
  }
  const start = Math.max(0, (anchor === -1 ? 0 : anchor) - Math.floor(safeMax / 3));
  const end = Math.min(points.length, start + safeMax);
  return `${start > 0 ? '…' : ''}${points.slice(start, end).join('')}${end < points.length ? '…' : ''}`;
}
