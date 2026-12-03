/**
 * BM25 full-text ranking shared by the `search-index@1` drivers (memory, local-fts, postgres) and
 * the kits that match query words the same way: one Unicode word tokenizer, title-weighted term
 * frequencies, and the BM25 score (Lucene's positive IDF). Pure functions: no I/O, no clock.
 */
const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const TITLE_TERM_WEIGHT = 2;

/** Deterministic Unicode word tokenizer used across in-memory and local SQLite FTS drivers. */
export function tokenizeSearchIndexText(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  return text.toLowerCase().match(TOKEN_RE) ?? [];
}

/** Computes weighted term frequencies and document length (title terms receive weight 2). */
export function buildWeightedTermFrequencies(title: string | undefined, text: string): {
  readonly termFreqs: ReadonlyMap<string, number>;
  readonly docLength: number;
} {
  const titleTokens = tokenizeSearchIndexText(title ?? '');
  const bodyTokens = tokenizeSearchIndexText(text);
  const counts = new Map<string, number>();

  for (const t of titleTokens) {
    counts.set(t, (counts.get(t) ?? 0) + TITLE_TERM_WEIGHT);
  }
  for (const t of bodyTokens) {
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }

  return {
    termFreqs: counts,
    docLength: titleTokens.length * TITLE_TERM_WEIGHT + bodyTokens.length,
  };
}

/** Deterministic BM25 score across unique query terms (Lucene positive IDF variant). */
export function computeBm25Score(params: {
  readonly queryTerms: readonly string[];
  readonly docTermFreqs: ReadonlyMap<string, number>;
  readonly docLength: number;
  readonly docCount: number;
  readonly avgDocLength: number;
  readonly termDocFreqs: ReadonlyMap<string, number>;
}): number {
  const { queryTerms, docTermFreqs, docLength, docCount, avgDocLength, termDocFreqs } = params;
  if (docCount <= 0 || queryTerms.length === 0) return 0;
  const safeAvgDl = Math.max(1, avgDocLength);
  const norm = 1 - BM25_B + BM25_B * (Math.max(0, docLength) / safeAvgDl);
  let score = 0;

  for (const term of queryTerms) {
    const tf = docTermFreqs.get(term) ?? 0;
    if (tf <= 0) continue;
    const df = Math.max(1, termDocFreqs.get(term) ?? 1);
    const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
    score += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm));
  }
  return score;
}
