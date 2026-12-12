import type { STATE_FORMAT } from './constants.js';

export interface ProcedureState {
  readonly format: typeof STATE_FORMAT;
  readonly phase: 'invoked' | 'parked';
  readonly toolName: string;
  readonly callId: string;
  readonly opKey: string;
}

/**
 * A run put back in the queue on a transient refusal (tokens reserved, a guard commit conflict, its
 * runner unavailable): it starts afresh, and the count of requeues in a row stays on the run (the
 * task's own `requeues` is cleared when the run resumes).
 */
export interface RequeuedProcedureState {
  readonly format: typeof STATE_FORMAT;
  readonly phase: 'requeued';
  readonly requeues: number;
}

export type ParsedProcedureState =
  | { readonly kind: 'fresh'; readonly requeues?: number }
  | { readonly kind: 'resumed'; readonly state: ProcedureState }
  | { readonly kind: 'unrecognized' };
