import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ARCH_PATH = join(ROOT, 'ARCHITECTURE.md');
const mode = process.argv.includes('--write') ? 'write' : 'check';

function readJson(rel) {
  return JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));
}

function listDirs(rel) {
  return readdirSync(join(ROOT, rel))
    .filter((n) => statSync(join(ROOT, rel, n)).isDirectory())
    .sort();
}

// The section folders under kits/, in catalog order.
const KIT_SECTIONS = ['runtime', 'tasks', 'knowledge', 'model', 'reasoning', 'permissions', 'tools', 'collaboration', 'assurance'];
const LEVELS = ['review', 'draft', 'execute', 'commit'];

// Generated from the platform level policy, contracts/levels/contract.json (never names kit ids)
function summarizeLevel(spec) {
  const code1 = (x) => `\`${x}\``;
  const phaseGroups = (phases) => {
    const groups = new Map();
    for (const p of phases) {
      const key = `${p.point}[${p.kind}]`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p.phase);
    }
    return [...groups].map(([key, list]) => code1(list.length === 1 ? `${key}:${list[0]}` : `${key}:{${list.join(',')}}`));
  };
  const parts = [];
  if (spec.ports.length) parts.push(`ports: ${spec.ports.map(code1).join(', ')}`);
  if (spec.authorities.length) parts.push(`authority: ${spec.authorities.map(code1).join(', ')}`);
  const always = phaseGroups(spec.phases.filter((p) => !p.whenRun));
  const whenRun = phaseGroups(spec.phases.filter((p) => p.whenRun));
  if (always.length || whenRun.length) {
    parts.push(
      `phases: ${[...always, ...(whenRun.length ? [`when run: ${whenRun.join(', ')}`] : [])].join(', ')}`
    );
  }
  return parts.join(' · ');
}
const LEVEL_POLICY = readJson('contracts/levels/contract.json').levels;
const LEVEL_SOCKET_SUMMARY = Object.fromEntries(LEVELS.map((level) => [level, summarizeLevel(LEVEL_POLICY[level])]));

// Catalog entries that are not kits: they are engines or product connectors.
const BOUNDARY_FAMILIES = [
  { family: 'store-<engine>', location: 'engines/store/*' },
  { family: 'model-<provider>', location: 'engines/model/*' },
  { family: 'connector-<system>', location: 'examples/demo-product/connectors/* (or external product repos)' },
];

// Every kit: kits/<section>/<kit-id>/kit.json
function loadKits() {
  const kits = [];
  for (const section of KIT_SECTIONS) {
    for (const dir of listDirs(`kits/${section}`)) {
      const manifest = readJson(`kits/${section}/${dir}/kit.json`);
      kits.push({ section, manifest, built: existsSync(join(ROOT, 'kits', section, dir, 'src')) });
    }
  }
  return kits;
}
const KITS = loadKits();
const code = (ids) => (ids.length ? ids.map((x) => `\`${x}\``).join(', ') : '—');

// 1. Kits by section: the folder layout, one row per section
function buildKitsTable() {
  const title = (sec) => sec.charAt(0).toUpperCase() + sec.slice(1);
  const rows = [
    '| Section (`kits/<section>/`) | Kits | Built | Designed, not built | Optional or shelved |',
    '|---|---:|---|---|---|',
  ];
  let built = 0;
  let designed = 0;
  let planned = 0;
  for (const section of KIT_SECTIONS) {
    const inSection = KITS.filter((k) => k.section === section);
    const b = inSection.filter((k) => k.built).map((k) => k.manifest.id);
    const d = inSection.filter((k) => !k.built && !k.manifest.status).map((k) => k.manifest.id);
    const o = inSection
      .filter((k) => k.manifest.status)
      .map((k) => (k.manifest.status === 'shelved' ? `\`${k.manifest.id}\` *(shelved)*` : `\`${k.manifest.id}\``));
    built += b.length;
    designed += d.length;
    planned += o.length;
    rows.push(`| \`${section}\` (${title(section)}) | ${inSection.length} | ${code(b)} | ${code(d)} | ${o.length ? o.join(', ') : '—'} |`);
  }
  const famCount = BOUNDARY_FAMILIES.length;
  rows.push('');
  rows.push(
    `**Catalog accounting (auto-checked):** **${built}** kits built + **${designed}** designed + **${planned}** optional or shelved = **${KITS.length}** kits in \`kits/\`, + **${famCount}** boundary families that are not kits (${BOUNDARY_FAMILIES.map((f) => `\`${f.family.replace(/<.*>/, '*')}\``).join(', ')}) = **${KITS.length + famCount}** total v5 catalog entries.`
  );
  return rows.join('\n');
}

// Scenario ids that an acceptance test actually runs: a test whose title starts with the id
// (`it('v5-06: ...')`) in scenarios/test/*.test.ts. Only these count as proven.
function loadProvenScenarioIds() {
  const dir = join(ROOT, 'scenarios', 'test');
  const ids = new Set();
  if (!existsSync(dir)) return ids;
  const titled = /^\s*it\(\s*['"`](v5-\d+)\b/gm;
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.test.ts'))) {
    const src = readFileSync(join(dir, file), 'utf8');
    for (const m of src.matchAll(titled)) ids.add(m[1]);
  }
  return ids;
}

// 2. Levels and sockets: levels list required sockets (never kit ids); kits state `needs.minLevel`
function buildLevelsTable() {
  const catalog = readJson('scenarios/catalog.json');
  const proven = loadProvenScenarioIds();
  const active = KITS.filter((k) => !k.manifest.status);
  const rows = [
    '| Level | Required sockets (cumulative, kernel-checked) | Kits available from this level (`"needs.minLevel"`) | Target scenarios (catalog) | Proven by an acceptance test |',
    '|---|---|---|---|---|',
  ];
  for (const level of LEVELS) {
    const fromHere = active.filter((k) => k.manifest.needs?.minLevel === level).map((k) => k.manifest.id);
    const scns = catalog.scenarios.filter((s) => s.level === level).map((s) => s.id);
    const done = scns.filter((id) => proven.has(id));
    rows.push(`| \`${level}\` | ${LEVEL_SOCKET_SUMMARY[level]} | ${code(fromHere)} | ${code(scns)} | ${code(done)} |`);
  }
  const byGroup = {};
  for (const s of catalog.scenarios) byGroup[s.group] = (byGroup[s.group] || 0) + 1;
  const base = byGroup.base || 0;
  const cap = byGroup.capability || 0;
  const know = byGroup.knowledge || 0;
  rows.push('');
  rows.push(
    `**Scenario milestones (from \`scenarios/catalog.json\`):** core level scenarios = **${base}** · plug-in kits = **+${cap}** (${base + cap}) · knowledge & governance kits = **+${know}** (${base + cap + know}) · optional kits = **+${byGroup.extension || 0}** (**${catalog.total}** total). **Proven by an acceptance test so far: ${proven.size} / ${catalog.total}** (a scenario counts once a test in \`scenarios/test/\` is titled with its id).`
  );
  return rows.join('\n');
}

// 3. Build Engines table (all 12 unified ports)
function buildEnginesTable() {
  const rows = [
    '| Port | Drivers | Network | Engine port & capability deps | Contract rules |',
    '|---|---|---|---|---|',
  ];
  for (const port of listDirs('engines')) {
    const contract = readJson(`contracts/${port}/contract.json`);
    const drivers = listDirs(`engines/${port}`).map((d) => readJson(`engines/${port}/${d}/engine.json`));
    const dList = drivers.map((e) => `\`${e.id}\` (${e.profile})`).join('<br>');
    const netList = drivers.filter((e) => e.network).map((e) => `\`${e.id}\``).join(', ') || 'none';
    const deps = drivers
      .flatMap((e) =>
        (e.requires || []).map((reqPort) => {
          const caps = e.requiresCapabilities?.[reqPort];
          return caps?.length
            ? `\`${e.id}\` → \`${reqPort}\` [${caps.join(', ')}]`
            : `\`${e.id}\` → \`${reqPort}\``;
        })
      )
      .join('<br>') || '—';
    const rules = contract.rules.length ? contract.rules.join(', ') : '—';
    rows.push(`| \`${port}@1\` | ${dList} | ${netList} | ${deps} | ${rules} |`);
  }
  return rows.join('\n');
}

const blocks = {
  KITS: buildKitsTable(),
  LEVELS: buildLevelsTable(),
  ENGINES: buildEnginesTable(),
};

let doc = readFileSync(ARCH_PATH, 'utf8');
let updated = doc;

for (const [name, content] of Object.entries(blocks)) {
  const re = new RegExp(`(<!-- BEGIN:AUTO:${name} -->)[\\s\\S]*?(<!-- END:AUTO:${name} -->)`, 'g');
  if (!re.test(updated)) {
    console.error(`FAIL sync-docs: missing marker <!-- BEGIN:AUTO:${name} --> in ARCHITECTURE.md`);
    process.exit(1);
  }
  updated = updated.replace(re, `$1\n${content}\n$2`);
}

if (mode === 'write') {
  writeFileSync(ARCH_PATH, updated, 'utf8');
  console.log('SYNCED ARCHITECTURE.md tables from JSON manifests.');
} else if (updated !== doc) {
  console.error('FAIL sync-docs: ARCHITECTURE.md tables are stale. Run `npm run sync:docs`.');
  process.exit(1);
} else {
  console.log('PASS sync-docs: ARCHITECTURE.md tables match JSON manifests.');
}
