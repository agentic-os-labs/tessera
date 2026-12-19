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
const SEARCH_TOKEN_CHAR = /[\p{L}\p{N}_]/u;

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
  // Anchor on the first token that starts with any query term, scanning tokens in source code
  // point coordinates. This mirrors the token-prefix matching contract (a query term inside a
  // longer token such as 'tar' in 'start' is not a match) and avoids raw lowercased-string index
  // drift when lowercasing changes length (for example 'İ' -> 'i' + combining dot).
  let anchor = -1;
  let tokenStart = -1;
  let token = '';
  const finishToken = (): boolean => {
    if (tokenStart === -1) return false;
    const lowerToken = token.toLowerCase();
    if (terms.some((term) => term.length > 0 && lowerToken.startsWith(term))) {
      anchor = tokenStart;
      return true;
    }
    tokenStart = -1;
    token = '';
    return false;
  };
  for (let index = 0; index < points.length; index += 1) {
    const char = points[index]!;
    if (SEARCH_TOKEN_CHAR.test(char)) {
      if (tokenStart === -1) tokenStart = index;
      token += char;
    } else if (finishToken()) {
      break;
    }
  }
  if (anchor === -1) finishToken();
  const start = Math.max(0, (anchor === -1 ? 0 : anchor) - Math.floor(safeMax / 3));
  const end = Math.min(points.length, start + safeMax);
  return `${start > 0 ? '…' : ''}${points.slice(start, end).join('')}${end < points.length ? '…' : ''}`;
}
