#!/usr/bin/env node
/**
 * `neusym`: the Neusym CLI under its unscoped package name, so `npx neusym <command>` runs it outside a
 * checkout. Every command lives in @neusym/cli; this file only starts it the way that package's own bin
 * does.
 */
import { fileURLToPath } from 'node:url';
import { runCli } from '@neusym/cli';

// The CLI's bin passes the folder that holds its node_modules as the fallback root for kits a workspace
// does not install itself. From here that is the same folder: four levels above @neusym/cli's entry file.
const fallbackRoot = fileURLToPath(new URL('../../../..', import.meta.resolve('@neusym/cli')));

runCli(process.argv.slice(2), fallbackRoot).then(
  (result) => {
    console.log(result.stdout);
    process.exitCode = result.exitCode;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
);
