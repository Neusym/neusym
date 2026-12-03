import { parseLeaseTarget, type PathLease } from '@neusym/contract-blackboard';
import type { RunnerArchiveEntry, RunnerSessionArchive } from '@neusym/contract-runner';
import { checkSymbolWriteScope } from '@neusym/lib-workspace-merge';
import { compareText } from '@neusym/sdk';
import { decodeBase64Utf8, isPathCoveredByLeases, sameArchiveEntry } from './parsing.js';

/**
 * The paths (or, under a `symbol-write` lease, the symbols) a run changed outside the lease it held:
 * every path its exported archive changes relative to the tree it started from, after the archives
 * it started from were applied.
 */
export const leaseScopeViolations = (
  heldLease: PathLease,
  archive: RunnerSessionArchive,
  preAppliedEntries: ReadonlyMap<string, RunnerArchiveEntry>,
  preAppliedMayBeAbsent: ReadonlySet<string>,
  preRunSymbolLeaseFiles: Readonly<Record<string, string>>
): string[] => {
  // When the session started from pre-applied archive(s), only paths actually changed or
  // reverted relative to that pre-applied starting tree count as mutations by this run.
  const exportedByPath = new Map<string, RunnerArchiveEntry>(archive.entries.map((e) => [e.path, e]));
  const mutatedPaths = new Set<string>();
  for (const entry of archive.entries) {
    const pre = preAppliedEntries.get(entry.path);
    if (pre === undefined || !sameArchiveEntry(entry, pre)) {
      mutatedPaths.add(entry.path);
    }
  }
  for (const prePath of preAppliedEntries.keys()) {
    if (!exportedByPath.has(prePath) && !preAppliedMayBeAbsent.has(prePath)) {
      mutatedPaths.add(prePath);
    }
  }
  if (heldLease.mode === 'symbol-write') {
    const allowedSymbolsByFile = new Map<string, Set<string>>();
    for (const rawTarget of heldLease.paths) {
      const parsed = parseLeaseTarget(rawTarget);
      if (!parsed.symbol) continue;
      let set = allowedSymbolsByFile.get(parsed.path);
      if (!set) {
        set = new Set<string>();
        allowedSymbolsByFile.set(parsed.path, set);
      }
      set.add(parsed.symbol);
    }
    const violations: string[] = [];
    for (const entryPath of [...mutatedPaths].sort(compareText)) {
      const allowedSymbols = allowedSymbolsByFile.get(entryPath);
      if (!allowedSymbols) {
        violations.push(entryPath);
        continue;
      }
      const afterEntry = exportedByPath.get(entryPath);
      const deleted = !afterEntry || afterEntry.kind === 'deleted';
      const beforeText = preRunSymbolLeaseFiles[entryPath] ?? '';
      const afterText =
        afterEntry && afterEntry.kind === 'file' && afterEntry.contentBase64 !== undefined
          ? (decodeBase64Utf8(afterEntry.contentBase64) ?? '')
          : '';
      const scopeViolations = checkSymbolWriteScope(entryPath, beforeText, afterText, allowedSymbols, {
        deleted,
      });
      violations.push(...scopeViolations);
    }
    return violations;
  }
  return [...mutatedPaths]
    .sort(compareText)
    .filter((entryPath) => !isPathCoveredByLeases(entryPath, heldLease.paths));
};
