import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCAN_ROOTS = ['core', 'contracts', 'engines', 'kits', 'apps', 'profiles', 'schemas', 'scenarios'];
const VERTICAL_FREE_ROOTS = ['core', 'contracts', 'engines', 'kits', 'apps', 'profiles', 'schemas'];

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

const hits = [];
for (const sub of SCAN_ROOTS) {
  const dir = join(ROOT, sub);
  if (!existsSync(dir)) {
    console.error(`FAIL domain-free check: platform root "${sub}/" does not exist (update SCAN_ROOTS).`);
    process.exit(1);
  }
  for (const file of walk(dir)) {
    const text = readFileSync(file, 'utf8');
    const m = text.match(FORBIDDEN);
    if (m) hits.push({ file: relative(ROOT, file), match: m[0], rule: 'product-vocab' });
  }
}

for (const sub of VERTICAL_FREE_ROOTS) {
  const dir = join(ROOT, sub);
  for (const file of walk(dir, { skipTests: true })) {
    const text = readFileSync(file, 'utf8');
    const m = text.match(VERTICAL_CODING_FORBIDDEN);
    if (m) hits.push({ file: relative(ROOT, file), match: m[0], rule: 'coding-vertical' });
  }
}

if (hits.length > 0) {
  console.error('FAIL domain-free check: domain-specific words found in platform:');
  for (const h of hits) console.error(`  - [${h.rule}] ${h.file}: "${h.match}"`);
  process.exit(1);
}

console.log(
  `PASS domain-free check (${SCAN_ROOTS.length} platform roots clean, ${VERTICAL_FREE_ROOTS.length} core/kit/contract/engine/app roots free of coding-vertical terms).`
);
