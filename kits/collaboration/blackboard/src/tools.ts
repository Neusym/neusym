import {
  BLACKBOARD_ACQUIRE_TOOL,
  BLACKBOARD_CONTRACT_LIST_TOOL,
  BLACKBOARD_CONTRACT_PUBLISH_TOOL,
  BLACKBOARD_LIST_TOOL,
  BLACKBOARD_NOTE_LIST_TOOL,
  BLACKBOARD_NOTE_PUT_TOOL,
  BLACKBOARD_RELEASE_TOOL,
  CODE_DEADLOCK_YIELD,
  CODE_INVALID_LEASE_PATH,
  type BlackboardNoteKind,
  type BlackboardPort,
  type LeaseMode,
} from '@neusym/contract-blackboard';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { MAX_LIST_LIMIT, MIN_LEASE_TTL_MS } from './constants.js';
import { codedError } from './helpers.js';
import type { BlackboardRuntime } from './types.js';

export async function registerBlackboardTools(rt: BlackboardRuntime, blackboardPort: BlackboardPort): Promise<void> {
  const { handles, maxLeaseTtlMs } = rt;
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools) return;

  if (!tools.getTool(BLACKBOARD_ACQUIRE_TOOL)) {
    tools.registerTool({
      name: BLACKBOARD_ACQUIRE_TOOL,
      description: 'Acquire or extend a path or symbol lease on a resource scope.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        required: ['resourceScope', 'paths'],
        additionalProperties: false,
        properties: {
          resourceScope: { type: 'string', minLength: 1 },
          paths: { type: 'array' },
          mode: { type: 'string', enum: ['exclusive', 'shared-read', 'symbol-write'] },
          ttlMs: { type: 'integer', minimum: MIN_LEASE_TTL_MS, maximum: maxLeaseTtlMs },
        },
      },
      async execute(args, env) {
        if ((env.ctx.mode ?? 'live') !== 'live') {
          return {
            untrusted: false,
            data: { status: 'skipped', reason: 'Lease acquisition is skipped outside live mode.' },
          };
        }
        const rawPaths = args.paths;
        if (!Array.isArray(rawPaths) || rawPaths.length === 0 || !rawPaths.every((p) => typeof p === 'string')) {
          throw codedError(CODE_INVALID_LEASE_PATH, 'paths must be a non-empty array of strings.');
        }
        const res = await blackboardPort.acquireLease(env.ctx, {
          resourceScope: args.resourceScope as string,
          paths: rawPaths as string[],
          ...(args.mode !== undefined ? { mode: args.mode as LeaseMode } : {}),
          ...(typeof args.ttlMs === 'number' ? { ttlMs: args.ttlMs } : {}),
        });
        return {
          untrusted: false,
          data: res.ok
            ? { ok: true, lease: res.lease }
            : {
                ok: false,
                code: res.code,
                conflictsWith: res.conflictsWith,
                ...(res.frozenContractKeys !== undefined ? { frozenContractKeys: res.frozenContractKeys } : {}),
                // A deadlock is not an ordinary wait: this run is the one that must give way, or
                // every run in the cycle waits until a lease expires.
                ...(res.code === CODE_DEADLOCK_YIELD
                  ? {
                      ...(res.deadlockCycleRunIds !== undefined ? { deadlockCycleRunIds: res.deadlockCycleRunIds } : {}),
                      reason:
                        'Deadlock: this run is the youngest in a wait-for cycle. Release the leases it holds (blackboard.release), then acquire them again; waiting will not help.',
                    }
                  : {}),
              },
        };
      },
    });
  }

  if (!tools.getTool(BLACKBOARD_RELEASE_TOOL)) {
    tools.registerTool({
      name: BLACKBOARD_RELEASE_TOOL,
      description: 'Release a path lease held by the current run.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        required: ['leaseId'],
        additionalProperties: false,
        properties: {
          leaseId: { type: 'string', minLength: 1 },
        },
      },
      async execute(args, env) {
        if ((env.ctx.mode ?? 'live') !== 'live') {
          return {
            untrusted: false,
            data: { status: 'skipped', reason: 'Lease release is skipped outside live mode.' },
          };
        }
        const released = await blackboardPort.releaseLease(env.ctx, args.leaseId as string);
        return {
          untrusted: false,
          data: { released, leaseId: args.leaseId as string },
        };
      },
    });
  }

  if (!tools.getTool(BLACKBOARD_LIST_TOOL)) {
    tools.registerTool({
      name: BLACKBOARD_LIST_TOOL,
      description: 'List active path leases by scope or task.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          resourceScope: { type: 'string', minLength: 1 },
          holderTaskId: { type: 'string', minLength: 1 },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
        },
      },
      async execute(args, env) {
        const leases = await blackboardPort.listLeases(env.ctx, {
          ...(typeof args.resourceScope === 'string' ? { resourceScope: args.resourceScope } : {}),
          ...(typeof args.holderTaskId === 'string' ? { holderTaskId: args.holderTaskId } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        });
        return {
          untrusted: false,
          data: { leases },
        };
      },
    });
  }

  if (!tools.getTool(BLACKBOARD_CONTRACT_PUBLISH_TOOL)) {
    tools.registerTool({
      name: BLACKBOARD_CONTRACT_PUBLISH_TOOL,
      description: 'Publish or revise a shared interface contract on a blackboard scope.',
      effect: 'draft',
      inputSchema: {
        type: 'object',
        required: ['resourceScope', 'contractKey', 'boundPaths', 'summary', 'schemaOrSignature'],
        additionalProperties: false,
        properties: {
          resourceScope: { type: 'string', minLength: 1 },
          contractKey: { type: 'string', minLength: 1 },
          boundPaths: { type: 'array' },
          summary: { type: 'string', minLength: 1 },
          schemaOrSignature: { type: 'object' },
          freeze: { type: 'boolean' },
          allowRevision: { type: 'boolean' },
        },
      },
      async execute(args, env) {
        const boundPaths = args.boundPaths;
        if (!Array.isArray(boundPaths) || boundPaths.length === 0 || !boundPaths.every((p) => typeof p === 'string')) {
          throw codedError(CODE_INVALID_LEASE_PATH, 'boundPaths must be a non-empty array of strings.');
        }
        const contract = await blackboardPort.publishContract(env.ctx, {
          resourceScope: args.resourceScope as string,
          contractKey: args.contractKey as string,
          boundPaths: boundPaths as string[],
          summary: args.summary as string,
          schemaOrSignature: args.schemaOrSignature as Readonly<Record<string, unknown>>,
          ...(typeof args.freeze === 'boolean' ? { freeze: args.freeze } : {}),
          ...(typeof args.allowRevision === 'boolean' ? { allowRevision: args.allowRevision } : {}),
          // `system` only when the workspace asks for it (`contractToolAuthor`) and the caller says no
          // model chose the call (a procedure step). A model's call (a harness agent's, a CLI run
          // tool's, one through a bridge) records an agent contract even there.
          authorKind: rt.contractToolAuthor === 'system' && env.modelFree === true ? 'system' : 'agent',
          ...(env.tainted === true ? { tainted: true } : {}),
        });
        return {
          untrusted: true,
          data: { contract },
        };
      },
    });
  }

  if (!tools.getTool(BLACKBOARD_CONTRACT_LIST_TOOL)) {
    tools.registerTool({
      name: BLACKBOARD_CONTRACT_LIST_TOOL,
      description: 'List active interface contracts for a blackboard scope.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          resourceScope: { type: 'string', minLength: 1 },
          contractKey: { type: 'string', minLength: 1 },
          frozenOnly: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
        },
      },
      async execute(args, env) {
        const contracts = await blackboardPort.listContracts(env.ctx, {
          ...(typeof args.resourceScope === 'string' ? { resourceScope: args.resourceScope } : {}),
          ...(typeof args.contractKey === 'string' ? { contractKey: args.contractKey } : {}),
          ...(typeof args.frozenOnly === 'boolean' ? { frozenOnly: args.frozenOnly } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        });
        const allSystemFrozen = contracts.length > 0 && contracts.every((c) => c.authorKind === 'system' && c.frozen);
        return {
          untrusted: !allSystemFrozen,
          data: { contracts },
        };
      },
    });
  }

  if (!tools.getTool(BLACKBOARD_NOTE_PUT_TOOL)) {
    tools.registerTool({
      name: BLACKBOARD_NOTE_PUT_TOOL,
      description: 'Store a bounded shared discovery note on a blackboard scope.',
      effect: 'draft',
      inputSchema: {
        type: 'object',
        required: ['resourceScope', 'key', 'kind', 'data'],
        additionalProperties: false,
        properties: {
          resourceScope: { type: 'string', minLength: 1 },
          key: { type: 'string', minLength: 1 },
          kind: { type: 'string', enum: ['symbol_map', 'constraint', 'interface_spec', 'discovery'] },
          data: { type: 'object' },
          ttlMs: { type: 'integer', minimum: MIN_LEASE_TTL_MS },
        },
      },
      async execute(args, env) {
        const note = await blackboardPort.putNote(env.ctx, {
          resourceScope: args.resourceScope as string,
          key: args.key as string,
          kind: args.kind as BlackboardNoteKind,
          data: args.data as Readonly<Record<string, unknown>>,
          ...(typeof args.ttlMs === 'number' ? { ttlMs: args.ttlMs } : {}),
        });
        return {
          untrusted: true,
          data: { note },
        };
      },
    });
  }

  if (!tools.getTool(BLACKBOARD_NOTE_LIST_TOOL)) {
    tools.registerTool({
      name: BLACKBOARD_NOTE_LIST_TOOL,
      description: 'List shared discovery notes on a blackboard scope.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          resourceScope: { type: 'string', minLength: 1 },
          kind: { type: 'string', enum: ['symbol_map', 'constraint', 'interface_spec', 'discovery'] },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
        },
      },
      async execute(args, env) {
        const notes = await blackboardPort.listNotes(env.ctx, {
          ...(typeof args.resourceScope === 'string' ? { resourceScope: args.resourceScope } : {}),
          ...(typeof args.kind === 'string' ? { kind: args.kind as BlackboardNoteKind } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        });
        return {
          untrusted: true,
          data: { notes },
        };
      },
    });
  }
}
