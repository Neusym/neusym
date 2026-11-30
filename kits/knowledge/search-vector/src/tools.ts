import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { resolveScope, syncFromIndexByIds } from './indexing.js';
import { executeVectorSearch } from './search.js';
import type { SearchVectorRuntime } from './types.js';

export function registerSearchVectorTools(rt: SearchVectorRuntime): void {
  const { handles } = rt;
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools) return;

  if (!tools.getTool('search_vector.query')) {
    tools.registerTool({
      name: 'search_vector.query',
      description:
        'Run semantic cosine-similarity vector search over indexed documents with Z11-Z12 scope enforcement.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        required: ['query'],
        additionalProperties: false,
        properties: {
          query: { type: 'string', minLength: 1 },
          limit: { type: 'integer', minimum: 1 },
          kinds: { type: 'array' },
          sourceIds: { type: 'array' },
          callerScopes: { type: 'array' },
        },
      },
      async execute(args, env) {
        const hits = await executeVectorSearch(rt, env.ctx, {
          query: args.query as string,
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          ...(Array.isArray(args.kinds) ? { kinds: args.kinds as readonly string[] } : {}),
          ...(Array.isArray(args.sourceIds) ? { sourceIds: args.sourceIds as readonly string[] } : {}),
          ...(Array.isArray(args.callerScopes)
            ? { callerScopes: args.callerScopes as readonly string[] }
            : {}),
        });
        // Hits carry ingested document text: the gateway must taint the run that reads them, as the
        // context collector does for the same documents.
        return { untrusted: true, data: { hits } };
      },
    });
  }

  if (!tools.getTool('search_vector.sync')) {
    tools.registerTool({
      name: 'search_vector.sync',
      description: 'Embed and synchronize visible search-index@1 document ids into vector_embeddings.',
      effect: 'draft',
      inputSchema: {
        type: 'object',
        required: ['docIds'],
        additionalProperties: false,
        properties: {
          docIds: { type: 'array' },
        },
      },
      async execute(args, env) {
        const scopeFilter = await resolveScope(rt, env.ctx);
        if (scopeFilter?.revoked) return { untrusted: false, data: { indexed: 0 } };
        const indexed = await syncFromIndexByIds(
          rt,
          env.ctx,
          args.docIds as readonly string[],
          scopeFilter
        );
        return { untrusted: false, data: { indexed } };
      },
    });
  }
}
