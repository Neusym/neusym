import { packageRoot } from '@neusym/loader';

// Where the `neusym` bins resolve the packages a workspace does not install itself (`fallbackRoot`):
// @neusym/cli's own package folder, found by its package.json rather than by counting folders up from
// the built file, so it is right in a checkout (apps/cli), installed (node_modules/@neusym/cli, also
// nested under another package or in a pnpm store), and whatever depth the build puts the file at.
// Resolving from the package folder also reaches the CLI's own nested node_modules, where a package
// manager puts the CLI's dependencies when their versions clash with the project's.

/**
 * The fallback root the `neusym` bins (@neusym/cli's and the unscoped `neusym` package's) pass to
 * `runCli`: @neusym/cli's package folder, wherever it is installed.
 */
export function defaultFallbackRoot(): string {
  return packageRoot(import.meta.url, '@neusym/cli');
}
