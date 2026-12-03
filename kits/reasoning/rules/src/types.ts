import type { DeclarativeRuleTable, RuleTableVersionRecord } from '@neusym/contract-rules';
import type { RuntimeHandles } from '@neusym/sdk';

export interface StoredRuleHead {
  readonly kind: 'head';
  readonly latestVersion: number;
}

export interface StoredRuleTableVersion extends RuleTableVersionRecord {
  readonly kind: 'table';
  readonly tenantId: string;
}

export interface StoredActiveRulePointer {
  readonly kind: 'active';
  readonly tenantId: string;
  readonly pointerName: string;
  readonly ruleTableVersionId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

/**
 * The candidate versions bound for one shadow trace (`setShadowRuleTableOverride`), at most one per
 * table name, so a bundle with several tables replays all of them. No `tenantId` field: the
 * document is not one of the tenant's tables (`by_tenant`).
 */
export interface StoredShadowOverrides {
  readonly kind: 'shadow';
  readonly traceId: string;
  readonly candidates: readonly { readonly name: string; readonly ruleTableVersionId: string }[];
  readonly updatedAtMs: number;
}

export interface RulesRuntime {
  readonly handles: RuntimeHandles;
  readonly staticTables: readonly DeclarativeRuleTable[];
}
