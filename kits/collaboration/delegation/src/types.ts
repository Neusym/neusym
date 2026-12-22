import type { DelegationBatchRecord, DelegationRecord, SpawnDelegationInput } from '@neusym/contract-delegation';
import type { TaskRecord, TasksPort } from '@neusym/contract-tasks';
import type { JsonSchema, RuntimeHandles } from '@neusym/sdk';

export type BatchItem = Omit<SpawnDelegationInput, 'parentTaskId' | 'batchKey'>;

export type InternalSpawnBatchResult =
  | {
      readonly admitted: true;
      readonly batch: DelegationBatchRecord;
      readonly delegations: readonly DelegationRecord[];
      readonly childTasks: readonly TaskRecord[];
    }
  | {
      readonly admitted: false;
      readonly code: string;
      readonly reason?: string;
      readonly decidedBy?: string;
    };

export interface DelegationRuntime {
  readonly handles: RuntimeHandles;
  readonly tasks: TasksPort;
  readonly maxDepth: number;
  readonly maxBatchSize: number;
  readonly defaultArbiterId: string | undefined;
  /** Deadline (ms) of every wait that does not set its own `timeoutMs`; none when unset. */
  readonly defaultWaitTimeoutMs: number | undefined;
  /** Worker roles a tainted caller may still pass a `procedureInput` to (`taintedProcedureInputRoles`). */
  readonly taintedProcedureInputRoles: ReadonlySet<string>;
  /** Extractor tools registered at start (`extractors`). */
  readonly extractors: readonly ExtractorSpec[];
}

/** One operator-defined Reader/Actor extractor tool (`extractors` config). */
export interface ExtractorSpec {
  readonly name: string;
  readonly description: string;
  /** The reader's task; `{{field}}` is replaced by the call's scalar argument of that name. */
  readonly prompt: string;
  readonly inputSchema: JsonSchema;
  /** Bounded declassification schema, checked at boot. */
  readonly outputSchema: JsonSchema;
  readonly agentDefId?: string;
  readonly agentDefName?: string;
}
