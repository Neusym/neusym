/**
 * Deterministic 3-way merges of workspace files, used where parallel runs' changes to one file are
 * reconciled (`runner@1` archives under `archiveConflictStrategy`, `sandbox.integrate_archives`) and
 * where a run's edits are checked against the symbols it may touch. Pure code: no I/O, no clock.
 */
export { mergeText3Way, type TextMerge3WayResult, type TextMergeConflict } from './text-merge.js';
export {
  BUILTIN_POLYGLOT_DRIVERS,
  checkSymbolWriteScope,
  diffExportedSymbols,
  extractExportedSymbols,
  findPolyglotDriver,
  GO_LANGUAGE_DRIVER,
  mergeStructured3Way,
  PYTHON_LANGUAGE_DRIVER,
  RUST_LANGUAGE_DRIVER,
  SQL_LANGUAGE_DRIVER,
  YAML_LANGUAGE_DRIVER,
  type ExportedSymbolDescriptor,
  type StructuredLanguageDriver,
  type StructuredMerge3WayResult,
  type StructuredMergeConflict,
  type StructuredMergeStrategy,
  type SymbolDiffEntry,
} from './structured-merge.js';
