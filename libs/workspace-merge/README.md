# @neusym/lib-workspace-merge

Deterministic 3-way merges of workspace files. When parallel runs each return an archive of their changes and two archives change the same file, the runner merges the file with these functions. `cli-executor` uses them to check that a run changed only the symbols it was allowed to, and `sandbox.integrate_archives` to find an archive that removes or changes an exported symbol another archive still uses.

| Export | What it does |
|---|---|
| `mergeText3Way(base, ours, theirs)` | Line merge (Myers diff3). Edits that do not overlap combine; overlapping or adjacent edits with different results come back as conflicts with their line ranges. |
| `mergeStructured3Way(relPath, base, ours, theirs, extraDrivers?)` | Merge by top-level entity: JSON keys; JavaScript and TypeScript imports, export lists and declarations (decorators and overloads included); top-level units of Python, Go, Rust, YAML and SQL. Comments and blank lines travel with the unit they precede, and untouched text comes out as it was. Other files get the line merge. |
| `extractExportedSymbols`, `diffExportedSymbols` | The symbols a file exports, with a signature and a body digest, and how two versions differ. |
| `checkSymbolWriteScope(relPath, before, after, allowedSymbols)` | The changes that fall outside the symbols a run may touch (deletions, unsupported files and edits to unexported code always do). |
| `BUILTIN_POLYGLOT_DRIVERS`, `findPolyglotDriver`, `*_LANGUAGE_DRIVER` | The built-in language drivers. A deployment that wants a real syntax-tree merge for a language passes its own `StructuredLanguageDriver` in `extraDrivers`. |

`runner@1` names the strategies in `ArchiveConflictStrategy` (`fail`, `text-merge-3way`, `ast-merge-3way`) and keeps the archive format, its digests and `applyArchivesToTree`; this package is the merge code behind the two merging strategies.

## Rules

This is a `libs/*` package (see [ARCHITECTURE.md](../../ARCHITECTURE.md)). It does no I/O and reads no clock or randomness, so the same three inputs always give the same result. It depends only on `@neusym/sdk` (for `sha256Hex`).
