import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCAN_ROOTS = ['core', 'contracts', 'libs', 'drivers', 'kits', 'apps', 'profiles', 'schemas', 'scenarios'];
const VERTICAL_FREE_ROOTS = ['core', 'contracts', 'libs', 'drivers', 'kits', 'apps', 'profiles', 'schemas'];
// profiles-ee/ is the Enterprise twin of profiles/ and gets the same scans. The open-source export
// leaves it out, so it is scanned where it exists.
const OPTIONAL_ROOTS = ['profiles-ee'];

/** The roots both scans read: the fixed ones, plus each optional root `exists(dir)` finds. */
export function domainFreeRoots(exists = (dir) => existsSync(join(ROOT, dir))) {
  const optional = OPTIONAL_ROOTS.filter(exists);
  return { scan: [...SCAN_ROOTS, ...optional], verticalFree: [...VERTICAL_FREE_ROOTS, ...optional] };
}

// Product-specific vocabulary that must never leak into the domain-agnostic platform.
const FORBIDDEN = /\b(factory|maker|prover|warden|keeper|scout|mapper|sales|connector-git|bay\s+[ab])\b/i;

// Coding-vertical vocabulary that must not leak into platform source or manifests (tests may use
// concrete domain examples from coding, law, finance, operations, etc.).
const VERTICAL_CODING_FORBIDDEN =
  /(?:\b(?:coder|pull_request|github|gitlab|claude-code|codex|aider|antigravity|opencode|pytest|vitest|cargo|dockerfile)\b|\brepo:)/i;

function walk(dir, { skipTests = false } = {}) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git' || entry === 'dist') continue;
    if (skipTests && entry === 'test') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, { skipTests }));
    else out.push(full);
  }
  return out;
}

// A package.json's repository, homepage and bugs fields say where the code is hosted (a GitHub URL),
// not what it does, so the scan leaves those three fields out and reads the rest of the manifest.
const HOSTING_FIELDS = ['repository', 'homepage', 'bugs'];

// A Compose file's `dockerfile:` key names the file an image builds from: Compose syntax, like the
// hosting fields, not what the platform does. The scan leaves the key out and reads its value.
const COMPOSE_FILE = /^(?:docker-)?compose(?:\.[\w.-]+)?\.ya?ml$/;

function scanText(file, text = readFileSync(file, 'utf8')) {
  if (COMPOSE_FILE.test(basename(file))) return text.replace(/^(\s*)dockerfile:/gm, '$1');
  if (!file.endsWith('package.json')) return text;
  const pkg = JSON.parse(text);
  for (const field of HOSTING_FIELDS) delete pkg[field];
  return JSON.stringify(pkg, null, 2);
}

/**
 * The domain words in one file's text, as `{ match, rule }`: product vocabulary always, and
 * coding-vertical vocabulary when the file sits under a vertical-free root (`vertical`).
 */
export function domainWords(file, text, { vertical }) {
  const scanned = scanText(file, text);
  const out = [];
  const product = scanned.match(FORBIDDEN);
  if (product) out.push({ match: product[0], rule: 'product-vocab' });
  const coding = vertical ? scanned.match(VERTICAL_CODING_FORBIDDEN) : null;
  if (coding) out.push({ match: coding[0], rule: 'coding-vertical' });
  return out;
}

function main() {
  const roots = domainFreeRoots();
  const hits = [];
  for (const sub of roots.scan) {
    const dir = join(ROOT, sub);
    if (!existsSync(dir)) {
      console.error(`FAIL domain-free check: platform root "${sub}/" does not exist (update SCAN_ROOTS).`);
      process.exit(1);
    }
    for (const file of walk(dir)) {
      for (const h of domainWords(file, readFileSync(file, 'utf8'), { vertical: false })) {
        hits.push({ file: relative(ROOT, file), ...h });
      }
    }
  }

  for (const sub of roots.verticalFree) {
    const dir = join(ROOT, sub);
    for (const file of walk(dir, { skipTests: true })) {
      for (const h of domainWords(file, readFileSync(file, 'utf8'), { vertical: true })) {
        if (h.rule === 'coding-vertical') hits.push({ file: relative(ROOT, file), ...h });
      }
    }
  }

  if (hits.length > 0) {
    console.error('FAIL domain-free check: domain-specific words found in platform:');
    for (const h of hits) console.error(`  - [${h.rule}] ${h.file}: "${h.match}"`);
    process.exit(1);
  }

  console.log(
    `PASS domain-free check (${roots.scan.length} platform roots clean, ${roots.verticalFree.length} core/contract/lib/driver/kit/app roots free of coding-vertical terms).`
  );
}

// Run as a script (npm run check:domain-free, run-check.mjs); check-self-test.mjs imports it.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
