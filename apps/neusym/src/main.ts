#!/usr/bin/env node
/**
 * `neusym`: the Neusym CLI under its unscoped package name, so `npx neusym <command>` runs it outside a
 * checkout. Every command lives in @neusym/cli; this file only starts it the way that package's own bin
 * does.
 */
import { defaultFallbackRoot, runCli } from '@neusym/cli';

// The CLI's bin resolves the kits a workspace does not install itself from @neusym/cli's own package
// folder (`defaultFallbackRoot`), found by its package.json wherever the package manager put it; this
// bin passes the same folder.
runCli(process.argv.slice(2), defaultFallbackRoot()).then(
  (result) => {
    console.log(result.stdout);
    process.exitCode = result.exitCode;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
);
