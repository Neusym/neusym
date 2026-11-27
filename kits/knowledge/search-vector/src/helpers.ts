import type { IndexDocument } from '@nsym/contract-index';

export function embeddingInputFor(doc: Pick<IndexDocument, 'title' | 'text'>): string {
  return doc.title && doc.title.trim().length > 0 ? `${doc.title.trim()}\n${doc.text}` : doc.text;
}
