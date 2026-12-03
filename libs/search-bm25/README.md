# @neusym/lib-search-bm25

BM25 full-text ranking for the `search-index@1` drivers, and for kits that need to match query words the same way the index does.

| Export | What it does |
|---|---|
| `tokenizeSearchIndexText(text)` | Lower-cases the text and splits it into runs of Unicode letters and digits. Every driver tokenizes documents and queries with it, so a word matches the same way everywhere. |
| `buildWeightedTermFrequencies(title, text)` | Term counts and document length, with each title word counted twice. |
| `computeBm25Score({ queryTerms, docTermFreqs, docLength, docCount, avgDocLength, termDocFreqs })` | The BM25 score of one document (k1 = 1.2, b = 0.75, Lucene's positive IDF). |

The `search-index@1` contract (`@neusym/contract-search-index`) keeps the port, the document and query types, the scope filter (`isDocumentVisibleToScope`, `resolveSearchIndexScopeFilter`), document normalization and the contract suite. This package is the ranking the in-memory and local full-text drivers compute and the tokenizer every driver shares.

## Rules

This is a `libs/*` package (see [ARCHITECTURE.md](../../ARCHITECTURE.md)). It has no dependencies, does no I/O and reads no clock or randomness.
