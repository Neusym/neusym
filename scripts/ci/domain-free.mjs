import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCAN_ROOTS = ['core', 'contracts', 'engines', 'kits', 'apps', 'profiles', 'schemas', 'scenarios'];

// Product-specific vocabulary that must never leak into the domain-agnostic platform.
const FORBIDDEN = /\b(factory|maker|prover|warden|keeper|scout|mapper|sales|connector-git|bay\s+[ab])\b/i;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git' || entry === 'dist') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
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
    if (m) hits.push({ file: relative(ROOT, file), match: m[0] });
  }
}

if (hits.length > 0) {
  console.error('FAIL domain-free check: product-specific words found in platform:');
  for (const h of hits) console.error(`  - ${h.file}: "${h.match}"`);
  process.exit(1);
}

console.log(`PASS domain-free check (${SCAN_ROOTS.length} platform roots clean).`);
