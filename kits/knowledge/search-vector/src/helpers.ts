import type { SearchIndexDocument } from '@neusym/contract-search-index';

export function embeddingInputFor(doc: Pick<SearchIndexDocument, 'title' | 'text'>): string {
  return doc.title && doc.title.trim().length > 0 ? `${doc.title.trim()}\n${doc.text}` : doc.text;
}
