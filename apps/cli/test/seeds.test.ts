import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import type { SeedComparison } from '@neusym/operator';
import { executeCommand, openWorkspace, runCli } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
/** Model routes and policy rules are seeded through Enterprise kits; an open-source checkout leaves them out. */
const hasEnterpriseSeedKits =
  existsSync(join(repoRoot, 'kits/model/model-router/src')) && existsSync(join(repoRoot, 'kits/safety/policy-engine/src'));
const ENTERPRISE_SEED_REFS: ReadonlySet<string> = new Set(['model-route:fast', 'policy-rule:rule-notes']);
const ENTERPRISE_SEED_KITS: ReadonlySet<string> = new Set(['model-router', 'policy-engine']);

/** One seed file per kind, each with one entry, and the change `changeSeed` makes to it. */
const ALL_SEED_FILES: Readonly<Record<string, { readonly file: string; readonly text: string; readonly change: readonly [string, string] }>> = {
  'agent-def:writer': {
    file: 'writer.md',
    text: '---\nname: writer\neffort: high\ntoolAllowlist: [notes.read, notes.write]\n---\nWrite the change.\n',
    change: ['effort: high', 'effort: low'],
  },
  'skill:triage': {
    file: 'skills.yaml',
    text: '- name: triage\n  workKind: triage\n  title: Triage\n  instructions: Sort by severity.\n  triggers: [triage]\n',
    change: ['Sort by severity.', 'Sort by severity, then age.'],
  },
  'rule-table:controls': {
    file: 'rule-tables.yaml',
    text:
      '- name: controls\n  domain: ops\n  rules:\n    - id: r-esc\n      point: action.authorize\n      decision: require_approval\n' +
      '      code: ESCALATE\n      reason: Escalate first.\n      when:\n        toolName: ops.escalate\n',
    change: ['code: ESCALATE', 'code: ESCALATE_FIRST'],
  },
  'model-route:fast': {
    file: 'routes.yaml',
    text: '- name: fast\n  candidates: [scripted-v1]\n',
    change: ['[scripted-v1]', '[scripted-v1, scripted-v2]'],
  },
  'constraint-set:guardrails': {
    file: 'constraints.yaml',
    text: '- name: guardrails\n  domain: ops\n  entries:\n    - id: c-1\n      kind: never\n      rule: Never delete the archive.\n',
    change: ['Never delete', 'Never delete or rewrite'],
  },
  'policy-rule:rule-notes': {
    file: 'policy.yaml',
    text: '- id: rule-notes\n  resourceType: tool\n  resource: notes.write\n  relation: call\n  actorId: writer\n  effect: allow\n',
    change: ['effect: allow', 'effect: deny'],
  },
  'reversibility-policy:notes-undo': {
    file: 'undo.yaml',
    text: '- name: notes-undo\n  rules:\n    - id: notes-write\n      tier: one_click\n      toolNames: [notes.write]\n',
    change: ['tier: one_click', 'tier: cleanup'],
  },
  'defect-definition:wrong-total': {
    file: 'defects.yaml',
    text: '- id: wrong-total\n  title: The total is wrong\n  severity: high\n',
    change: ['severity: high', 'severity: critical'],
  },
  'budget-scope:nightly': {
    file: 'budget.yaml',
    text: '- scopeId: nightly\n  maxSteps: 50\n',
    change: ['maxSteps: 50', 'maxSteps: 80'],
  },
  'standing-seal:seal-notes': {
    file: 'seals.yaml',
    text: '- id: seal-notes\n  workKind: notes\n  tools: [notes.read]\n',
    change: ['[notes.read]', '[notes.read, notes.list]'],
  },
  'grant:grant-notes': {
    file: 'grants.yaml',
    text: '- id: grant-notes\n  tools: [notes.write]\n  effects: [execute]\n',
    change: ['effects: [execute]', 'effects: [read]'],
  },
  'actor-scope:scope-hook': {
    file: 'scopes.yaml',
    text: '- id: scope-hook\n  actorId: hook-actor\n  allowedProducers: [ops-webhook]\n',
    change: ['[ops-webhook]', '[ops-webhook, ci-webhook]'],
  },
};

/** The seed files this checkout can seed: every kind, or the open-source ones. */
const SEED_FILES = Object.fromEntries(
  Object.entries(ALL_SEED_FILES).filter(([ref]) => hasEnterpriseSeedKits || !ENTERPRISE_SEED_REFS.has(ref))
);

const SEED_FILE_KEYS: Readonly<Record<string, string>> = {
  'agent-def': 'agentDefFiles',
  skill: 'versionedSkillFiles',
  'rule-table': 'versionedRuleTableFiles',
  'model-route': 'versionedModelRouteFiles',
  'constraint-set': 'versionedConstraintSetFiles',
  'policy-rule': 'policyRuleFiles',
  'reversibility-policy': 'reversibilityPolicyFiles',
  'defect-definition': 'defectDefinitionFiles',
  'budget-scope': 'budgetScopeFiles',
  'standing-seal': 'standingSealFiles',
  grant: 'grantFiles',
  'actor-scope': 'actorScopeFiles',
};

const ALL_BASE_KITS = [
  'tenancy',
  'secrets',
  'injection-guard',
  'budget',
  'tasks',
  'goals',
  'tool-gateway',
  'harness',
  'skills',
  'rules',
  'model-router',
  'constraints',
  'reversibility-gate',
  'policy-engine',
  'diagnostics',
  'action-gate',
  'operation-journal',
  'audit-ledger',
  'artifacts',
  'validators',
  'completion-gate',
];
const BASE_KITS = ALL_BASE_KITS.filter((k) => hasEnterpriseSeedKits || !ENTERPRISE_SEED_KITS.has(k));

/**
 * A workspace on a SQLite store (so each command sees the last one's writes) that seeds one entry of
 * every kind from its own file, with `extraKits` loaded too.
 */
function createSeedWorkspace(
  extraKits: readonly string[] = [],
  kitConfigs: Record<string, unknown> = {},
  contextIssuer: readonly string[] = []
): string {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-seeds-'));
  mkdirSync(join(dir, 'seeds'));
  const seeds: Record<string, string[]> = {};
  for (const [ref, { file, text }] of Object.entries(SEED_FILES)) {
    writeFileSync(join(dir, 'seeds', file), text, 'utf8');
    seeds[SEED_FILE_KEYS[ref.slice(0, ref.indexOf(':'))]!] = [`./seeds/${file}`];
  }
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify(
      {
        level: 'execute',
        profile: 'test',
        kits: [...BASE_KITS, ...extraKits].map((k) => `@neusym/kit-${k}@0.1.0`),
        grants: { systemStore: ['tenancy'], ...(contextIssuer.length > 0 ? { contextIssuer } : {}) },
        kitConfigs,
        bindingOverrides: { store: { driver: '@neusym/driver-store-sqlite', config: { path: join(dir, 'state.db') } } },
        domain: { seeds },
      },
      null,
      2
    )
  );
  return dir;
}

/** Makes `ref`'s seed file declare something other than what the store was seeded with. */
function changeSeed(dir: string, ref: string): void {
  const { file, change } = SEED_FILES[ref]!;
  const path = join(dir, 'seeds', file);
  const text = readFileSync(path, 'utf8');
  assert.ok(text.includes(change[0]), `${file} holds ${change[0]}`);
  writeFileSync(path, text.replace(change[0], change[1]), 'utf8');
}

interface StatusJson extends SeedComparison {
  readonly warnings: readonly string[];
}

async function status(dir: string, ...flags: string[]): Promise<{ exitCode: number; report: StatusJson }> {
  const result = await runCli(['seeds', 'status', dir, '--json', ...flags], repoRoot, { env: {} });
  return { exitCode: result.exitCode, report: JSON.parse(result.stdout) as StatusJson };
}

describe('@neusym/cli seeds status', () => {
  it('writes nothing, finds nothing in a store a start seeded, and names each changed file by kind, id and field', async () => {
    const dir = createSeedWorkspace();
    try {
      // Before any start nothing is stored, and status does not seed: every entry stays absent.
      for (let i = 0; i < 2; i++) {
        const { exitCode, report } = await status(dir, '--fail-on-drift');
        assert.equal(exitCode, 0, 'absent entries are not drift');
        assert.equal(report.drift, 0);
        assert.deepEqual(
          report.differences.map((d) => `${d.state} ${d.kind}:${d.id}`).sort(),
          Object.keys(SEED_FILES).map((ref) => `absent ${ref}`).sort()
        );
      }

      // A start seeds every entry, and then nothing differs: no kind is compared in a form its kit does not store.
      assert.equal((await runCli(['waiting', dir], repoRoot, { env: {} })).exitCode, 0);
      const fresh = await status(dir, '--fail-on-drift');
      assert.equal(fresh.exitCode, 0);
      assert.deepEqual(fresh.report.differences, []);
      assert.deepEqual(fresh.report.notCompared, []);
      assert.deepEqual(fresh.report.warnings, []);
      assert.match((await runCli(['seeds', 'status', dir], repoRoot, { env: {} })).stdout, /the store holds every declared entry/);

      // Every file changed, and a misspelt key: each entry is changed, by field name only.
      for (const ref of Object.keys(SEED_FILES)) changeSeed(dir, ref);
      const writer = join(dir, 'seeds', 'writer.md');
      writeFileSync(writer, readFileSync(writer, 'utf8').replace('effort: low', 'effort: low\nefort: max'), 'utf8');
      const drifted = await status(dir, '--fail-on-drift');
      assert.equal(drifted.exitCode, 1);
      assert.equal(drifted.report.drift, Object.keys(SEED_FILES).length);
      assert.deepEqual(
        drifted.report.differences.map((d) => [`${d.kind}:${d.id}`, d.state, d.fields]),
        [
          ['agent-def:writer', 'changed', ['effort']],
          ['skill:triage', 'changed', ['instructions']],
          ['rule-table:controls', 'changed', ['rules']],
          ['model-route:fast', 'changed', ['candidates']],
          ['constraint-set:guardrails', 'changed', ['entries']],
          ['policy-rule:rule-notes', 'changed', ['effect']],
          ['reversibility-policy:notes-undo', 'changed', ['rules']],
          ['defect-definition:wrong-total', 'changed', ['severity']],
          ['budget-scope:nightly', 'changed', ['maxSteps']],
          ['standing-seal:seal-notes', 'changed', ['tools']],
          ['grant:grant-notes', 'changed', ['effects']],
          ['actor-scope:scope-hook', 'changed', ['allowedProducers']],
        ].filter(([ref]) => SEED_FILES[ref as string] !== undefined)
      );
      assert.deepEqual(drifted.report.warnings, [
        'workspace:./seeds/writer.md: agent definition "writer" has a key no agent definition has, ignored: efort',
      ]);
      // Ids and field names only: no declared or stored value is printed.
      const text = (await runCli(['seeds', 'status', dir], repoRoot, { env: {} })).stdout;
      assert.match(text, new RegExp(`${Object.keys(SEED_FILES).length} differ from the store`));
      assert.match(text, /changed {3}agent-def:writer +the store differs in effort \(active: writer@v1\)/);
      assert.match(text, /neusym seeds apply <dir> --only <kind>:<id>/);
      for (const value of ['Sort by severity', 'ESCALATE', 'scripted-v2', 'notes.list', 'ci-webhook', 'critical']) {
        assert.ok(!text.includes(value), `status does not print "${value}"`);
      }

      // Opening the workspace never applies a difference by itself.
      assert.equal((await runCli(['waiting', dir], repoRoot, { env: {} })).exitCode, 0);
      assert.equal((await status(dir)).report.drift, Object.keys(SEED_FILES).length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('`neusym work` says in one line at start when seeds differ from the store', async () => {
    const dir = createSeedWorkspace(['worker-pool'], { 'worker-pool': { allowedRoles: ['default'] } }, ['worker-pool']);
    try {
      assert.equal((await runCli(['waiting', dir], repoRoot, { env: {} })).exitCode, 0);
      const lines: string[] = [];
      const work = async (): Promise<void> => {
        const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
        const write = process.stderr.write.bind(process.stderr);
        process.stderr.write = ((chunk: string | Uint8Array) => {
          lines.push(String(chunk));
          return true;
        }) as typeof process.stderr.write;
        try {
          assert.equal((await executeCommand(session, 'work', [])).exitCode, 0);
        } finally {
          process.stderr.write = write;
          await session.close();
        }
      };
      await work();
      assert.deepEqual(lines.filter((l) => l.includes('seed')), [], 'nothing differs: nothing said');

      changeSeed(dir, 'budget-scope:nightly');
      changeSeed(dir, 'grant:grant-notes');
      await work();
      assert.deepEqual(
        lines.filter((l) => l.includes('seed')),
        [
          '2 seeds differ from the store for tenant default: changed budget-scope:nightly, changed grant:grant-notes (neusym seeds status shows them)\n',
        ]
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
