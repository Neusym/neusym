import { BUDGET_CONTRACT, BUDGET_PORT, budgetScopeFor, type BudgetPort } from '@nsym/contract-budget';
import {
  DELEGATION_CONTRACT,
  DELEGATION_DELEGATE_TOOL,
  DELEGATION_POINTS,
  DELEGATION_PORT,
  DELEGATION_SIGNAL_KIND,
  DISPUTE_SIGNAL_KIND,
  POINT_DELEGATION_SPAWN,
  type DelegationPort,
  type DelegationPosition,
  type DelegationRecord,
  type DelegationSpawnInput,
  type DelegationStatus,
  type DisputeRecord,
  type DisputeStatus,
  type RaiseDisputeInput,
  type ResolveDisputeInput,
  type SpawnDelegationInput,
  type SpawnDelegationResult,
} from '@nsym/contract-delegation';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  isTerminalTaskStatus,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TasksPort,
} from '@nsym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import { StoreError, type KitDefinition, type KitManifest, type RuntimeContext } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const DELEGATION_KIT: KitManifest = kitJson as KitManifest;

const DELEGATIONS_COLLECTION = 'delegation_records' as const;
const DISPUTES_COLLECTION = 'delegation_disputes' as const;
const MAX_CAS_RETRIES = 6;
const SIGNAL_WAITING = 'waiting' as const;

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function requireNonEmptyString(value: unknown, field: string, code = 'INVALID_DELEGATION_INPUT'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw codedError(code, `Field "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

export const delegationKit: KitDefinition = {
  manifest: DELEGATION_KIT,
  contracts: {
    ports: [DELEGATION_CONTRACT, TASKS_CONTRACT, BUDGET_CONTRACT, TOOLS_CONTRACT],
    points: DELEGATION_POINTS,
    events: TASKS_EVENTS,
  },
  create(handles, config) {
    const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
    handles.requirePort<BudgetPort>(BUDGET_PORT);
    const maxDepth = typeof config.maxDepth === 'number' ? config.maxDepth : 2;
    const defaultArbiterId =
      typeof config.defaultArbiterId === 'string' && config.defaultArbiterId.trim().length > 0
        ? config.defaultArbiterId.trim()
        : undefined;

    const finalizeChildDelegations = async (ctx: RuntimeContext, childTaskId: string, eventHaltCode?: string): Promise<void> => {
      const store = handles.storeFor(ctx);
      const matches = await store.query<DelegationRecord>(DELEGATIONS_COLLECTION, {
        index: 'by_child',
        values: [childTaskId],
      });
      if (matches.length === 0) return;

      const childTask = await tasks.getTask(ctx, childTaskId);
      if (!childTask || !isTerminalTaskStatus(childTask.status)) return;
      const childRun = await tasks.getLatestRunForTask(ctx, childTaskId);
      const childTainted = childRun !== undefined ? childRun.checkpoint.tainted : true;
      const nextStatus: DelegationStatus = childTask.status === 'completed' ? 'completed' : 'failed';

      for (const candidate of matches) {
        if (candidate.data.status !== 'active') continue;
        for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
          const fresh = await store.get<DelegationRecord>(DELEGATIONS_COLLECTION, candidate.id);
          if (!fresh || fresh.data.status !== 'active') break;
          const now = ctx.nowIso();
          const haltCode = childTask.haltCode ?? eventHaltCode;
          const updated: DelegationRecord = {
            ...fresh.data,
            status: nextStatus,
            childTainted,
            updatedAt: now,
            completedAt: now,
            ...(nextStatus === 'completed' && childTask.output !== undefined ? { output: childTask.output } : {}),
            ...(nextStatus === 'completed' && childTask.structuredOutput !== undefined
              ? { structuredOutput: childTask.structuredOutput }
              : {}),
            ...(nextStatus === 'failed' && haltCode !== undefined ? { haltCode } : {}),
            ...(nextStatus === 'failed' && childTask.haltReason !== undefined
              ? { haltReason: childTask.haltReason }
              : {}),
          };
          const signalPayload: SignalResolvedPayload = {
            kind: DELEGATION_SIGNAL_KIND,
            ref: updated.id,
            taskId: updated.parentTaskId,
            outcome: nextStatus,
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: DELEGATIONS_COLLECTION,
                  id: updated.id,
                  data: updated as unknown as Record<string, unknown>,
                  expectedVersion: fresh.version,
                },
              ],
              events: [
                {
                  type: EVENT_SIGNAL_RESOLVED,
                  source: DELEGATION_KIT.id,
                  traceId: ctx.traceId,
                  payload: signalPayload,
                },
              ],
            });
            break;
          } catch (err) {
            if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
          }
        }
      }
    };

    const delegationPort: DelegationPort = {
      async spawn(ctx: RuntimeContext, input: SpawnDelegationInput): Promise<SpawnDelegationResult> {
        const parentTaskId = requireNonEmptyString(input.parentTaskId, 'parentTaskId');
        const prompt = requireNonEmptyString(input.prompt, 'prompt');
        const parentTask = await tasks.getTask(ctx, parentTaskId);
        if (!parentTask) {
          throw codedError('PARENT_TASK_NOT_FOUND', `Parent task "${parentTaskId}" not found.`);
        }

        const store = handles.storeFor(ctx);
        const parentLinks = await store.query<DelegationRecord>(DELEGATIONS_COLLECTION, {
          index: 'by_child',
          values: [parentTask.id],
        });
        const depth = (parentLinks[0]?.data.depth ?? 0) + 1;
        if (depth > maxDepth) {
          return {
            admitted: false,
            code: 'MAX_DELEGATION_DEPTH_EXCEEDED',
            reason: `Delegation depth ${depth} exceeds maxDepth (${maxDepth}).`,
            decidedBy: DELEGATION_KIT.id,
          };
        }

        const inheritedScopeId = budgetScopeFor({
          goalId: parentTask.goalId,
          scopeId: parentTask.scopeId,
          taskId: parentTask.id,
        })!;

        const guardInput: DelegationSpawnInput = {
          parentTaskId: parentTask.id,
          taskId: parentTask.id,
          ...(parentTask.goalId !== undefined ? { goalId: parentTask.goalId } : {}),
          scopeId: inheritedScopeId,
          depth,
          ...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
        };
        const guard = await handles.runGuards(POINT_DELEGATION_SPAWN, ctx, guardInput);
        if (guard.decision !== 'allow') {
          return {
            admitted: false,
            code: guard.code ?? 'DELEGATION_DENIED',
            ...(guard.reason !== undefined ? { reason: guard.reason } : {}),
            ...(guard.decidedBy !== undefined ? { decidedBy: guard.decidedBy } : {}),
          };
        }

        const childContextItems = [...(input.contextItems ?? [])];
        const parentRun = await tasks.getLatestRunForTask(ctx, parentTask.id);
        if (parentRun?.checkpoint.tainted === true) {
          childContextItems.push({
            id: `delegation-taint:${parentTask.id}`,
            source: 'delegation:parent',
            tenantId: ctx.tenantId,
            kind: 'delegation_taint',
            content: 'Parent task context was tainted.',
            tainted: true,
          });
        }

        const childTask = await tasks.createTask(ctx, {
          prompt,
          ...(childContextItems.length > 0 ? { contextItems: childContextItems } : {}),
          ...(parentTask.goalId !== undefined ? { goalId: parentTask.goalId } : {}),
          scopeId: inheritedScopeId,
          ...(input.outputSchema !== undefined ? { outputSchema: input.outputSchema } : {}),
        });

        const now = ctx.nowIso();
        const record: DelegationRecord = {
          id: ctx.nextId('del'),
          tenantId: ctx.tenantId,
          parentTaskId: parentTask.id,
          childTaskId: childTask.id,
          scopeId: inheritedScopeId,
          ...(parentTask.goalId !== undefined ? { goalId: parentTask.goalId } : {}),
          depth,
          ...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
          ...(input.arbiterId !== undefined ? { arbiterId: input.arbiterId } : {}),
          ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
          ...(input.callId !== undefined ? { callId: input.callId } : {}),
          status: 'active',
          createdAt: now,
          updatedAt: now,
        };

        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: DELEGATIONS_COLLECTION,
              id: record.id,
              data: record as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
        });

        return { admitted: true, delegation: record, childTask };
      },

      async getDelegation(ctx, delegationId) {
        const doc = await handles.storeFor(ctx).get<DelegationRecord>(DELEGATIONS_COLLECTION, delegationId);
        return doc?.data;
      },

      async listForParent(ctx, parentTaskId) {
        const docs = await handles.storeFor(ctx).query<DelegationRecord>(DELEGATIONS_COLLECTION, {
          index: 'by_parent',
          values: [parentTaskId],
        });
        return docs.map((d) => d.data);
      },

      async getByChildTask(ctx, childTaskId) {
        const docs = await handles.storeFor(ctx).query<DelegationRecord>(DELEGATIONS_COLLECTION, {
          index: 'by_child',
          values: [childTaskId],
        });
        return docs[0]?.data;
      },

      async raiseDispute(ctx: RuntimeContext, input: RaiseDisputeInput): Promise<DisputeRecord> {
        const taskId = requireNonEmptyString(input.taskId, 'taskId');
        const topic = requireNonEmptyString(input.topic, 'topic');
        const task = await tasks.getTask(ctx, taskId);
        if (!task) {
          throw codedError('TASK_NOT_FOUND', `Task "${taskId}" not found.`);
        }
        if (!Array.isArray(input.positions) || input.positions.length < 2) {
          throw codedError('INVALID_DISPUTE', 'A dispute requires at least 2 competing positions.');
        }

        const normalizedPositions: DelegationPosition[] = [];
        const distinctAgents = new Set<string>();
        for (const pos of input.positions) {
          const agentId = requireNonEmptyString(pos?.agentId, 'positions[].agentId', 'INVALID_DISPUTE');
          const proposal = requireNonEmptyString(pos?.proposal, 'positions[].proposal', 'INVALID_DISPUTE');
          distinctAgents.add(agentId);
          normalizedPositions.push({
            agentId,
            proposal,
            ...(pos.rationale !== undefined ? { rationale: pos.rationale } : {}),
            ...(pos.evidenceIds !== undefined ? { evidenceIds: [...pos.evidenceIds] } : {}),
          });
        }
        if (distinctAgents.size < 2) {
          throw codedError('INVALID_DISPUTE', 'A dispute requires positions from at least 2 distinct agents.');
        }

        const arbiterId =
          typeof input.arbiterId === 'string' && input.arbiterId.trim().length > 0
            ? input.arbiterId.trim()
            : defaultArbiterId;
        if (!arbiterId) {
          throw codedError('ARBITER_REQUIRED', 'Dispute requires an arbiterId or configured defaultArbiterId.');
        }

        const now = ctx.nowIso();
        const dispute: DisputeRecord = {
          id: ctx.nextId('dsp'),
          tenantId: ctx.tenantId,
          taskId: task.id,
          topic,
          positions: normalizedPositions,
          arbiterId,
          status: 'open',
          createdAt: now,
          updatedAt: now,
        };

        await handles.storeFor(ctx).commit({
          writes: [
            {
              kind: 'put',
              collection: DISPUTES_COLLECTION,
              id: dispute.id,
              data: dispute as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
        });

        if (input.parkTask === true) {
          await tasks.transitionTask(ctx, task.id, SIGNAL_WAITING, {
            waitingFor: { kind: DISPUTE_SIGNAL_KIND, ref: dispute.id },
          });
        }

        return dispute;
      },

      async getDispute(ctx, disputeId) {
        const doc = await handles.storeFor(ctx).get<DisputeRecord>(DISPUTES_COLLECTION, disputeId);
        return doc?.data;
      },

      async listDisputes(ctx, filter) {
        const store = handles.storeFor(ctx);
        const docs = filter?.taskId
          ? await store.query<DisputeRecord>(DISPUTES_COLLECTION, { index: 'by_task', values: [filter.taskId] })
          : filter?.status
            ? await store.query<DisputeRecord>(DISPUTES_COLLECTION, { index: 'by_status', values: [filter.status] })
            : [
                ...(await store.query<DisputeRecord>(DISPUTES_COLLECTION, { index: 'by_status', values: ['open'] })),
                ...(await store.query<DisputeRecord>(DISPUTES_COLLECTION, { index: 'by_status', values: ['resolved'] })),
              ];
        return docs
          .map((d) => d.data)
          .filter((d) => (filter?.status ? d.status === filter.status : true))
          .filter((d) => (filter?.taskId ? d.taskId === filter.taskId : true));
      },

      async resolveDispute(ctx: RuntimeContext, input: ResolveDisputeInput): Promise<DisputeRecord> {
        const disputeId = requireNonEmptyString(input.disputeId, 'disputeId', 'INVALID_DISPUTE');
        const decision = requireNonEmptyString(input.decision, 'decision', 'INVALID_DISPUTE');
        const actorId = typeof ctx.actorId === 'string' && ctx.actorId.trim().length > 0 ? ctx.actorId.trim() : undefined;
        const store = handles.storeFor(ctx);

        for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
          const doc = await store.get<DisputeRecord>(DISPUTES_COLLECTION, disputeId);
          if (!doc) {
            throw codedError('DISPUTE_NOT_FOUND', `Dispute "${disputeId}" not found.`);
          }
          if (doc.data.status !== 'open') {
            throw codedError('DISPUTE_ALREADY_RESOLVED', `Dispute "${disputeId}" is already resolved.`);
          }
          if (!actorId || actorId !== doc.data.arbiterId) {
            throw codedError(
              'ARBITER_MISMATCH',
              `Only named arbiter "${doc.data.arbiterId}" can resolve dispute "${disputeId}".`
            );
          }

          let chosenAgentId: string | undefined;
          if (input.chosenAgentId !== undefined) {
            const candidate = requireNonEmptyString(input.chosenAgentId, 'chosenAgentId', 'INVALID_DISPUTE_CHOICE');
            if (!doc.data.positions.some((p) => p.agentId === candidate)) {
              throw codedError(
                'INVALID_DISPUTE_CHOICE',
                `Chosen agent "${candidate}" has no position in dispute "${disputeId}".`
              );
            }
            chosenAgentId = candidate;
          }

          const now = ctx.nowIso();
          const updated: DisputeRecord = {
            ...doc.data,
            status: 'resolved',
            updatedAt: now,
            resolvedAt: now,
            resolvedBy: actorId,
            decision,
            ...(chosenAgentId !== undefined ? { chosenAgentId } : {}),
            ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
          };

          const signalPayload: SignalResolvedPayload = {
            kind: DISPUTE_SIGNAL_KIND,
            ref: updated.id,
            taskId: updated.taskId,
            outcome: updated.chosenAgentId ? `${updated.chosenAgentId}: ${updated.decision}` : updated.decision,
          };

          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: DISPUTES_COLLECTION,
                  id: updated.id,
                  data: updated as unknown as Record<string, unknown>,
                  expectedVersion: doc.version,
                },
              ],
              events: [
                {
                  type: EVENT_SIGNAL_RESOLVED,
                  source: DELEGATION_KIT.id,
                  traceId: ctx.traceId,
                  payload: signalPayload,
                },
              ],
            });
            return updated;
          } catch (err) {
            if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
          }
        }
        throw codedError('CAS_CONFLICT', `Could not commit resolution for dispute "${disputeId}".`);
      },
    };

    const formatFinishedDelegation = (rec: DelegationRecord) => ({
      untrusted: rec.childTainted !== false,
      data: {
        status: rec.status,
        delegationId: rec.id,
        childTaskId: rec.childTaskId,
        ...(rec.output !== undefined ? { output: rec.output } : {}),
        ...(rec.structuredOutput !== undefined ? { structuredOutput: rec.structuredOutput } : {}),
        ...(rec.haltCode !== undefined ? { haltCode: rec.haltCode } : {}),
        ...(rec.haltReason !== undefined ? { haltReason: rec.haltReason } : {}),
      },
    });

    return {
      ports: { [DELEGATION_PORT]: delegationPort },
      events: {
        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
          if (!isTerminalTaskStatus(payload.status)) return;
          await finalizeChildDelegations(ctx, payload.taskId, payload.haltCode);
        },
      },
      start() {
        const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools || tools.getTool(DELEGATION_DELEGATE_TOOL)) return;

        tools.registerTool({
          name: DELEGATION_DELEGATE_TOOL,
          description: 'Delegate a bounded sub-task inheriting the caller scope and wait until it completes.',
          effect: 'read',
          inputSchema: {
            type: 'object',
            required: ['prompt'],
            additionalProperties: false,
            properties: {
              prompt: { type: 'string', minLength: 1 },
              assignee: { type: 'string', minLength: 1 },
              arbiterId: { type: 'string', minLength: 1 },
            },
          },
          async execute(args, env) {
            if ((env.ctx.mode ?? 'live') !== 'live') {
              return {
                untrusted: false,
                data: { status: 'skipped', reason: 'Delegation is skipped outside live mode.' },
              };
            }
            const parentTaskId = env.ctx.taskId;
            if (!parentTaskId) {
              return {
                untrusted: false,
                data: {
                  status: 'denied',
                  code: 'PARENT_TASK_REQUIRED',
                  reason: `${DELEGATION_DELEGATE_TOOL} requires an active task context.`,
                },
              };
            }

            if (env.callId !== undefined) {
              const existing = (await delegationPort.listForParent(env.ctx, parentTaskId)).find(
                (r) => r.callId === env.callId && r.parentRunId === env.ctx.runId
              );
              if (existing) {
                if (existing.status === 'active') {
                  return {
                    untrusted: false,
                    data: { status: SIGNAL_WAITING, delegationId: existing.id, childTaskId: existing.childTaskId },
                    wait: { kind: DELEGATION_SIGNAL_KIND, ref: existing.id },
                  };
                }
                return formatFinishedDelegation(existing);
              }
            }

            const res = await delegationPort.spawn(env.ctx, {
              parentTaskId,
              prompt: args.prompt as string,
              ...(typeof args.assignee === 'string' ? { assignee: args.assignee } : {}),
              ...(typeof args.arbiterId === 'string' ? { arbiterId: args.arbiterId } : {}),
              ...(env.ctx.runId !== undefined ? { parentRunId: env.ctx.runId } : {}),
              ...(env.callId !== undefined ? { callId: env.callId } : {}),
            });
            if (!res.admitted) {
              return {
                untrusted: false,
                data: {
                  status: 'denied',
                  code: res.code,
                  ...(res.reason !== undefined ? { reason: res.reason } : {}),
                  ...(res.decidedBy !== undefined ? { decidedBy: res.decidedBy } : {}),
                },
              };
            }
            return {
              untrusted: false,
              data: {
                status: SIGNAL_WAITING,
                delegationId: res.delegation.id,
                childTaskId: res.delegation.childTaskId,
              },
              wait: { kind: DELEGATION_SIGNAL_KIND, ref: res.delegation.id },
            };
          },
        });
      },
    };
  },
};

export function createDelegationKit(): KitDefinition {
  return delegationKit;
}

export default delegationKit;
