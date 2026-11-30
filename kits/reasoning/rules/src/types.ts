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

export interface RulesRuntime {
  readonly handles: RuntimeHandles;
  readonly staticTables: readonly DeclarativeRuleTable[];
  readonly shadowOverrides: Map<string, string>;
}
