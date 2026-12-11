import {
  CODE_HARNESS_SCOPE_FORBIDDEN,
  HARNESS_REFINEMENT_GET_TOOL,
  HARNESS_REFINEMENT_LIST_TOOL,
  HARNESS_REFINEMENT_PROPOSE_NOTE_TOOL,
  HARNESS_REFINEMENT_STATUS_TOOL,
  HARNESS_REFINEMENT_REFINE_TOOL,
  HARNESS_REFINEMENT_ROLLBACK_SESSION_TOOL,
  HARNESS_LAYER_KINDS,
  type HarnessRefinementPort,
  type HarnessLayerKind,
  type RefinementScope,
} from '@neusym/contract-harness-refinement';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { RuntimeContext } from '@neusym/sdk';
import { codedError } from './store.js';
import type { HarnessRefinementRuntime } from './types.js';

/**
 * Enforces session confinement for agent tool calls: when a run is executing inside `ctx.sessionId`,
 * it may only read or mutate overlays and session refinements belonging to its own session.
 */
function resolveScopedSessionId(ctx: RuntimeContext, requestedSessionId: unknown): string | undefined {
  const req =
    typeof requestedSessionId === 'string' && requestedSessionId.trim().length > 0
      ? requestedSessionId.trim()
      : undefined;
  if (ctx.sessionId !== undefined) {
    if (req !== undefined && req !== ctx.sessionId) {
      throw codedError(
        CODE_HARNESS_SCOPE_FORBIDDEN,
        `Session "${ctx.sessionId}" cannot access or modify session "${req}".`
      );
    }
    return ctx.sessionId;
  }
  return req;
}

export function registerHarnessRefinementTools(
  rt: HarnessRefinementRuntime,
  port: HarnessRefinementPort
): void {
  const tools = rt.handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools) return;

  tools.registerTool({
    name: HARNESS_REFINEMENT_LIST_TOOL,
    description: 'List harness components across prompt notes, agent defs, skills, memory, constraints, rules, and model routes.',
    effect: 'read',
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        layer: { type: 'string', enum: [...HARNESS_LAYER_KINDS] },
        sessionId: { type: 'string', minLength: 1 },
        activeOnly: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
    async execute(args, { ctx }) {
      const sessionId = resolveScopedSessionId(ctx, args.sessionId);
      const items = await port.listComponents(ctx, {
        ...(typeof args.layer === 'string' ? { layer: args.layer as HarnessLayerKind } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(typeof args.activeOnly === 'boolean' ? { activeOnly: args.activeOnly } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
      return { data: { items, count: items.length }, untrusted: true };
    },
  });

  tools.registerTool({
    name: HARNESS_REFINEMENT_GET_TOOL,
    description: 'Inspect one harness component by layer and id.',
    effect: 'read',
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['layer', 'id'],
      properties: {
        layer: { type: 'string', enum: [...HARNESS_LAYER_KINDS] },
        id: { type: 'string', minLength: 1 },
      },
    },
    async execute(args, { ctx }) {
      const detail = await port.getComponent(ctx, args.layer as HarnessLayerKind, String(args.id));
      if (detail && detail.scope === 'session' && ctx.sessionId !== undefined && detail.sessionId !== ctx.sessionId) {
        return { data: { found: false, component: null }, untrusted: true };
      }
      return { data: { found: detail !== undefined, component: detail ?? null }, untrusted: true };
    },
  });

  tools.registerTool({
    name: HARNESS_REFINEMENT_STATUS_TOOL,
    description: 'Inspect one harness-refinement refinement record or list recent refinements.',
    effect: 'read',
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refinementId: { type: 'string', minLength: 1 },
        sessionId: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
    async execute(args, { ctx }) {
      if (typeof args.refinementId === 'string') {
        const record = await port.getRefinement(ctx, args.refinementId);
        if (record && record.scope === 'session' && ctx.sessionId !== undefined && record.sessionId !== ctx.sessionId) {
          return { data: { found: false, refinement: null }, untrusted: true };
        }
        return { data: { found: record !== undefined, refinement: record ?? null }, untrusted: true };
      }
      const sessionId = resolveScopedSessionId(ctx, args.sessionId);
      const records = await port.listRefinements(ctx, {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
      return { data: { refinements: records, count: records.length }, untrusted: true };
    },
  });

  // Mutating tools MUST use effect: 'draft' (never 'read').
  tools.registerTool({
    name: HARNESS_REFINEMENT_PROPOSE_NOTE_TOOL,
    description: 'Upsert a versioned, TTL-bounded, tainted-only session prompt note.',
    effect: 'draft',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['key', 'title', 'content'],
      properties: {
        sessionId: { type: 'string', minLength: 1 },
        key: { type: 'string', minLength: 1 },
        title: { type: 'string', minLength: 1 },
        content: { type: 'string', minLength: 1 },
        ttlMs: { type: 'integer', minimum: 1000 },
      },
    },
    async execute(args, { ctx }) {
      const sessionId = resolveScopedSessionId(ctx, args.sessionId);
      const note = await port.upsertPromptNote(ctx, {
        ...(sessionId !== undefined ? { sessionId } : {}),
        key: String(args.key),
        title: String(args.title),
        content: String(args.content),
        ...(typeof args.ttlMs === 'number' ? { ttlMs: args.ttlMs } : {}),
      });
      return { data: { note }, untrusted: true };
    },
  });

  tools.registerTool({
    name: HARNESS_REFINEMENT_REFINE_TOOL,
    description: 'Queue a governed background refinement job for a session overlay or global gated proposal.',
    effect: 'draft',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scope'],
      properties: {
        scope: { type: 'string', enum: ['session', 'global'] },
        sessionId: { type: 'string', minLength: 1 },
        targetLayer: { type: 'string', enum: [...HARNESS_LAYER_KINDS] },
        targetKey: { type: 'string', minLength: 1 },
        agentDefName: { type: 'string', minLength: 1 },
        runIds: { type: 'array' },
        defectIds: { type: 'array' },
        reason: { type: 'string', minLength: 1 },
      },
    },
    async execute(args, { ctx }) {
      const scope = args.scope as RefinementScope;
      const sessionId = scope === 'session' ? resolveScopedSessionId(ctx, args.sessionId) : undefined;
      const refinement = await port.requestRefinement(ctx, {
        scope,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(typeof args.targetLayer === 'string' ? { targetLayer: args.targetLayer as HarnessLayerKind } : {}),
        ...(typeof args.targetKey === 'string' ? { targetKey: args.targetKey } : {}),
        ...(typeof args.agentDefName === 'string' ? { agentDefName: args.agentDefName } : {}),
        ...(Array.isArray(args.runIds) ? { runIds: args.runIds.map(String) } : {}),
        ...(Array.isArray(args.defectIds) ? { defectIds: args.defectIds.map(String) } : {}),
        ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
        triggerKind: 'manual',
      });
      return { data: { refinement }, untrusted: true };
    },
  });

  tools.registerTool({
    name: HARNESS_REFINEMENT_ROLLBACK_SESSION_TOOL,
    description: 'Roll back a session-scoped harness-refinement refinement by refinementId.',
    effect: 'draft',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['refinementId', 'reason'],
      properties: {
        refinementId: { type: 'string', minLength: 1 },
        reason: { type: 'string', minLength: 1 },
      },
    },
    async execute(args, { ctx }) {
      const refinementId = String(args.refinementId);
      if (ctx.sessionId !== undefined) {
        const existing = await port.getRefinement(ctx, refinementId);
        if (existing && existing.scope === 'session' && existing.sessionId !== ctx.sessionId) {
          throw codedError(
            CODE_HARNESS_SCOPE_FORBIDDEN,
            `Session "${ctx.sessionId}" cannot roll back refinement "${refinementId}" belonging to session "${existing.sessionId ?? ''}".`
          );
        }
      }
      const reverted = await port.rollbackSessionRefinement(ctx, {
        refinementId,
        reason: String(args.reason),
      });
      return { data: { refinement: reverted }, untrusted: true };
    },
  });
}
