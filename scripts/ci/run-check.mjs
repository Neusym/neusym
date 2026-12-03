import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSourceFile, parseForbiddenGlobals } from './source-scan.mjs';
import { checkFileLines, checkKitLayout } from './kit-layout.mjs';
import { portMethodsWithoutContext } from './port-methods.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const errors = [];

function fail(msg) {
  errors.push(msg);
}
function readJson(rel) {
  return JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));
}
function listDirs(rel) {
  return readdirSync(join(ROOT, rel))
    .filter((n) => statSync(join(ROOT, rel, n)).isDirectory())
    .sort();
}

// -------------------------------------------------------------------------
// Lightweight JSON Schema validator (supports all keywords used in schemas/ and configSchema)
// -------------------------------------------------------------------------
function validateSchema(schema, value, filePath, ptr = '$') {
  if (schema.enum && !schema.enum.includes(value)) {
    fail(`${filePath} (${ptr}): value ${JSON.stringify(value)} not in enum [${schema.enum.join(', ')}]`);
    return;
  }
  if (schema.type) {
    const ok =
      (schema.type === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) ||
      (schema.type === 'array' && Array.isArray(value)) ||
      (schema.type === 'string' && typeof value === 'string') ||
      (schema.type === 'boolean' && typeof value === 'boolean') ||
      (schema.type === 'integer' && typeof value === 'number' && Number.isInteger(value)) ||
      (schema.type === 'number' && typeof value === 'number' && Number.isFinite(value));
    if (!ok) {
      fail(`${filePath} (${ptr}): expected ${schema.type}, got ${Array.isArray(value) ? 'array' : typeof value}`);
      return;
    }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      fail(`${filePath} (${ptr}): length ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      fail(`${filePath} (${ptr}): length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      fail(`${filePath} (${ptr}): "${value}" does not match pattern ${schema.pattern}`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      fail(`${filePath} (${ptr}): ${value} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      fail(`${filePath} (${ptr}): ${value} > maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value) && schema.minItems !== undefined && value.length < schema.minItems) {
    fail(`${filePath} (${ptr}): ${value.length} items < minItems ${schema.minItems}`);
  }
  if (Array.isArray(value) && schema.maxItems !== undefined && value.length > schema.maxItems) {
    fail(`${filePath} (${ptr}): ${value.length} items > maxItems ${schema.maxItems}`);
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      validateSchema(schema.items, value[i], filePath, `${ptr}[${i}]`);
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const req of schema.required || []) {
      if (!(req in value)) fail(`${filePath} (${ptr}): missing required property "${req}"`);
    }
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (k in props) {
        validateSchema(props[k], v, filePath, `${ptr}.${k}`);
      } else if (schema.additionalProperties === false) {
        fail(`${filePath} (${ptr}): unexpected property "${k}"`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateSchema(schema.additionalProperties, v, filePath, `${ptr}.${k}`);
      }
    }
  }
}

function validateConfigSchemaDefaults(configSchema, filePath, ptr = '$.configSchema') {
  const checkProp = (propSchema, propPtr) => {
    if (!propSchema || typeof propSchema !== 'object') return;
    if ('default' in propSchema && propSchema.default !== undefined) {
      validateSchema(propSchema, propSchema.default, filePath, `${propPtr}.default`);
    }
    if (propSchema.items) checkProp(propSchema.items, `${propPtr}.items`);
    if (propSchema.properties) {
      for (const [k, child] of Object.entries(propSchema.properties)) {
        checkProp(child, `${propPtr}.properties.${k}`);
      }
    }
    if (propSchema.additionalProperties && typeof propSchema.additionalProperties === 'object') {
      checkProp(propSchema.additionalProperties, `${propPtr}.additionalProperties`);
    }
  };
  const props = configSchema?.properties || {};
  for (const [k, propSchema] of Object.entries(props)) {
    checkProp(propSchema, `${ptr}.properties.${k}`);
  }
}

function validateConfigValueAgainstSchema(configSchema, value, filePath, ptr) {
  // Apply defaults before checking required fields, matching runtime validateConfig
  const merged = { ...(value || {}) };
  for (const [k, prop] of Object.entries(configSchema.properties || {})) {
    if (!(k in merged) && 'default' in prop && prop.default !== undefined) {
      merged[k] = prop.default;
    }
  }
  validateSchema(
    {
      type: 'object',
      additionalProperties: configSchema.additionalProperties ?? false,
      required: configSchema.required,
      properties: configSchema.properties,
    },
    merged,
    filePath,
    ptr
  );
}

const schemas = {
  kit: readJson('schemas/kit.schema.json'),
  contract: readJson('schemas/contract.schema.json'),
  connector: readJson('schemas/connector.schema.json'),
  driver: readJson('schemas/driver.schema.json'),
  profile: readJson('schemas/profile.schema.json'),
  pack: readJson('schemas/pack.schema.json'),
  workspace: readJson('schemas/workspace.schema.json'),
};

// -------------------------------------------------------------------------
// GATE 1: Zero empty directories (folder appears only with its first test/file)
// -------------------------------------------------------------------------
function findEmptyDirs(dir) {
  const entries = readdirSync(dir).filter(
    (n) => n !== 'node_modules' && n !== '.git' && n !== '.DS_Store' && n !== 'dist'
  );
  if (entries.length === 0) {
    fail(`Empty folder found: ${relative(ROOT, dir)}`);
    return;
  }
  for (const e of entries) {
    const full = join(dir, e);
    if (statSync(full).isDirectory()) findEmptyDirs(full);
  }
}
findEmptyDirs(ROOT);

// -------------------------------------------------------------------------
// GATE 2: Every workspace package has package.json, zero `workspace:*` syntax
// -------------------------------------------------------------------------
const rootPkg = readJson('package.json');
function expandWorkspacePattern(pat) {
  const segs = pat.split('/');
  let curr = [ROOT];
  for (const seg of segs) {
    const next = [];
    for (const c of curr) {
      if (seg === '*') {
        for (const n of readdirSync(c)) {
          const f = join(c, n);
          if (statSync(f).isDirectory()) next.push(f);
        }
      } else {
        const f = join(c, seg);
        if (existsSync(f) && statSync(f).isDirectory()) next.push(f);
      }
    }
    curr = next;
  }
  return curr;
}

const allPackages = new Map();
for (const pat of rootPkg.workspaces) {
  for (const dir of expandWorkspacePattern(pat)) {
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) {
      fail(`Workspace dir missing package.json: ${relative(ROOT, dir)}`);
      continue;
    }
    const raw = readFileSync(pkgPath, 'utf8');
    if (raw.includes('workspace:*')) {
      fail(`npm-incompatible "workspace:*" found in ${relative(ROOT, pkgPath)}`);
    }
    const pkg = JSON.parse(raw);
    allPackages.set(pkg.name, { rel: relative(ROOT, dir), pkg });
  }
}

// -------------------------------------------------------------------------
// GATE 3: Contracts (ports, points, events), Drivers, Kits, Profiles, Examples & SQL
// -------------------------------------------------------------------------
const KIT_SECTIONS = [
  'runtime',
  'tasks',
  'knowledge',
  'model',
  'reasoning',
  'safety',
  'tools',
  'collaboration',
  'assurance',
];
if (existsSync(join(ROOT, 'parts'))) {
  fail('Top-level parts/ must not exist: the unit is the kit, at kits/<section>/<kit-id>/');
}
// Every section folder must be a known section. A section may be absent: the open-source export has
// no model/ (its kits are all Enterprise), and an empty folder fails GATE 1 anyway.
const actualSections = listDirs('kits');
const unknownSections = actualSections.filter((s) => !KIT_SECTIONS.includes(s));
if (unknownSections.length > 0) {
  fail(`kits/ has unknown section folder(s) [${unknownSections.join(', ')}]; sections are [${KIT_SECTIONS.join(', ')}]`);
}

// Load contracts: ports, and the extension points and events each contract owns
const CONTRACT_KINDS = new Set(['driver', 'kit', 'points', 'events', 'levels']);
const contractMap = new Map();
const portContractBySpec = new Map();
for (const c of listDirs('contracts')) {
  const cjRel = `contracts/${c}/contract.json`;
  const cj = readJson(cjRel);
  validateSchema(schemas.contract, cj, cjRel);
  contractMap.set(c, cj);
  if (cj.kind === 'driver' || cj.kind === 'kit') {
    portContractBySpec.set(cj.port, cj);
    if (cj.port !== `${c}@1`) fail(`${cjRel}: port "${cj.port}" does not match folder "${c}@1"`);
  } else if (!CONTRACT_KINDS.has(cj.kind)) {
    fail(`${cjRel}: kind "${cj.kind}" must be one of ${[...CONTRACT_KINDS].join(', ')}`);
  }
  if (cj.audience !== undefined && (cj.kind !== 'kit' || !['kits', 'host'].includes(cj.audience))) {
    fail(`${cjRel}: "audience" must be "kits" or "host", on a kit port contract`);
  }
  if (
    cj.hostMembers !== undefined &&
    (cj.kind !== 'kit' || !Array.isArray(cj.hostMembers) || cj.hostMembers.some((m) => typeof m !== 'string' || m.length === 0))
  ) {
    fail(`${cjRel}: "hostMembers" must be a list of method names, on a kit port contract`);
  }
  const cPkg = readJson(`contracts/${c}/package.json`);
  if (!cPkg.exports || !cPkg.exports['./contract.json']) {
    fail(`contracts/${c}/package.json must export "./contract.json"`);
  }
  // A contract that declares composition rules must ship them (the loader imports CONTRACT_RULES).
  const idx = join(ROOT, 'contracts', c, 'src/index.ts');
  if ((cj.rules ?? []).length > 0 && existsSync(idx) && !/export\s+const\s+CONTRACT_RULES\b/.test(readFileSync(idx, 'utf8'))) {
    fail(`contracts/${c}/src/index.ts must export CONTRACT_RULES for the rules [${cj.rules.join(', ')}] its contract.json declares`);
  }
}
const contractNames = new Set(contractMap.keys());

// Every extension point and event has exactly one owning contract (contract.json "points" / "events").
const pointsRegistry = new Map();
const pointOwner = new Map();
const eventsRegistry = new Set();
const eventOwner = new Map();
// Events only the kernel publishes ("publisher": "kernel"); no kit may list them in "publishes".
const kernelEvents = new Set();
for (const [c, cj] of contractMap) {
  for (const p of cj.points ?? []) {
    if (pointOwner.has(p.point)) fail(`Extension point "${p.point}" is defined by both contracts/${pointOwner.get(p.point)} and contracts/${c}`);
    pointOwner.set(p.point, c);
    pointsRegistry.set(p.point, p);
  }
  for (const e of cj.events ?? []) {
    if (eventOwner.has(e.type)) fail(`Event "${e.type}" is defined by both contracts/${eventOwner.get(e.type)} and contracts/${c}`);
    eventOwner.set(e.type, c);
    eventsRegistry.add(e.type);
    if (e.publisher !== undefined) {
      if (e.publisher !== 'kernel') fail(`contracts/${c}/contract.json: event "${e.type}" has publisher "${e.publisher}"; the only allowed value is "kernel"`);
      kernelEvents.add(e.type);
    }
  }
}

// The level policy names only real ports, and phases its points actually have (Rule 8).
for (const [c, cj] of contractMap) {
  if (cj.kind !== 'levels') continue;
  const rel = `contracts/${c}/contract.json`;
  for (const level of ['review', 'draft', 'execute', 'commit']) {
    const spec = cj.levels?.[level];
    if (!spec) {
      fail(`${rel}: level "${level}" is missing`);
      continue;
    }
    for (const port of spec.ports) {
      if (!portContractBySpec.has(port)) fail(`${rel}: level "${level}" requires unknown port "${port}"`);
    }
    for (const point of spec.authorities) {
      if (!pointsRegistry.has(point)) fail(`${rel}: level "${level}" requires an authority on unknown point "${point}"`);
    }
    for (const req of spec.phases) {
      const pc = pointsRegistry.get(req.point);
      if (!pc?.phases[req.kind]?.includes(req.phase)) {
        fail(`${rel}: level "${level}" requires ${req.point}[${req.kind}]:${req.phase}, which that point does not define`);
      }
    }
  }
}

const providedPorts = new Set();
for (const c of contractMap.values()) {
  if (c.kind === 'driver') providedPorts.add(c.port);
}

// Drivers manifest, capability, configSchema & exports validation
const driverByPkg = new Map();
const driverById = new Map();
for (const port of listDirs('drivers')) {
  if (!contractNames.has(port)) fail(`drivers/${port} has no matching contracts/${port}/`);
  const portContract = contractMap.get(port);
  const allowedCaps = new Set(portContract?.capabilities || []);
  for (const driver of listDirs(`drivers/${port}`)) {
    const dirRel = `drivers/${port}/${driver}`;
    const rel = `${dirRel}/driver.json`;
    const e = readJson(rel);
    validateSchema(schemas.driver, e, rel);
    validateConfigSchemaDefaults(e.configSchema, rel);
    if (e.port !== `${port}@1`) {
      fail(`${rel}: port "${e.port}" does not match folder "${port}@1"`);
    }
    for (const cap of e.capabilities || []) {
      if (!allowedCaps.has(cap)) {
        fail(`${rel}: capability "${cap}" is not declared in contracts/${port}/contract.json`);
      }
    }
    for (const reqPort of e.requires || []) {
      const reqContract = portContractBySpec.get(reqPort);
      if (!reqContract || reqContract.kind !== 'driver') {
        fail(`${rel}: requires unknown driver port "${reqPort}"`);
      }
    }
    for (const [reqPort, reqCaps] of Object.entries(e.requiresCapabilities || {})) {
      const reqContract = portContractBySpec.get(reqPort);
      if (!reqContract) {
        fail(`${rel}: requiresCapabilities references unknown port "${reqPort}"`);
        continue;
      }
      const reqAllowed = new Set(reqContract.capabilities || []);
      for (const cap of reqCaps) {
        if (!reqAllowed.has(cap)) {
          fail(`${rel}: requiresCapabilities references unknown capability "${cap}" on "${reqPort}"`);
        }
      }
    }

    const pkgRel = `${dirRel}/package.json`;
    const pkg = readJson(pkgRel);
    if (!pkg.exports || !pkg.exports['./driver.json']) {
      fail(`${pkgRel}: must export "./driver.json" for package-name loading`);
    }
    const built = existsSync(join(ROOT, dirRel, 'src'));
    if (built) {
      const idxPath = join(ROOT, dirRel, 'src/index.ts');
      const src = existsSync(idxPath) ? readFileSync(idxPath, 'utf8') : '';
      if (!/\bexport\s+default\b/.test(src)) {
        fail(`${dirRel}/src/index.ts must default-export a DriverDefinition (Rule 1)`);
      }
    }

    const entry = { port, driver, manifest: e, rel, pkgName: pkg.name, built };
    driverByPkg.set(pkg.name, entry);
    driverById.set(e.id, entry);
  }
}

const portContractName = (portSpec) => portSpec.split('@')[0];
const kitPortSpecs = (m) => [...m.provides, ...m.requires, ...m.optional];

const kitMap = new Map();
const kitByPkg = new Map();

for (const section of actualSections) {
  for (const dir of listDirs(`kits/${section}`)) {
    const kitRel = `kits/${section}/${dir}`;
    const rel = `${kitRel}/kit.json`;
    if (!existsSync(join(ROOT, rel))) {
      fail(`${kitRel}/ has no kit.json: every folder under kits/<section>/ is exactly one kit`);
      continue;
    }
    const m = readJson(rel);
    const errorsBefore = errors.length;
    validateSchema(schemas.kit, m, rel);
    if (errors.length > errorsBefore) continue;
    validateConfigSchemaDefaults(m.configSchema, rel);

    if (m.id !== dir) fail(`${rel} id "${m.id}" must match directory name "${dir}"`);
    if (kitMap.has(m.id)) {
      fail(`Duplicate kit id "${m.id}": ${kitMap.get(m.id).kitRel} and ${kitRel}`);
      continue;
    }

    const built = existsSync(join(ROOT, kitRel, 'src'));
    if (m.status && built) fail(`${rel} is marked "${m.status}" (planned, not built) but ${kitRel}/src exists`);
    if (m.status && !m.when) fail(`${rel} is marked "${m.status}" and must say "when" it would be added`);
    if (!m.status && 'when' in m) fail(`${rel} has "when" without "status"`);

    if (!m.status) {
      for (const port of m.provides ?? []) providedPorts.add(port);
    }

    const pkgRel = `${kitRel}/package.json`;
    if (!existsSync(join(ROOT, pkgRel))) continue;
    const pkg = readJson(pkgRel);
    if (pkg.name !== `@neusym/kit-${m.id}`) fail(`${pkgRel} name "${pkg.name}" must be "@neusym/kit-${m.id}"`);
    if (!pkg.exports || !pkg.exports['./kit.json']) {
      fail(`${pkgRel}: must export "./kit.json" for package-name loading`);
    }
    if (built) {
      if (!existsSync(join(ROOT, kitRel, 'tsconfig.json'))) fail(`${kitRel} has src/ but no tsconfig.json`);
      const idxPath = join(ROOT, kitRel, 'src/index.ts');
      const src = existsSync(idxPath) ? readFileSync(idxPath, 'utf8') : '';
      if (!/\bexport\s+default\b/.test(src)) {
        fail(`${kitRel}/src/index.ts must default-export a KitDefinition (Rule 1)`);
      }
    }

    const info = { section, manifest: m, rel, kitRel, pkg, pkgRel, built };
    kitMap.set(m.id, info);
    kitByPkg.set(pkg.name, info);
  }
}

// Kits: port resolution, contract existence, manifest <-> package.json parity, points, phases, events, authorities
for (const [, { manifest: m, rel, pkg, pkgRel }] of kitMap) {
  // The contracts a kit may (and must) depend on: its ports' contracts, and the contracts owning the
  // extension points and events it names.
  const manifestContractNames = new Set();
  for (const portSpec of kitPortSpecs(m)) {
    const cn = portContractName(portSpec);
    manifestContractNames.add(cn);
    if (!contractNames.has(cn)) {
      fail(`${rel} references port "${portSpec}" with no matching contracts/${cn}/`);
    }
  }
  for (const point of [...m.runs, ...m.contributes.map((c) => c.point), ...(m.authorityFor ?? [])]) {
    if (pointOwner.has(point)) manifestContractNames.add(pointOwner.get(point));
  }
  for (const ev of [...m.events.publishes, ...m.events.listens]) {
    if (eventOwner.has(ev)) manifestContractNames.add(eventOwner.get(ev));
  }

  // Kernel slots (slotKind "kernel-slot") and host-only ports (audience "host") are never listed by a kit (Z1)
  for (const portSpec of [...m.requires, ...m.optional]) {
    const pc = portContractBySpec.get(portSpec);
    if (pc?.slotKind === 'kernel-slot') {
      fail(`${rel} lists kernel slot "${portSpec}" (kits use handles.storeFor and declarative events instead)`);
    }
    if (pc?.audience === 'host') {
      fail(`${rel} lists host-only port "${portSpec}" (its contract's audience is "host")`);
    }
  }

  for (const reqPort of m.requires) {
    if (!providedPorts.has(reqPort)) {
      fail(`${rel} requires unresolved port "${reqPort}" (not provided by any driver or kit)`);
    }
  }
  for (const optPort of m.optional) {
    if (!providedPorts.has(optPort) && !portContractBySpec.has(optPort)) {
      fail(`${rel} uses unknown optional port "${optPort}" (not defined by any contract)`);
    }
  }

  for (const [capPort, reqCaps] of Object.entries(m.needs.capabilities || {})) {
    const pc = portContractBySpec.get(capPort);
    if (!pc) {
      fail(`${rel} needs.capabilities references unknown port "${capPort}"`);
      continue;
    }
    const allowed = new Set(pc.capabilities || []);
    for (const cap of reqCaps) {
      if (!allowed.has(cap)) {
        fail(`${rel} needs.capabilities references unknown capability "${cap}" on "${capPort}"`);
      }
    }
  }

  const pkgContracts = new Set(
    Object.keys(pkg.dependencies || {})
      .filter((d) => d.startsWith('@neusym/contract-'))
      .map((d) => d.replace('@neusym/contract-', ''))
  );
  for (const cn of manifestContractNames) {
    if (!pkgContracts.has(cn)) fail(`${pkgRel} missing "@neusym/contract-${cn}" required by ${rel}`);
  }
  for (const cn of pkgContracts) {
    if (!manifestContractNames.has(cn)) fail(`${pkgRel} has "@neusym/contract-${cn}" not declared in ${rel}`);
  }

  // Extension points & named phases (Rules 3 & 6)
  for (const point of m.runs) {
    if (!pointsRegistry.has(point)) {
      fail(`${rel} runs unknown extension point "${point}" (no contract defines it)`);
    }
  }
  const guardPoints = new Set();
  for (const c of m.contributes) {
    const pc = pointsRegistry.get(c.point);
    if (!pc) {
      fail(`${rel} contributes "${c.stage}" to unknown extension point "${c.point}"`);
      continue;
    }
    const allowedPhases = pc.phases[c.kind];
    if (!allowedPhases) {
      fail(`${rel} contributes kind "${c.kind}" to "${c.point}" which only supports [${Object.keys(pc.phases).join(', ')}]`);
      continue;
    }
    if (!allowedPhases.includes(c.phase)) {
      fail(`${rel} contributes "${c.stage}" to unknown phase "${c.phase}" on "${c.point}" [${c.kind}] (allowed: [${allowedPhases.join(', ')}])`);
    }
    if (c.kind === 'guard') guardPoints.add(c.point);
  }

  // Self-claimed authorities (Rule 4)
  for (const point of m.authorityFor || []) {
    if (!pointsRegistry.has(point)) {
      fail(`${rel} authorityFor references unknown extension point "${point}"`);
    } else if (!guardPoints.has(point)) {
      fail(`${rel} claims authorityFor "${point}" without contributing a guard to "${point}"`);
    }
  }

  // Events (Rule 3)
  for (const ev of m.events.publishes) {
    if (!eventsRegistry.has(ev)) {
      fail(`${rel} publishes unknown event "${ev}" (no contract defines it)`);
    } else if (kernelEvents.has(ev)) {
      fail(`${rel} publishes "${ev}", which only the kernel publishes`);
    }
  }
  for (const ev of m.events.listens) {
    if (ev !== '*' && !eventsRegistry.has(ev)) {
      fail(`${rel} listens to unknown event "${ev}" (no contract defines it)`);
    }
  }
}

// Verify scenarios/catalog.json names real kits
const catalog = readJson('scenarios/catalog.json');
if (catalog.scenarios.length !== catalog.total) {
  fail(`scenarios/catalog.json total=${catalog.total} does not match scenarios.length=${catalog.scenarios.length}`);
}
const seenScenarioIds = new Set();
for (const s of [...catalog.scenarios, ...(catalog.platformProofs || [])]) {
  if (seenScenarioIds.has(s.id)) fail(`scenarios/catalog.json: duplicate scenario "${s.id}"`);
  seenScenarioIds.add(s.id);
  if ('kit' in s) fail(`scenarios/catalog.json: "${s.id}" must list "kits", not one "kit"`);
  if (!Array.isArray(s.kits) || s.kits.length === 0) fail(`scenarios/catalog.json: "${s.id}" must name at least one kit`);
  for (const kitId of s.kits || []) {
    if (!kitMap.has(kitId)) fail(`scenarios/catalog.json: "${s.id}" references unknown kit "${kitId}"`);
  }
}

// Validate profiles against schemas, driver packages, capabilities, and driver configSchema (Rules 9, 10, 11)
const profileDirs = ['profiles', 'profiles-ee'].filter((d) => existsSync(join(ROOT, d)));
for (const profileDir of profileDirs) {
  for (const pf of readdirSync(join(ROOT, profileDir)).filter((f) => f.endsWith('.profile.json'))) {
    const rel = `${profileDir}/${pf}`;
    const prof = readJson(rel);
    validateSchema(schemas.profile, prof, rel);
    if ('extraKits' in prof || 'extraParts' in prof) {
      fail(`${rel} must not load kits: a workspace lists its kits, a profile only binds drivers`);
    }
    const boundByVersionedPort = new Map();
    for (const [port, binding] of Object.entries(prof.bindings)) {
      const eng = driverByPkg.get(binding.driver);
      if (!eng) {
        fail(`${rel} binds "${port}" to unknown driver package "${binding.driver}"`);
        continue;
      }
      if (eng.port !== port) {
        fail(`${rel} binds "${port}" to driver "${binding.driver}" of wrong port "${eng.port}"`);
      }
      boundByVersionedPort.set(eng.manifest.port, eng);
      validateConfigValueAgainstSchema(
        eng.manifest.configSchema,
        binding.config,
        rel,
        `$.bindings.${port}.config`
      );
    }
    for (const [, binding] of Object.entries(prof.bindings)) {
      const eng = driverByPkg.get(binding.driver);
      if (!eng) continue;
      for (const reqPort of eng.manifest.requires || []) {
        if (!boundByVersionedPort.has(reqPort)) {
          fail(`${rel}: driver "${eng.manifest.id}" requires "${reqPort}", which is not bound`);
        }
      }
      for (const [reqPort, reqCaps] of Object.entries(eng.manifest.requiresCapabilities || {})) {
        const target = boundByVersionedPort.get(reqPort);
        if (!target) {
          fail(`${rel}: driver "${eng.manifest.id}" requires capabilities on unbound "${reqPort}"`);
          continue;
        }
        const provided = new Set(target.manifest.capabilities);
        for (const cap of reqCaps) {
          if (!provided.has(cap)) {
            fail(`${rel}: driver "${eng.manifest.id}" requires "${reqPort}" capability "${cap}", got [${[...provided].join(', ')}]`);
          }
        }
      }
    }
  }
}

// Validate demo-product workspace, pack, and connector
const demoWs = readJson('examples/demo-product/workspace.json');
const demoPack = readJson('examples/demo-product/pack.json');
const demoConn = readJson('examples/demo-product/connectors/connector-demo/manifest.json');
validateSchema(schemas.workspace, demoWs, 'examples/demo-product/workspace.json');
validateSchema(schemas.pack, demoPack, 'examples/demo-product/pack.json');
validateSchema(schemas.connector, demoConn, 'examples/demo-product/connectors/connector-demo/manifest.json');
validateConfigSchemaDefaults(demoConn.configSchema, 'examples/demo-product/connectors/connector-demo/manifest.json');

const pkgNameOfSpec = (spec) => {
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/');
    const at = spec.indexOf('@', slash + 1);
    return at >= 0 ? spec.slice(0, at) : spec;
  }
  const at = spec.indexOf('@');
  return at >= 0 ? spec.slice(0, at) : spec;
};

for (const spec of demoWs.kits) {
  const pkgName = pkgNameOfSpec(spec);
  if (!kitByPkg.has(pkgName)) {
    fail(`examples/demo-product/workspace.json lists unknown kit package "${spec}"`);
  }
}
for (const portSpec of demoPack.needsPorts) {
  if (!providedPorts.has(portSpec)) {
    fail(`examples/demo-product/pack.json needs unknown port "${portSpec}"`);
  }
}

// Verify test profile covers EVERY port needed by ANY kit (including knowledge -> index)
const testProf = readJson('profiles/test.profile.json');
for (const port of ['store', 'bus', 'vault', 'blobs', 'runner', 'queue', 'search-index', 'model', 'telemetry', 'identity', 'notifier']) {
  if (!testProf.bindings[port]) fail(`profiles/test.profile.json missing required CI binding "${port}"`);
}

// Verify allow-list package dependencies
const boundaryRules = readJson('scripts/boundaries/rules.json');
// A lib whose layer rule allows no I/O, no clock or randomness and no code loading. Only these may be
// used by the layers held to the same rules (kits, other pure libs, core/operator); a lib with its own
// rules.json entry that allows I/O is for drivers and apps.
const isPureRule = (rule) =>
  rule.allowNonDeterminism === false &&
  rule.dynamicImport === false &&
  rule.allowNetwork === false &&
  !rule.allowImports.some((p) => p.startsWith('node:') || p === 'declared:deps');
const pureLibs = new Set(
  [...allPackages].filter(([, { rel }]) => rel.startsWith('libs/') && isPureRule(matchLayerRule(rel))).map(([name]) => name)
);
const libDepProblem = (d) =>
  d.startsWith('@neusym/lib-') && allPackages.has(d) && !pureLibs.has(d)
    ? `"${d}" is a lib that does I/O (its rules.json entry allows it); only drivers and apps may depend on it`
    : undefined;
for (const [, { rel, pkg }] of allPackages) {
  const deps = Object.keys(pkg.dependencies || {});
  if (rel === 'core/sdk' && deps.length > 0) fail(`core/sdk must have zero dependencies, got: ${deps.join(', ')}`);
  if (rel === 'core/kernel' && deps.some((d) => d !== '@neusym/sdk')) {
    fail(`core/kernel may only depend on @neusym/sdk, got: ${deps.join(', ')}`);
  }
  if (rel === 'core/loader' && deps.some((d) => d !== '@neusym/sdk' && d !== '@neusym/kernel')) {
    fail(`core/loader may only depend on @neusym/sdk and @neusym/kernel, got: ${deps.join(', ')}`);
  }
  if (
    rel === 'core/operator' &&
    deps.some(
      (d) =>
        !['@neusym/sdk', '@neusym/kernel', '@neusym/loader'].includes(d) &&
        !d.startsWith('@neusym/contract-') &&
        !pureLibs.has(d)
    )
  ) {
    fail(`core/operator may only depend on @neusym/sdk, @neusym/kernel, @neusym/loader, contracts and libs without I/O, got: ${deps.join(', ')}`);
  }
  if (rel.startsWith('contracts/')) {
    for (const d of deps) {
      if (d !== '@neusym/sdk' && !d.startsWith('@neusym/contract-')) {
        fail(
          `${rel} violates allow-list: a contract depends only on @neusym/sdk and other contracts, got "${d}"` +
            (d.startsWith('@neusym/lib-') ? ' (contracts are the vocabulary; a lib builds on a contract, never the other way round)' : '')
        );
      }
    }
  }
  // A lib is named after its folder, is no kit, driver or contract, and depends only on the SDK,
  // contracts (for their types) and other libs without I/O.
  if (rel.startsWith('libs/')) {
    const expected = `@neusym/lib-${rel.slice('libs/'.length)}`;
    if (pkg.name !== expected) fail(`${rel}/package.json name "${pkg.name}" must be "${expected}"`);
    for (const manifest of ['kit.json', 'driver.json', 'contract.json', 'manifest.json']) {
      if (existsSync(join(ROOT, rel, manifest))) fail(`${rel} has a ${manifest}: a lib is plain code, never loaded by the loader`);
    }
    for (const d of deps) {
      const problem = libDepProblem(d);
      if (problem) fail(`${rel} violates allow-list: ${problem}`);
      else if (d !== '@neusym/sdk' && !d.startsWith('@neusym/contract-') && !d.startsWith('@neusym/lib-')) {
        fail(`${rel} violates allow-list: a lib depends only on @neusym/sdk, contracts and other libs, got "${d}"`);
      }
    }
  }
  if (rel.startsWith('kits/')) {
    for (const d of deps) {
      const problem = libDepProblem(d);
      if (problem) fail(`${rel} violates allow-list: ${problem}`);
      else if (d !== '@neusym/sdk' && !d.startsWith('@neusym/contract-') && !d.startsWith('@neusym/lib-')) {
        fail(`${rel} violates allow-list: forbidden dependency "${d}"`);
      }
    }
  }
  if (rel.startsWith('apps/')) {
    for (const d of deps) {
      if (d.startsWith('@neusym/kit-') || d.startsWith('@neusym/driver-')) {
        fail(`${rel} violates allow-list: app must not depend directly on "${d}"`);
      }
    }
  }
  for (const d of deps) {
    if (d.startsWith('@neusym/') && !allPackages.has(d)) fail(`${rel} depends on missing workspace package "${d}"`);
  }
}

// Every method of a kit port takes the caller's context first (scripts/ci/port-methods.mjs), in
// whichever file under the contract's src/ the port interface is declared.
for (const [c, cj] of contractMap) {
  if (cj.kind !== 'kit') continue;
  const srcDir = join(ROOT, 'contracts', c, 'src');
  if (!existsSync(srcDir)) continue;
  for (const file of readdirSync(srcDir, { recursive: true }).filter((f) => f.endsWith('.ts')).sort()) {
    for (const name of portMethodsWithoutContext(readFileSync(join(srcDir, file), 'utf8'))) {
      fail(`contracts/${c}/src/${file.split(sep).join('/')}: port method ${name} takes no ctx: RuntimeContext first (or mark it @hostSetup / @platformScope)`);
    }
  }
}

// Contracts may share types, but the contract dependency graph has no cycle.
{
  const contractDeps = new Map();
  for (const c of contractNames) {
    const deps = Object.keys(readJson(`contracts/${c}/package.json`).dependencies || {});
    contractDeps.set(
      c,
      deps.filter((d) => d.startsWith('@neusym/contract-')).map((d) => d.slice('@neusym/contract-'.length))
    );
  }
  const state = new Map();
  const visit = (c, path) => {
    if (state.get(c) === 'done') return;
    if (state.get(c) === 'visiting') {
      fail(`Contract dependency cycle: ${[...path, c].join(' -> ')}`);
      return;
    }
    state.set(c, 'visiting');
    for (const d of contractDeps.get(c) ?? []) visit(d, [...path, c]);
    state.set(c, 'done');
  };
  for (const c of contractNames) visit(c, []);
}

// Verify SQLite & (when present) Postgres SQL invariants
for (const eng of ['sqlite', 'postgres']) {
  const sqlPath = `drivers/store/${eng}/migrations/001_init.sql`;
  if (eng === 'postgres' && !existsSync(join(ROOT, sqlPath))) continue;
  const sql = readFileSync(join(ROOT, sqlPath), 'utf8');
  if (/\bPRAGMA\b/i.test(sql)) fail(`${sqlPath} must not contain PRAGMAs (set in connection code)`);
  if (/acked_json/i.test(sql)) fail(`${sqlPath} must keep events append-only (no acked_json)`);
  if (!/CREATE TABLE[\s\S]*?event_cursors/i.test(sql)) fail(`${sqlPath} missing per-subscriber event_cursors table`);
  if (!/CREATE TABLE[\s\S]*?fences[\s\S]*?PRIMARY KEY\s*\(\s*tenant_id\s*,\s*scope\s*\)/i.test(sql)) {
    fail(`${sqlPath} fences table must include tenant_id in PRIMARY KEY`);
  }
}
const sqlitePragmas = readJson('drivers/store/sqlite/connection-pragmas.json');
if (!sqlitePragmas.pragmas.some((p) => /synchronous\s*=\s*FULL/i.test(p))) {
  fail('drivers/store/sqlite/connection-pragmas.json must enforce PRAGMA synchronous = FULL');
}

// -------------------------------------------------------------------------
// GATE 4: Source-level static import allow-list, determinism, network & no-string-literal check
// -------------------------------------------------------------------------
// Every check reads tokens from scripts/ci/source-scan.mjs (comments skipped, strings, templates and
// escapes understood), never raw text; scripts/ci/check-self-test.mjs pins the evasions it catches.
const CODE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DET_GLOBALS = parseForbiddenGlobals(boundaryRules.forbiddenGlobalsInDeterministicLayers);

const KNOWN_CONNECTION_LITERALS = new Set([
  ...pointsRegistry.keys(),
  ...eventsRegistry,
  ...providedPorts,
]);

function matchLayerRule(pkgRel) {
  if (pkgRel === 'core/sdk') return boundaryRules.layers['core/sdk'];
  if (pkgRel === 'core/kernel') return boundaryRules.layers['core/kernel'];
  if (pkgRel === 'core/loader') return boundaryRules.layers['core/loader'];
  if (pkgRel === 'core/operator') return boundaryRules.layers['core/operator'];
  if (pkgRel === 'core/testkit') return boundaryRules.layers['core/testkit'];
  if (pkgRel.startsWith('contracts/')) return boundaryRules.layers['contracts/*'];
  if (pkgRel.startsWith('libs/')) return boundaryRules.layers[pkgRel] ?? boundaryRules.layers['libs/*'];
  if (pkgRel.startsWith('drivers/')) return boundaryRules.layers['drivers/*/*'];
  if (pkgRel.startsWith('kits/')) return boundaryRules.layers['kits/*/*'];
  if (pkgRel.startsWith('apps/')) return boundaryRules.layers[pkgRel] ?? boundaryRules.layers['apps/*'];
  if (pkgRel.startsWith('examples/')) return boundaryRules.layers['examples/**'];
  return null;
}

function manifestAllowsNetwork(pkgRel) {
  for (const file of ['driver.json', 'manifest.json', 'kit.json']) {
    const full = join(ROOT, pkgRel, file);
    if (existsSync(full)) {
      const m = JSON.parse(readFileSync(full, 'utf8'));
      return m.network === true || m.requests?.network === true;
    }
  }
  return false;
}

const isInside = (target, dir) => target === dir || target.startsWith(dir + sep);

function walkCodeFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.git') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkCodeFiles(full));
    else if (CODE_EXT.test(entry)) out.push(full);
  }
  return out;
}

let scannedSourceFiles = 0;
for (const [, { rel, pkg }] of allPackages) {
  const rule = matchLayerRule(rel);
  if (!rule) continue;
  const pkgDeps = new Set(Object.keys(pkg.dependencies || {}));
  const srcDir = join(ROOT, rel, 'src');
  const pkgDir = join(ROOT, rel);
  const netAllowed = rule.allowNetwork === true || (rule.allowNetwork === 'from-manifest' && manifestAllowsNetwork(rel));

  for (const file of walkCodeFiles(srcDir)) {
    scannedSourceFiles++;
    const messages = checkSourceFile({
      code: readFileSync(file, 'utf8'),
      fileRel: relative(ROOT, file),
      pkgRel: rel,
      rule,
      pkgDeps,
      netAllowed,
      deterministic: DET_GLOBALS,
      // Rule 3: no raw port, event, or extension-point string literals in kit code
      knownLiterals: rel.startsWith('kits/') ? KNOWN_CONNECTION_LITERALS : null,
      // src/ code stays in src/ (test/ code may import anything); it may read its own .json manifests.
      relativeTargetOk: (spec) => {
        const target = resolve(dirname(file), spec);
        return isInside(target, srcDir) || (isInside(target, pkgDir) && target.endsWith('.json'));
      },
    });
    for (const msg of messages) fail(msg);
  }
}

// -------------------------------------------------------------------------
// GATE 4b: Kit source layout (kits/README.md "Source Layout Inside a Kit")
// -------------------------------------------------------------------------
for (const info of kitMap.values()) {
  if (!info.built) continue;
  const kitSrc = join(ROOT, info.kitRel, 'src');
  const files = walkCodeFiles(kitSrc).map((full) => ({
    rel: relative(ROOT, full).split(sep).join('/'),
    name: relative(kitSrc, full).split(sep).join('/'),
    code: readFileSync(full, 'utf8'),
  }));
  for (const msg of checkKitLayout(files, boundaryRules.kitLayout)) fail(msg);
}

// -------------------------------------------------------------------------
// GATE 4c: File-length ceiling for core/* and apps/* (rules.json `sourceLayout`)
// -------------------------------------------------------------------------
{
  const { sourceLayout } = boundaryRules;
  const covered = (rel) =>
    sourceLayout.packages.some((pattern) => (pattern.endsWith('/*') ? rel.startsWith(pattern.slice(0, -1)) && !rel.slice(pattern.length - 1).includes('/') : rel === pattern));
  const files = [];
  for (const [, { rel }] of allPackages) {
    if (!covered(rel)) continue;
    for (const full of walkCodeFiles(join(ROOT, rel, 'src'))) {
      files.push({ rel: relative(ROOT, full).split(sep).join('/'), code: readFileSync(full, 'utf8') });
    }
  }
  for (const msg of checkFileLines(files, sourceLayout)) fail(msg);
}

// -------------------------------------------------------------------------
// GATE 5 & GATE 6: Domain-free check + Doc drift check
// -------------------------------------------------------------------------
if (errors.length > 0) {
  console.error(`FAIL run-check (${errors.length} error(s)):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

const builtKits = [...kitMap.values()].filter((k) => k.built).length;
const plannedKits = [...kitMap.values()].filter((k) => k.manifest.status).length;
console.log(
  `PASS structural, kit, schema, port, point, event, capability, configSchema, SQL, profile & boundary checks (${allPackages.size} workspace packages, ${kitMap.size} kits in ${actualSections.length} sections: ${builtKits} built, ${kitMap.size - builtKits - plannedKits} designed, ${plannedKits} optional or shelved; ${scannedSourceFiles} src files verified).`
);
execFileSync(process.execPath, [join(ROOT, 'scripts/ci/domain-free.mjs')], { stdio: 'inherit' });
execFileSync(process.execPath, [join(ROOT, 'scripts/ci/check-licensing.mjs')], { stdio: 'inherit' });
execFileSync(process.execPath, [join(ROOT, 'scripts/ci/sync-docs.mjs'), '--check'], { stdio: 'inherit' });
execFileSync(process.execPath, [join(ROOT, 'scripts/ci/check-self-test.mjs')], { stdio: 'inherit' });
console.log('ALL CHECKS PASSED ✓');
