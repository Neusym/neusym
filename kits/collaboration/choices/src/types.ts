import type { RuntimeHandles } from '@neusym/sdk';

export interface ChoicesRuntime {
  readonly handles: RuntimeHandles;
  readonly allowSelfAnswer: boolean;
  /** 0: a request without a wait of its own waits as long as it takes. */
  readonly defaultWaitMs: number;
  readonly defaultAllowedRoles: readonly string[];
  readonly answererRolesByActor: Readonly<Record<string, readonly string[]>>;
}
