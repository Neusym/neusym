import type { STATE_FORMAT } from './constants.js';

export interface ProcedureState {
  readonly format: typeof STATE_FORMAT;
  readonly phase: 'invoked' | 'parked';
  readonly toolName: string;
  readonly callId: string;
  readonly opKey: string;
}

export type ParsedProcedureState =
  | { readonly kind: 'fresh' }
  | { readonly kind: 'resumed'; readonly state: ProcedureState }
  | { readonly kind: 'unrecognized' };
