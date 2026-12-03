import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCAN_ROOTS = ['core', 'contracts', 'libs', 'drivers', 'kits', 'scenarios', 'apps', 'examples'];

function collectTests(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectTests(full, out);
    } else if (full.includes('/dist/test/') && entry.endsWith('.test.js')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Whether the compiled test `<pkg>/dist/test/<rel>.test.js` still has its source `<pkg>/test/<rel>.test.ts`.
 * `tsc -b` never deletes outputs, so a test that was moved or deleted keeps its compiled copy in dist/
 * until a clean build; running that copy would test code that is gone.
 */
function hasSource(compiled) {
  const at = compiled.lastIndexOf('/dist/test/');
  const stem = join(compiled.slice(0, at), 'test', compiled.slice(at + '/dist/test/'.length)).replace(/\.js$/, '');
  return existsSync(`${stem}.ts`) || existsSync(`${stem}.tsx`) || existsSync(`${stem}.mts`);
}

const compiled = [];
for (const sub of SCAN_ROOTS) collectTests(join(ROOT, sub), compiled);
const files = compiled.filter(hasSource).sort();
const orphaned = compiled.filter((f) => !hasSource(f)).sort();
if (orphaned.length > 0) {
  console.error(`Not running ${orphaned.length} compiled test(s) whose source is gone (a clean build removes them):`);
  for (const f of orphaned) console.error(`  ${f.slice(ROOT.length)}`);
}

if (files.length === 0) {
  console.error('No compiled test files found under dist/test/. Run `npm run build` first.');
  process.exit(1);
}

const failOnSkip = process.argv.includes('--fail-on-skip') || process.env.NEUSYM_FAIL_ON_SKIP === '1';
const env = failOnSkip
  ? {
      ...process.env,
      NEUSYM_FAIL_ON_SKIP: '1',
      NEUSYM_REQUIRE_POSTGRES: '1',
      NEUSYM_REQUIRE_DOCKER: '1',
    }
  : process.env;

execFileSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env });
