import type { TaskExecutorFn, TaskRecord } from '@neusym/contract-tasks';
import type { RuntimeHandles } from '@neusym/sdk';

export type TaskPatch = Partial<
  Pick<
    TaskRecord,
    | 'output'
    | 'structuredOutput'
    | 'evidenceIds'
    | 'haltReason'
    | 'haltCode'
    | 'waitingFor'
    | 'signal'
    | 'chain'
    | 'requeues'
    | 'notBefore'
  >
>;

export interface SignalResolution {
  /** The `signal.resolved` event id. */
  id?: string;
  outcome?: string;
  taskId?: string;
  resolvedBy?: string;
  /** Tasks this resolution woke (or is waking). Empty: no task has used it yet. */
  consumedBy?: string[];
}

export interface SignalWait {
  kind: string;
  ref: string;
  /** The latest `signal.resolved` delivered for this kind and ref. */
  resolved?: SignalResolution;
}

export interface TasksRuntime {
  readonly handles: RuntimeHandles;
  readonly allowedCreateRoles: Set<string>;
  registeredExecutor: TaskExecutorFn | undefined;
  readonly claims: Map<string, number>;
  readonly inFlight: Map<string, Promise<TaskRecord>>;
}

/** One `resolveExternalSignal` call, kept under its resolution id so a repeat publishes nothing. */
export interface ExternalSignalResolution {
  readonly resolutionId: string;
  readonly kind: string;
  readonly ref: string;
  readonly taskId?: string;
  readonly resolvedBy?: string;
  readonly createdAt: string;
}
