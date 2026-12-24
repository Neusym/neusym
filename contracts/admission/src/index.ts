import type { CreateGoalInput } from '@neusym/contract-goals';
import type { CreatePlanInput } from '@neusym/contract-planner';
import type { CreateTaskInput } from '@neusym/contract-tasks';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const ADMISSION_PORT = 'admission@1' as const;

export const ADMISSION_CONTRACT: PortContract = {
  port: ADMISSION_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  /** Releasing held work and cancelling work are an operator's acts, made through the host. */
  hostMembers: contractJson.hostMembers,
  readMembers: contractJson.readMembers,
  description: contractJson.description,
};

export const EVENT_ADMISSION_WAITING = 'admission.waiting' as const;
export const EVENT_ADMISSION_STARTED = 'admission.started' as const;
export const EVENT_ADMISSION_REFUSED = 'admission.refused' as const;
export const EVENT_ADMISSION_FINISHED = 'admission.finished' as const;
export const ADMISSION_EVENTS: readonly EventContract[] = (contractJson.events ?? []) as readonly EventContract[];

/**
 * The tool (registered by the provider when `tools@1` is bound) that submits work from a procedure
 * step. Taken only from a call no model chose, made from clean context: an agent proposes work in its
 * structured output, and a trusted step submits it.
 */
export const ADMISSION_SUBMIT_TOOL = 'admission.submit' as const;

/** The same `key` was already submitted in this group. */
export const CODE_ADMISSION_DUPLICATE_KEY = 'ADMISSION_DUPLICATE_KEY' as const;
/** The parent chain is deeper than the source's `maxDepth`. */
export const CODE_ADMISSION_TOO_DEEP = 'ADMISSION_TOO_DEEP' as const;
/** The group is not configured. */
export const CODE_ADMISSION_UNKNOWN_GROUP = 'ADMISSION_UNKNOWN_GROUP' as const;
/** The source is not configured. */
export const CODE_ADMISSION_UNKNOWN_SOURCE = 'ADMISSION_UNKNOWN_SOURCE' as const;
/** `parentId` names no admitted work. */
export const CODE_ADMISSION_UNKNOWN_PARENT = 'ADMISSION_UNKNOWN_PARENT' as const;
/** The submission is malformed: a key, group or source that is not a token, a bad priority or start. */
export const CODE_INVALID_ADMISSION = 'INVALID_ADMISSION' as const;
export const CODE_ADMISSION_NOT_FOUND = 'ADMISSION_NOT_FOUND' as const;
/** The work is not in a state the act applies to (releasing work that is not held, cancelling finished work). */
export const CODE_ADMISSION_NOT_WAITING = 'ADMISSION_NOT_WAITING' as const;
/** An `admission.submit` call a model may have chosen, or one made from tainted context. */
export const CODE_ADMISSION_INPUT_FORBIDDEN = 'ADMISSION_INPUT_FORBIDDEN' as const;
/** The work could not be started (its goal, plan or task was refused); the record ends with this code. */
export const CODE_ADMISSION_START_FAILED = 'ADMISSION_START_FAILED' as const;

/** A key, group or source name: a short token, never free text. */
export const ADMISSION_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
/** A group or source name (it becomes a goal label value). */
export const ADMISSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
export const MAX_ADMISSION_TITLE_CHARS = 500;
export const MAX_ADMISSION_DESCRIPTION_CHARS = 20_000;
/** The goal labels a started goal carries: its group and source. */
export const ADMISSION_GROUP_LABEL = 'admission-group' as const;
export const ADMISSION_SOURCE_LABEL = 'admission-source' as const;
/** The `kind` of the untrusted context item holding a submission's title and description. */
export const ADMISSION_CONTEXT_KIND = 'admission.request' as const;

export type AdmissionStatus = 'waiting' | 'started' | 'finished' | 'refused' | 'cancelled';
/** How started work ended, or why waiting work left the queue. */
export type AdmissionOutcome = 'completed' | 'failed' | 'paused' | 'cancelled' | 'start_failed';

/**
 * What to create when the work starts: a goal and its plan, or one task. Only trusted code builds
 * it (a port caller, or an `admission.submit` call no model chose, from clean context).
 */
export type AdmissionStart =
  | {
      readonly kind: 'plan';
      readonly goal: Omit<CreateGoalInput, 'id'>;
      readonly plan: Omit<CreatePlanInput, 'goalId'>;
    }
  | {
      readonly kind: 'task';
      readonly task: Omit<CreateTaskInput, 'id'>;
    };

export interface SubmitAdmissionInput {
  /** What makes the work the same work: a group holds one record per key. */
  readonly key: string;
  readonly group: string;
  /** Who proposed it (a configured source: its daily starts, depth and hold apply). */
  readonly source: string;
  /** The admitted work this follows from: its depth is the parent's plus one. */
  readonly parentId?: string;
  /** 0..100, higher starts first (default 50); same priority, oldest first. */
  readonly priority?: number;
  /** Untrusted text: stored and shown, and passed to the started work as untrusted context only. */
  readonly title?: string;
  /** Untrusted text, as `title`. */
  readonly description?: string;
  readonly start: AdmissionStart;
}

export interface AdmissionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly key: string;
  readonly group: string;
  readonly source: string;
  readonly parentId?: string;
  /** 0 without a parent; the parent's depth plus one otherwise. */
  readonly depth: number;
  readonly priority: number;
  readonly status: AdmissionStatus;
  /** Waiting until an operator releases it (`releaseAdmission`): its source is held. */
  readonly held?: boolean;
  readonly title?: string;
  readonly description?: string;
  readonly start: AdmissionStart;
  /** Who submitted it. */
  readonly submittedBy?: string;
  readonly releasedBy?: string;
  readonly cancelledBy?: string;
  readonly goalId?: string;
  readonly planId?: string;
  readonly taskId?: string;
  readonly outcome?: AdmissionOutcome;
  /** Why it was refused, or why it could not start. */
  readonly code?: string;
  /**
   * The work's place in its event chain (`handles.eventChains`), kept when it was submitted: it starts
   * one hop below its submission however long it waited behind other work. Absent on a record made
   * before admissions kept it.
   */
  readonly chainAnchorId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface ListAdmissionsFilter {
  readonly status?: AdmissionStatus;
  readonly group?: string;
  readonly source?: string;
  readonly limit?: number;
}

export interface AdmissionActInput {
  readonly reason?: string;
}

export interface AdmissionPort {
  /**
   * Records the work once (refused with a closed code when its key is already in the group, its
   * group, source or parent is unknown, or its parent chain is too deep) and starts it when there is
   * room; otherwise it waits. Returns the record: `started`, `waiting` or `refused`.
   */
  submit(ctx: RuntimeContext, input: SubmitAdmissionInput): Promise<AdmissionRecord>;
  getAdmission(ctx: RuntimeContext, admissionId: string): Promise<AdmissionRecord | undefined>;
  /** Newest first. */
  listAdmissions(ctx: RuntimeContext, filter?: ListAdmissionsFilter): Promise<readonly AdmissionRecord[]>;
  /** Releases waiting work of a held source, for the context's actor (a host member). */
  releaseAdmission(ctx: RuntimeContext, admissionId: string, input?: AdmissionActInput): Promise<AdmissionRecord>;
  /**
   * Cancels waiting work, or started work (its plan is cancelled, or its task halted), for the
   * context's actor (a host member); its place is free again.
   */
  cancelAdmission(ctx: RuntimeContext, admissionId: string, input?: AdmissionActInput): Promise<AdmissionRecord>;
  /** Starts waiting work while there is room, and gives back the places of work that ended. */
  pump(ctx: RuntimeContext): Promise<readonly AdmissionRecord[]>;
}

export interface AdmissionWaitingPayload {
  readonly admissionId: string;
  readonly group: string;
  readonly source: string;
  readonly priority: number;
  readonly held: boolean;
}

export interface AdmissionStartedPayload {
  readonly admissionId: string;
  readonly group: string;
  readonly source: string;
  readonly goalId?: string;
  readonly planId?: string;
  readonly taskId?: string;
}

export interface AdmissionRefusedPayload {
  readonly admissionId: string;
  readonly group: string;
  readonly source: string;
  readonly code: string;
}

export interface AdmissionFinishedPayload {
  readonly admissionId: string;
  readonly group: string;
  readonly source: string;
  readonly outcome: AdmissionOutcome;
}
