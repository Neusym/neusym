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

const files = [];
for (const sub of SCAN_ROOTS) collectTests(join(ROOT, sub), files);
files.sort();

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
