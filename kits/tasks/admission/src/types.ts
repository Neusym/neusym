import type { RuntimeContext, RuntimeHandles } from '@neusym/sdk';

export interface GroupPolicy {
  readonly maxActive?: number;
}

export interface SourcePolicy {
  readonly startsPerDay?: number;
  readonly maxDepth?: number;
  readonly hold?: boolean;
}

export interface AdmissionRuntime {
  readonly handles: RuntimeHandles;
  readonly maxActive: number;
  readonly groups: Readonly<Record<string, GroupPolicy>>;
  readonly sources: Readonly<Record<string, SourcePolicy>>;
  readonly keepsPlaceWhenPaused: boolean;
  /** A context for the actor that submitted the work, in a new event chain. */
  readonly contextFor: (tenantId: string, actorId: string | undefined) => RuntimeContext;
}

/** The work holding a place, and each source's starts on its latest day. */
export interface PlacesDoc {
  readonly active: Readonly<Record<string, { readonly group: string; readonly source: string }>>;
  readonly startsByDay: Readonly<Record<string, { readonly day: string; readonly count: number }>>;
}
