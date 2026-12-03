import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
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
const KIT_SECTIONS = ['runtime', 'tasks', 'knowledge', 'model', 'reasoning', 'safety', 'tools', 'collaboration', 'assurance'];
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

// Catalog entries that are not kits: they are drivers or product connectors.
const BOUNDARY_FAMILIES = [
  { family: 'store-<driver>', location: 'drivers/store/*' },
  { family: 'model-<provider>', location: 'drivers/model/*' },
  { family: 'connector-<system>', location: 'examples/demo-product/connectors/* (or external product repos)' },
];

// Every kit: kits/<section>/<kit-id>/kit.json
function loadKits() {
  const kits = [];
  for (const section of KIT_SECTIONS) {
    // A section with no kits has no folder (the open-source export has no model/).
    if (!existsSync(join(ROOT, 'kits', section))) continue;
    for (const dir of listDirs(`kits/${section}`)) {
      const manifest = readJson(`kits/${section}/${dir}/kit.json`);
      kits.push({ section, dir, rel: `kits/${section}/${dir}`, manifest, built: existsSync(join(ROOT, 'kits', section, dir, 'src')) });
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

// 3. Drivers table: one row per driver port
function buildDriversTable() {
  const rows = [
    '| Port | Drivers | Network | Driver port & capability deps | Contract rules |',
    '|---|---|---|---|---|',
  ];
  for (const port of listDirs('drivers')) {
    const contract = readJson(`contracts/${port}/contract.json`);
    const drivers = listDirs(`drivers/${port}`).map((d) => readJson(`drivers/${port}/${d}/driver.json`));
    const dList = drivers.map((e) => `\`${e.id}\` (${e.profile}${e.preview ? ', preview' : ''})`).join('<br>');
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

// ---------------------------------------------------------------------------
// Catalog facts. Counts in the docs come only from here: the catalogs below, the editions
// breakdown and the README repository tree are generated, and no other doc states a count.
// ---------------------------------------------------------------------------
// The open-source export has no editions.json and no EE packages: every package there is Apache-2.0,
// and the editions guide keeps the monorepo's breakdown (it describes both editions).
const EDITIONS = existsSync(join(ROOT, 'scripts/release/editions.json')) ? readJson('scripts/release/editions.json') : null;
const EE_DIRS = new Set(EDITIONS?.eePackages ?? []);
const editionOf = (rel) => (EE_DIRS.has(rel) ? 'Enterprise' : 'Apache-2.0');
const byId = (a, b) => a.manifest.id.localeCompare(b.manifest.id);

/** Workspace package folders from the root package.json globs (one `*` per segment). */
function loadWorkspacePackages() {
  const out = [];
  for (const pattern of readJson('package.json').workspaces ?? []) {
    let current = [''];
    for (const seg of pattern.split('/')) {
      const next = [];
      for (const base of current) {
        if (seg === '*') {
          if (existsSync(join(ROOT, base))) for (const d of listDirs(base)) next.push(base ? `${base}/${d}` : d);
        } else {
          const p = base ? `${base}/${seg}` : seg;
          if (existsSync(join(ROOT, p)) && statSync(join(ROOT, p)).isDirectory()) next.push(p);
        }
      }
      current = next;
    }
    for (const rel of current) {
      if (existsSync(join(ROOT, rel, 'package.json'))) out.push({ rel, pkg: readJson(`${rel}/package.json`) });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}
const PACKAGES = loadWorkspacePackages();
const packageEdition = (p) => (p.pkg.private === true ? 'private' : EE_DIRS.has(p.rel) ? 'ee' : 'oss');

const DRIVER_PORTS = listDirs('drivers');
const DRIVERS = DRIVER_PORTS.flatMap((port) =>
  listDirs(`drivers/${port}`).map((dir) => ({
    port,
    dir,
    rel: `drivers/${port}/${dir}`,
    manifest: readJson(`drivers/${port}/${dir}/driver.json`),
  }))
);
const LIBS = PACKAGES.filter((p) => p.rel.startsWith('libs/'));
const CORE_VOCABULARIES = ['levels', 'points', 'events'];
const CONTRACTS = listDirs('contracts')
  .filter((c) => existsSync(join(ROOT, 'contracts', c, 'contract.json')))
  .map((id) => ({ id, manifest: readJson(`contracts/${id}/contract.json`) }));
const DRIVER_PORT_CONTRACTS = CONTRACTS.filter((c) => DRIVER_PORTS.includes(c.id));
const KIT_PORT_CONTRACTS = CONTRACTS.filter((c) => !DRIVER_PORTS.includes(c.id) && !CORE_VOCABULARIES.includes(c.id));
const USED_SECTIONS = KIT_SECTIONS.filter((s) => KITS.some((k) => k.section === s));

/** "**N** `Apache-2.0` · **M** Enterprise", without the Enterprise part where there is none (the export). */
function editionSplit(oss, ee) {
  return ee > 0 ? `**${oss}** \`Apache-2.0\` · **${ee}** Enterprise` : `all \`Apache-2.0\``;
}

function kitStatus(k) {
  if (k.manifest.status === 'shelved') return 'Shelved';
  if (k.manifest.status === 'optional') return 'Optional';
  return k.built ? 'Built' : 'Designed';
}

// 4. kits/README.md: the kit catalog
function buildKitsCatalog() {
  const notBuilt = KITS.filter((k) => kitStatus(k) !== 'Built');
  const oss = KITS.filter((k) => editionOf(k.rel) === 'Apache-2.0').length;
  const extra = notBuilt.length
    ? ` + ${notBuilt.map((k) => `**1** ${kitStatus(k).toLowerCase()} (\`${k.manifest.id}\`)`).join(' + ')}`
    : '';
  const rows = [
    `> **Inventory:** **${KITS.length - notBuilt.length}** built kits${extra} = **${KITS.length}** kits across **${USED_SECTIONS.length}** sections (${editionSplit(oss, KITS.length - oss)}).`,
    '',
    '| Section | Kit | Status | Edition | Min Level | Provides |',
    '|---|---|---|---|---|---|',
  ];
  for (const section of KIT_SECTIONS) {
    for (const k of KITS.filter((x) => x.section === section).sort(byId)) {
      rows.push(
        `| \`${section}\` | [\`${k.manifest.id}\`](./${section}/${k.dir}/README.md) | ${kitStatus(k)} | ${editionOf(k.rel)} | \`${k.manifest.needs?.minLevel ?? 'review'}\` | ${code(k.manifest.provides ?? [])} |`
      );
    }
  }
  return rows.join('\n');
}

// 5. drivers/README.md: the driver catalog
function buildDriversCatalog() {
  const oss = DRIVERS.filter((d) => editionOf(d.rel) === 'Apache-2.0').length;
  const rows = [
    `> **Inventory:** **${DRIVERS.length}** built drivers across **${DRIVER_PORTS.length}** driver ports (${editionSplit(oss, DRIVERS.length - oss)}).`,
    '',
    '| Port | Driver | Status | Edition | Profile | Network | Capabilities |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const d of DRIVERS) {
    const m = d.manifest;
    rows.push(
      `| \`${d.port}@1\` | [\`${m.id}\`](./${d.port}/${d.dir}/README.md) | ${m.preview ? 'Preview' : 'Built'} | ${editionOf(d.rel)} | \`${m.profile}\` | ${m.network ? 'Yes' : 'No'} | ${code(m.capabilities ?? [])} |`
    );
  }
  return rows.join('\n');
}

// 6. contracts/README.md: the contract catalog
function buildContractsCatalog() {
  const rows = [
    `> **Inventory:** **${CONTRACTS.length}** contract packages (all \`Apache-2.0\`): **${DRIVER_PORT_CONTRACTS.length}** driver port contracts, **${KIT_PORT_CONTRACTS.length}** kit port contracts, \`levels\` (\`Z5–Z8\`), \`points\`, and \`events\`.`,
    '',
    '| Contract | Port | Kind | Rules | Owned Points | Owned Events | Suite |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const c of CONTRACTS) {
    const m = c.manifest;
    rows.push(
      `| [\`${c.id}\`](./${c.id}/README.md) | ${m.port ? `\`${m.port}\`` : '—'} | \`${m.kind}\` | ${code(m.rules ?? [])} | ${code((m.points ?? []).map((p) => p.point))} | ${code((m.events ?? []).map((e) => e.type))} | ${m.hasContractSuite ? 'Yes' : 'No'} |`
    );
  }
  return rows.join('\n');
}

// 7. docs/guides/open-core-editions.md: the package breakdown by layer and edition
const LAYERS = [
  { name: 'Core (`core/*`)', match: (rel) => rel.startsWith('core/') },
  { name: 'Contracts (`contracts/*`)', match: (rel) => rel.startsWith('contracts/') },
  { name: 'Libs (`libs/*`)', match: (rel) => rel.startsWith('libs/') },
  { name: 'Apps (`apps/*`)', match: (rel) => rel.startsWith('apps/') },
  { name: 'Profiles (`profiles*`)', match: (rel) => rel.startsWith('profiles') },
  { name: 'Drivers (`drivers/*/*`)', match: (rel) => rel.startsWith('drivers/') },
  { name: 'Kits (`kits/*/*`)', match: (rel) => rel.startsWith('kits/') },
  { name: 'Examples & Scenarios', match: (rel) => rel.startsWith('examples/') || rel === 'scenarios' },
];
function buildEditionsBreakdown() {
  const names = (list) => (list.length && list.length <= 5 ? ` (${list.map((p) => `\`${p.pkg.name}\``).join(', ')})` : '');
  const rows = [
    '| Layer | Total | Open Source (`Apache-2.0`) | Enterprise Edition (Commercial) | Private |',
    '|---|---:|---:|---:|---:|',
  ];
  const totals = { all: 0, oss: 0, ee: 0, private: 0 };
  for (const layer of LAYERS) {
    const pkgs = PACKAGES.filter((p) => layer.match(p.rel));
    const by = (e) => pkgs.filter((p) => packageEdition(p) === e);
    const [oss, ee, priv] = [by('oss'), by('ee'), by('private')];
    totals.all += pkgs.length;
    totals.oss += oss.length;
    totals.ee += ee.length;
    totals.private += priv.length;
    const cell = (list) => (list.length ? `**${list.length}**${names(list)}` : '0');
    rows.push(`| **${layer.name}** | **${pkgs.length}** | ${cell(oss)} | ${cell(ee)} | ${cell(priv)} |`);
  }
  rows.push(`| **Total** | **${totals.all}** | **${totals.oss}** | **${totals.ee}** | **${totals.private}** |`);
  return rows.join('\n');
}

// 8. docs/guides/open-core-editions.md: what the open-source edition contains
function buildOssSummary() {
  const ossKits = KITS.filter((k) => editionOf(k.rel) === 'Apache-2.0');
  const ossDrivers = DRIVERS.filter((d) => editionOf(d.rel) === 'Apache-2.0');
  const ossOf = (prefix) => PACKAGES.filter((p) => p.rel.startsWith(prefix) && packageEdition(p) === 'oss');
  const driversByPort = DRIVER_PORTS.map((port) => {
    const ds = ossDrivers.filter((d) => d.port === port).map((d) => d.dir);
    return ds.length === 0 ? null : ds.length === 1 ? `\`${port}/${ds[0]}\`` : `\`${port}/{${ds.join(',')}}\``;
  }).filter(Boolean);
  const lines = [
    `- **Core:** ${ossOf('core/').map((p) => `\`${p.rel}\``).join(', ')}`,
    `- **Contracts:** every package in \`contracts/*\``,
    `- **Libs:** ${ossOf('libs/').map((p) => `\`${p.rel}\` (\`${p.pkg.name}\`)`).join(', ')}`,
    `- **Apps:** ${ossOf('apps/').map((p) => `\`${p.rel}\` (\`${p.pkg.name}\`)`).join(', ')}`,
    `- **Profiles:** ${ossOf('profiles').map((p) => `\`${p.rel}\` (\`${p.pkg.name}\`)`).join(', ')}`,
    `- **Drivers:** ${driversByPort.join(', ')}`,
    '- **Kits:**',
  ];
  for (const section of KIT_SECTIONS) {
    const inSection = ossKits.filter((k) => k.section === section).sort(byId);
    if (inSection.length === 0) continue;
    const ids = inSection.map((k) => `\`${k.manifest.id}\`${kitStatus(k) === 'Built' ? '' : ` *(${kitStatus(k).toLowerCase()})*`}`);
    lines.push(`  - *${section.charAt(0).toUpperCase() + section.slice(1)}:* ${ids.join(', ')}`);
  }
  return lines.join('\n');
}

// README.md repository tree: the counts in the contracts, libs, drivers, kits and scenarios lines.
function syncReadmeTree(text) {
  const catalog = readJson('scenarios/catalog.json');
  const edits = [
    [/^(├── contracts\/.*?)\d+ open contract packages[^\n]*$/m, `$1${CONTRACTS.length} open contract packages (Apache-2.0)`],
    [/^(├── libs\/.*?)\d+ shared librar(?:y|ies)\b/m, `$1${LIBS.length} shared ${LIBS.length === 1 ? 'library' : 'libraries'}`],
    [/^(├── drivers\/.*?)\d+ (built )?drivers across \d+ [a-z ]*ports[^\n]*$/m, `$1${DRIVERS.length} drivers across ${DRIVER_PORTS.length} driver ports`],
    [/^(├── kits\/.*?)\d+ kits[^\n]*? in \d+ sections:$/m, `$1${KITS.length} kits in ${USED_SECTIONS.length} sections:`],
    [
      /^(├── scenarios\/.*?)\d+ catalog scenarios[^+]*\+ \d+ platform proofs/m,
      `$1${catalog.total} catalog scenarios + ${(catalog.platformProofs ?? []).length} platform proofs`,
    ],
  ];
  // The licensing section's package split, in the monorepo only: the open-source export keeps the
  // monorepo's figures there, as the editions guide does, since it describes both editions.
  if (EDITIONS) {
    const count = (edition) => PACKAGES.filter((p) => packageEdition(p) === edition).length;
    edits.push([
      /^Every package is either open source or Enterprise: \*\*\d+\*\* open source \(`Apache-2\.0`\) and \*\*\d+\*\* Enterprise \(`LICENSE-EE`\), besides \d+ private/m,
      `Every package is either open source or Enterprise: **${count('oss')}** open source (\`Apache-2.0\`) and **${count('ee')}** Enterprise (\`LICENSE-EE\`), besides ${count('private')} private`,
    ]);
  }
  let out = text;
  for (const [re, rep] of edits) {
    if (!re.test(out)) {
      console.error(`FAIL sync-docs: README.md has no line matching ${re}`);
      process.exit(1);
    }
    out = out.replace(re, rep);
  }
  return out;
}

const TARGETS = [
  {
    file: 'ARCHITECTURE.md',
    blocks: { KITS: buildKitsTable(), LEVELS: buildLevelsTable(), DRIVERS: buildDriversTable() },
  },
  { file: 'kits/README.md', blocks: { KITS_CATALOG: buildKitsCatalog() } },
  { file: 'drivers/README.md', blocks: { DRIVERS_CATALOG: buildDriversCatalog() } },
  { file: 'contracts/README.md', blocks: { CONTRACTS_CATALOG: buildContractsCatalog() } },
  ...(EDITIONS
    ? [
        {
          file: 'docs/guides/open-core-editions.md',
          blocks: { EDITIONS_BREAKDOWN: buildEditionsBreakdown(), OSS_SUMMARY: buildOssSummary() },
        },
      ]
    : []),
  { file: 'README.md', blocks: {}, transform: syncReadmeTree },
];

const stale = [];
for (const target of TARGETS) {
  const path = join(ROOT, target.file);
  const doc = readFileSync(path, 'utf8');
  let updated = doc;
  for (const [name, content] of Object.entries(target.blocks)) {
    const re = new RegExp(`(<!-- BEGIN:AUTO:${name} -->)[\\s\\S]*?(<!-- END:AUTO:${name} -->)`, 'g');
    if (!re.test(updated)) {
      console.error(`FAIL sync-docs: missing marker <!-- BEGIN:AUTO:${name} --> in ${target.file}`);
      process.exit(1);
    }
    updated = updated.replace(re, () => `<!-- BEGIN:AUTO:${name} -->\n${content}\n<!-- END:AUTO:${name} -->`);
  }
  if (target.transform) updated = target.transform(updated);
  if (updated !== doc) {
    stale.push(target.file);
    if (mode === 'write') writeFileSync(path, updated, 'utf8');
  }
}

const files = TARGETS.map((t) => t.file).join(', ');
if (mode === 'write') {
  console.log(`SYNCED generated tables and counts (${stale.length ? stale.join(', ') : 'no changes'}).`);
} else if (stale.length) {
  console.error(`FAIL sync-docs: generated tables or counts are stale in ${stale.join(', ')}. Run \`npm run sync:docs\`.`);
  process.exit(1);
} else {
  console.log(`PASS sync-docs: generated tables and counts match the manifests (${files}).`);
}
