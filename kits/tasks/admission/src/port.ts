import {
  CODE_ADMISSION_DUPLICATE_KEY,
  CODE_ADMISSION_NOT_FOUND,
  CODE_ADMISSION_NOT_WAITING,
  CODE_ADMISSION_TOO_DEEP,
  CODE_ADMISSION_UNKNOWN_GROUP,
  CODE_ADMISSION_UNKNOWN_PARENT,
  CODE_ADMISSION_UNKNOWN_SOURCE,
  EVENT_ADMISSION_REFUSED,
  EVENT_ADMISSION_WAITING,
  type AdmissionActInput,
  type AdmissionPort,
  type AdmissionRecord,
  type AdmissionRefusedPayload,
  type AdmissionWaitingPayload,
  type ListAdmissionsFilter,
  type SubmitAdmissionInput,
} from '@neusym/contract-admission';
import { PLANNER_PORT, type PlannerPort } from '@neusym/contract-planner';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { compareText, type RuntimeContext } from '@neusym/sdk';
import { ADMISSION_KIT, ADMISSIONS_COLLECTION, DEFAULT_PRIORITY, MAX_PASS_ATTEMPTS, PLACES_COLLECTION, PLACES_DOC_ID } from './constants.js';
import { anchorChain } from './chain.js';
import { finishedEvent, isCasConflict, runQueuePass } from './queue.js';
import type { AdmissionRuntime, PlacesDoc } from './types.js';
import { admissionIdFor, checkSubmission, codedError, groupPolicy, sourcePolicy } from './validation.js';

export function createAdmissionPort(rt: AdmissionRuntime): AdmissionPort {
  const { handles } = rt;

  /** A submission refused with a closed code: announced, never stored (it holds no place and no key). */
  const refuse = async (ctx: RuntimeContext, input: SubmitAdmissionInput, id: string, code: string): Promise<AdmissionRecord> => {
    await handles.storeFor(ctx).commit({
      events: [
        {
          type: EVENT_ADMISSION_REFUSED,
          source: ADMISSION_KIT.id,
          traceId: ctx.traceId,
          payload: { admissionId: id, group: input.group, source: input.source, code } satisfies AdmissionRefusedPayload,
        },
      ],
    });
    const now = ctx.nowIso();
    return {
      id,
      tenantId: ctx.tenantId,
      key: input.key,
      group: input.group,
      source: input.source,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      depth: 0,
      priority: input.priority ?? DEFAULT_PRIORITY,
      status: 'refused',
      code,
      start: input.start,
      ...(ctx.actorId !== undefined ? { submittedBy: ctx.actorId } : {}),
      createdAt: now,
      updatedAt: now,
    };
  };

  /** Changes one record by `change` (or refuses it), with its place given back when it held one. */
  const act = async (
    ctx: RuntimeContext,
    admissionId: string,
    change: (rec: AdmissionRecord) => AdmissionRecord
  ): Promise<{ readonly before: AdmissionRecord; readonly after: AdmissionRecord }> => {
    const store = handles.storeFor(ctx);
    for (let attempt = 1; ; attempt++) {
      const doc = await store.get<AdmissionRecord>(ADMISSIONS_COLLECTION, admissionId);
      if (!doc) throw codedError(CODE_ADMISSION_NOT_FOUND, `Admission "${admissionId}" was not found.`);
      const after = change(doc.data);
      const placesDoc = await store.get<PlacesDoc>(PLACES_COLLECTION, PLACES_DOC_ID);
      const holdsPlace = placesDoc?.data.active[admissionId] !== undefined && after.status !== 'started';
      const { [admissionId]: _freed, ...active } = placesDoc?.data.active ?? {};
      try {
        await store.commit({
          writes: [
            { kind: 'put', collection: ADMISSIONS_COLLECTION, id: admissionId, data: after as unknown as Record<string, unknown>, expectedVersion: doc.version },
            ...(holdsPlace
              ? [
                  {
                    kind: 'put' as const,
                    collection: PLACES_COLLECTION,
                    id: PLACES_DOC_ID,
                    data: { ...placesDoc!.data, active } as unknown as Record<string, unknown>,
                    expectedVersion: placesDoc!.version,
                  },
                ]
              : []),
          ],
          events: after.status === 'cancelled' ? [finishedEvent(ctx, after, 'cancelled')] : [],
        });
        return { before: doc.data, after };
      } catch (err) {
        if (!isCasConflict(err) || attempt >= MAX_PASS_ATTEMPTS) throw err;
      }
    }
  };

  const port: AdmissionPort = {
    async submit(ctx: RuntimeContext, input: SubmitAdmissionInput): Promise<AdmissionRecord> {
      checkSubmission(input);
      const id = admissionIdFor(input.group, input.key);
      if (groupPolicy(rt, input.group) === undefined) return refuse(ctx, input, id, CODE_ADMISSION_UNKNOWN_GROUP);
      const source = sourcePolicy(rt, input.source);
      if (source === undefined) return refuse(ctx, input, id, CODE_ADMISSION_UNKNOWN_SOURCE);
      const store = handles.storeFor(ctx);
      let depth = 0;
      if (input.parentId !== undefined) {
        const parent = await store.get<AdmissionRecord>(ADMISSIONS_COLLECTION, input.parentId);
        if (!parent) return refuse(ctx, input, id, CODE_ADMISSION_UNKNOWN_PARENT);
        depth = parent.data.depth + 1;
      }
      if (source.maxDepth !== undefined && depth > source.maxDepth) return refuse(ctx, input, id, CODE_ADMISSION_TOO_DEEP);
      if ((await store.get<AdmissionRecord>(ADMISSIONS_COLLECTION, id)) !== undefined) return refuse(ctx, input, id, CODE_ADMISSION_DUPLICATE_KEY);

      const chainAnchorId = await anchorChain(rt, ctx);
      const now = ctx.nowIso();
      const held = source.hold === true;
      const record: AdmissionRecord = {
        id,
        tenantId: ctx.tenantId,
        key: input.key,
        group: input.group,
        source: input.source,
        ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
        depth,
        priority: input.priority ?? DEFAULT_PRIORITY,
        status: 'waiting',
        ...(held ? { held: true } : {}),
        // Untrusted text: kept and shown, and handed to the work as untrusted context only.
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        start: input.start,
        ...(ctx.actorId !== undefined ? { submittedBy: ctx.actorId } : {}),
        ...(chainAnchorId !== undefined ? { chainAnchorId } : {}),
        createdAt: now,
        updatedAt: now,
      };
      try {
        await store.commit({
          writes: [{ kind: 'put', collection: ADMISSIONS_COLLECTION, id, data: record as unknown as Record<string, unknown>, expectedVersion: 0 }],
          events: [
            {
              type: EVENT_ADMISSION_WAITING,
              source: ADMISSION_KIT.id,
              traceId: ctx.traceId,
              payload: { admissionId: id, group: record.group, source: record.source, priority: record.priority, held } satisfies AdmissionWaitingPayload,
            },
          ],
        });
      } catch (err) {
        // The same work submitted at the same moment by another caller: one record, the other refused.
        if (isCasConflict(err)) return refuse(ctx, input, id, CODE_ADMISSION_DUPLICATE_KEY);
        throw err;
      }
      if (!held) await runQueuePass(rt, ctx);
      return (await store.get<AdmissionRecord>(ADMISSIONS_COLLECTION, id))?.data ?? record;
    },

    async getAdmission(ctx: RuntimeContext, admissionId: string): Promise<AdmissionRecord | undefined> {
      return (await handles.storeFor(ctx).get<AdmissionRecord>(ADMISSIONS_COLLECTION, admissionId))?.data;
    },

    async listAdmissions(ctx: RuntimeContext, filter?: ListAdmissionsFilter): Promise<readonly AdmissionRecord[]> {
      const store = handles.storeFor(ctx);
      const docs =
        filter?.status !== undefined
          ? await store.query<AdmissionRecord>(ADMISSIONS_COLLECTION, { index: 'by_status', values: [filter.status] })
          : await store.query<AdmissionRecord>(ADMISSIONS_COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
      const out = docs
        .map((d) => d.data)
        .filter((r) => (filter?.group === undefined || r.group === filter.group) && (filter?.source === undefined || r.source === filter.source))
        .sort((a, b) => compareText(b.createdAt, a.createdAt) || compareText(a.id, b.id));
      return filter?.limit !== undefined ? out.slice(0, Math.max(0, filter.limit)) : out;
    },

    async releaseAdmission(ctx: RuntimeContext, admissionId: string, _input?: AdmissionActInput): Promise<AdmissionRecord> {
      const { after } = await act(ctx, admissionId, (rec) => {
        if (rec.status !== 'waiting' || rec.held !== true) {
          throw codedError(CODE_ADMISSION_NOT_WAITING, `Admission "${admissionId}" is not waiting for a release (it is ${rec.status}).`);
        }
        const now = ctx.nowIso();
        return { ...rec, held: false, ...(ctx.actorId !== undefined ? { releasedBy: ctx.actorId } : {}), updatedAt: now };
      });
      await runQueuePass(rt, ctx);
      return (await port.getAdmission(ctx, admissionId)) ?? after;
    },

    async cancelAdmission(ctx: RuntimeContext, admissionId: string, _input?: AdmissionActInput): Promise<AdmissionRecord> {
      const { before, after } = await act(ctx, admissionId, (rec) => {
        if (rec.status !== 'waiting' && rec.status !== 'started') {
          throw codedError(CODE_ADMISSION_NOT_WAITING, `Admission "${admissionId}" is ${rec.status} and cannot be cancelled.`);
        }
        const now = ctx.nowIso();
        return {
          ...rec,
          status: 'cancelled',
          outcome: 'cancelled',
          ...(ctx.actorId !== undefined ? { cancelledBy: ctx.actorId } : {}),
          finishedAt: now,
          updatedAt: now,
        };
      });
      // Started work stops too: its plan is cancelled, or its task halted.
      if (before.status === 'started') {
        if (before.planId !== undefined) {
          await handles.requirePort<PlannerPort>(PLANNER_PORT).setPlanStatus(ctx, before.planId, 'cancelled').catch(() => undefined);
        } else if (before.taskId !== undefined) {
          await handles
            .requirePort<TasksPort>(TASKS_PORT)
            .transitionTask(ctx, before.taskId, 'halted', { haltCode: 'ADMISSION_CANCELLED', haltReason: `Admission "${admissionId}" was cancelled.` })
            .catch(() => undefined);
        }
      }
      await runQueuePass(rt, ctx);
      return after;
    },

    async pump(ctx: RuntimeContext): Promise<readonly AdmissionRecord[]> {
      return runQueuePass(rt, ctx);
    },
  };
  return port;
}
