import {
  INDEX_CONTRACT,
  buildWeightedTermFrequencies,
  computeBm25Score,
  isDocumentVisibleToScope,
  normalizeIndexDocument,
  tokenizeIndexText,
  type IndexCountFilter,
  type IndexDocument,
  type IndexDriver,
  type IndexSearchHit,
  type IndexSearchQuery,
} from '@neusym/contract-index';
import type { DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const MEMORY_INDEX_MANIFEST: DriverManifest = driverJson as DriverManifest;

const DEFAULT_SEARCH_LIMIT = 20;

interface IndexedEntry {
  readonly doc: IndexDocument;
  readonly termFreqs: ReadonlyMap<string, number>;
  readonly docLength: number;
}

export function createMemoryIndexDriver(): IndexDriver {
  const byTenant = new Map<string, Map<string, IndexedEntry>>();

  const tenantMap = (tenantId: string): Map<string, IndexedEntry> => {
    let map = byTenant.get(tenantId);
    if (!map) {
      map = new Map();
      byTenant.set(tenantId, map);
    }
    return map;
  };

  return {
    async upsert(docs: readonly IndexDocument[]): Promise<number> {
      let count = 0;
      for (const raw of docs) {
        const doc = normalizeIndexDocument(raw);
        const { termFreqs, docLength } = buildWeightedTermFrequencies(doc.title, doc.text);
        tenantMap(doc.tenantId).set(doc.id, { doc, termFreqs, docLength });
        count++;
      }
      return count;
    },

    async delete(tenantId: string, ids: readonly string[]): Promise<number> {
      const map = byTenant.get(tenantId);
      if (!map) return 0;
      let removed = 0;
      for (const id of ids) {
        if (map.delete(id)) removed++;
      }
      return removed;
    },

    async deleteBySource(tenantId: string, sourceId: string): Promise<number> {
      const map = byTenant.get(tenantId);
      if (!map) return 0;
      let removed = 0;
      for (const [id, entry] of map.entries()) {
        if (entry.doc.sourceId === sourceId) {
          map.delete(id);
          removed++;
        }
      }
      return removed;
    },

    async get(tenantId: string, id: string): Promise<IndexDocument | undefined> {
      const entry = byTenant.get(tenantId)?.get(id);
      return entry ? normalizeIndexDocument(entry.doc) : undefined;
    },

    async search(query: IndexSearchQuery): Promise<readonly IndexSearchHit[]> {
      if (query.scope?.revoked === true) return [];
      const limit = query.limit ?? DEFAULT_SEARCH_LIMIT;
      if (limit <= 0) return [];
      const queryTerms = [...new Set(tokenizeIndexText(query.query))];
      if (queryTerms.length === 0) return [];

      const map = byTenant.get(query.tenantId);
      if (!map || map.size === 0) return [];

      // review #41: corpus statistics cover only what this caller may see, so a score never
      // reflects (and leaks) the terms of documents hidden from it.
      const visible = [...map.values()].filter((entry) => isDocumentVisibleToScope(entry.doc, query.scope));
      if (visible.length === 0) return [];
      const docCount = visible.length;
      let totalLength = 0;
      const termDocFreqs = new Map<string, number>();
      for (const term of queryTerms) termDocFreqs.set(term, 0);

      for (const entry of visible) {
        totalLength += entry.docLength;
        for (const term of queryTerms) {
          if (entry.termFreqs.has(term)) {
            termDocFreqs.set(term, (termDocFreqs.get(term) ?? 0) + 1);
          }
        }
      }

      const avgDocLength = totalLength / docCount;
      const kindsFilter = query.kinds ? new Set(query.kinds) : undefined;
      const sourcesFilter = query.sourceIds ? new Set(query.sourceIds) : undefined;
      const hits: IndexSearchHit[] = [];

      for (const entry of visible) {
        const { doc } = entry;
        if (kindsFilter && !kindsFilter.has(doc.kind)) continue;
        if (sourcesFilter && (!doc.sourceId || !sourcesFilter.has(doc.sourceId))) continue;

        const score = computeBm25Score({
          queryTerms,
          docTermFreqs: entry.termFreqs,
          docLength: entry.docLength,
          docCount,
          avgDocLength,
          termDocFreqs,
        });
        if (score > 0) {
          hits.push({ ...normalizeIndexDocument(doc), score });
        }
      }

      hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return hits.slice(0, limit);
    },

    async count(tenantId: string, filter?: IndexCountFilter): Promise<number> {
      const map = byTenant.get(tenantId);
      if (!map) return 0;
      const kindsFilter = filter?.kinds ? new Set(filter.kinds) : undefined;
      let total = 0;
      for (const { doc } of map.values()) {
        if (kindsFilter && !kindsFilter.has(doc.kind)) continue;
        if (filter?.sourceId !== undefined && doc.sourceId !== filter.sourceId) continue;
        total++;
      }
      return total;
    },

    async close(): Promise<void> {
      byTenant.clear();
    },
  };
}

export const memoryIndexDriver: DriverDefinition<IndexDriver> = {
  manifest: MEMORY_INDEX_MANIFEST,
  contract: INDEX_CONTRACT,
  create() {
    return createMemoryIndexDriver();
  },
};

export default memoryIndexDriver;
