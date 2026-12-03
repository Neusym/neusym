import {
  isFailedCategory,
  type FailureReport,
  type ReportGrouping,
  type ReportOptions,
  type ReportRow,
} from '@neusym/contract-diagnostics';
import { HALT_LOOP_DETECTED, HALT_MAX_STEPS_EXCEEDED } from '@neusym/contract-executor';
import { CODE_UNKNOWN_TOOL } from '@neusym/contract-tools';
import type { RuntimeContext } from '@neusym/sdk';
import {
  DEFECT_REPORT_PAGE,
  MAX_DEFECT_REPORT_SCAN,
  MAX_EXAMPLE_RUNS,
  NO_KEY,
  RUN_DEFECT_KIND,
  RUN_DEFECTS,
} from './constants.js';
import { increment, round } from './helpers.js';
import { allSummaries } from './store.js';
import type { DiagnosticsRuntime, StoredRunDefectRecord, StoredSummary } from './types.js';

export const report = async (
  rt: DiagnosticsRuntime,
  ctx: RuntimeContext,
  groupBy: ReportGrouping,
  options: ReportOptions = {}
): Promise<FailureReport> => {
  const { handles } = rt;
  const includeShadow = options.includeShadow === true;
  const includeTrials = options.includeTrials === true;
  const releaseFilter = options.releaseId;
  const runs = (await allSummaries(rt, ctx)).filter(
    (s) =>
      (includeShadow || s.mode === 'live') &&
      (includeTrials || s.evalRunId === undefined) &&
      (releaseFilter === undefined || s.releaseId === releaseFilter)
  );
  const rows = new Map<string, ReportRow>();
  const rowFor = (key: string): ReportRow => {
    let row = rows.get(key);
    if (!row) {
      row = { key, total: 0, failed: 0, failureRate: 0, costUsd: 0, codes: {}, exampleRunIds: [] };
      rows.set(key, row);
    }
    return row;
  };
  const addExample = (row: ReportRow, runId: string): void => {
    if (row.exampleRunIds.length < MAX_EXAMPLE_RUNS && !row.exampleRunIds.includes(runId)) {
      row.exampleRunIds.push(runId);
    }
  };

  let truncated = false;
  if (groupBy === 'defect') {
    const runById = new Map<string, StoredSummary>(runs.map((r) => [r.runId, r]));
    const store = handles.storeFor(ctx);
    const seenRunsPerDefect = new Map<string, Set<string>>();
    const count = (d: StoredRunDefectRecord): void => {
      if (releaseFilter !== undefined && d.releaseId !== releaseFilter) return;
      const run = runById.get(d.runId);
      if (!run) return;
      const row = rowFor(d.defectId);
      increment(row.codes, d.source);
      addExample(row, d.runId);
      let seen = seenRunsPerDefect.get(d.defectId);
      if (!seen) {
        seen = new Set<string>();
        seenRunsPerDefect.set(d.defectId, seen);
      }
      if (!seen.has(d.runId)) {
        seen.add(d.runId);
        row.total++;
        row.costUsd = round(row.costUsd + run.costUsd);
        if (isFailedCategory(run.category)) row.failed++;
      }
    };
    // Newest first (record ids lead with their time), a page at a time, up to the scan bound.
    // A report that stops at the bound says so, rather than reading as the whole history.
    let scanned = 0;
    let cursor: string | undefined;
    for (;;) {
      const want = Math.min(DEFECT_REPORT_PAGE, MAX_DEFECT_REPORT_SCAN - scanned);
      const page = await store.query<StoredRunDefectRecord>(RUN_DEFECTS, {
        index: 'by_kind',
        values: [RUN_DEFECT_KIND],
        order: 'desc',
        ...(cursor !== undefined ? { afterId: cursor } : {}),
        // At the bound, one more row says whether anything older was left out.
        limit: want === 0 ? 1 : want,
      });
      if (want === 0) {
        truncated = page.length > 0;
        break;
      }
      for (const doc of page) count(doc.data);
      scanned += page.length;
      if (page.length < want) break;
      cursor = page[page.length - 1]!.id;
    }
  } else {
    for (const run of runs) {
      const failed = isFailedCategory(run.category);
      switch (groupBy) {
        case 'tool': {
          for (const [tool, stats] of Object.entries(run.tools)) {
            const row = rowFor(tool);
            row.total += stats.calls;
            row.failed += stats.failed;
            for (const [code, n] of Object.entries(stats.outcomes)) increment(row.codes, code, n);
            if (stats.failed > 0) addExample(row, run.runId);
          }
          break;
        }
        case 'refusal': {
          for (const [key, stats] of Object.entries(run.refusedBy ?? {})) {
            const row = rowFor(key);
            row.total += stats.count;
            if (failed) row.failed += stats.count;
            for (const [code, n] of Object.entries(stats.codes)) increment(row.codes, code, n);
            addExample(row, run.runId);
          }
          break;
        }
        case 'capability_gap': {
          for (const [tool, stats] of Object.entries(run.tools)) {
            let gapCalls = 0;
            for (const [code, n] of Object.entries(stats.outcomes)) {
              if (
                code === CODE_UNKNOWN_TOOL ||
                code === 'TOOL_NOT_IN_ALLOWLIST' ||
                code === 'TOOL_NOT_REGISTERED' ||
                code === 'TOOL_DISABLED' ||
                code === 'TOOL_DENIED'
              ) {
                gapCalls += n;
                const row = rowFor(`tool:${tool}`);
                row.total += n;
                row.failed += n;
                increment(row.codes, code, n);
                addExample(row, run.runId);
              }
            }
            if (gapCalls === 0 && stats.failed > 0 && failed) {
              for (const [code, n] of Object.entries(stats.outcomes)) {
                if (code !== 'ok') {
                  const row = rowFor(`tool:${tool}`);
                  row.total += n;
                  row.failed += n;
                  increment(row.codes, code, n);
                  addExample(row, run.runId);
                }
              }
            }
          }
          for (const stats of Object.values(run.refusedBy ?? {})) {
            for (const [code, n] of Object.entries(stats.codes)) {
              if (
                code === CODE_UNKNOWN_TOOL ||
                code === 'TOOL_NOT_IN_ALLOWLIST' ||
                code === HALT_LOOP_DETECTED ||
                code === 'CONVERGENCE_STALLED' ||
                code === 'PLAN_STEP_STALLED'
              ) {
                const row = rowFor(`gap:${code}`);
                row.total += n;
                if (failed) row.failed += n;
                increment(row.codes, code, n);
                addExample(row, run.runId);
              }
            }
          }
          if (
            run.haltCode === HALT_LOOP_DETECTED ||
            run.haltCode === HALT_MAX_STEPS_EXCEEDED ||
            run.haltCode === 'CONVERGENCE_STALLED' ||
            run.haltCode === 'PLAN_STEP_STALLED'
          ) {
            const row = rowFor(`gap:${run.haltCode}`);
            row.total += 1;
            if (failed) row.failed += 1;
            increment(row.codes, run.haltCode, 1);
            addExample(row, run.runId);
          }
          break;
        }
        case 'category':
        case 'haltCode':
        case 'manifest':
        case 'model': {
          const keys =
            groupBy === 'category'
              ? [run.category]
              : groupBy === 'haltCode'
                ? [run.haltCode ?? run.lastModelError?.code ?? NO_KEY]
                : groupBy === 'manifest'
                  ? [run.manifestId ?? NO_KEY]
                  : run.modelIds.length > 0
                    ? run.modelIds
                    : [NO_KEY];
          for (const key of keys) {
            const row = rowFor(key);
            row.total++;
            const share =
              groupBy === 'model'
                ? (run.costByModel?.[key] ?? (keys.length > 0 ? run.costUsd / keys.length : 0))
                : run.costUsd;
            row.costUsd = round(row.costUsd + share);
            if (failed) {
              row.failed++;
              increment(
                row.codes,
                groupBy === 'category' ? (run.haltCode ?? run.lastModelError?.code ?? NO_KEY) : run.category
              );
              addExample(row, run.runId);
            }
          }
          break;
        }
        default: {
          const _exhaustive: never = groupBy;
          throw new Error(`Unhandled report grouping "${String(_exhaustive)}".`);
        }
      }
    }
  }

  const sorted = [...rows.values()]
    .map((row) => ({ ...row, failureRate: row.total === 0 ? 0 : round(row.failed / row.total) }))
    .sort((a, b) => b.failed - a.failed || b.total - a.total || (a.key < b.key ? -1 : 1));
  return {
    groupBy,
    runs: runs.length,
    failedRuns: runs.filter((r) => isFailedCategory(r.category)).length,
    rows: sorted,
    ...(truncated ? { truncated: true } : {}),
  };
};
