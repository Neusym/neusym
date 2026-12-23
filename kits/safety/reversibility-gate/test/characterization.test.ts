import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { approvalParamsHash, APPROVALS_PORT } from '@neusym/contract-approvals';
import { ARTIFACTS_PORT } from '@neusym/contract-artifacts';
import {
  CODE_UNDO_TIER_EVIDENCE_REQUIRED,
  CODE_UNDO_TIER_NO_UNDO,
  CODE_UNDO_TIER_REVIEW_REQUIRED,
  CODE_UNDO_TIER_TRACE_REQUIRED,
  EVENT_REVERSIBILITY_EVALUATED,
  REVERSIBILITY_PORT,
  type ReversibilityPort,
} from '@neusym/contract-reversibility';
import { REVIEW_PORT } from '@neusym/contract-review';
import { POINT_TASK_COMPLETE, TASKS_PORT } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE, TOOLS_PORT } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import reversibilityGateKit from '../src/index.js';

// Characterization tests: they pin the current behavior of every port method and every decision
// path of the `undo-tier-gate` guard, so a structural refactor of the kit can be checked against them.

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

/** A tools@1 with nothing registered: the gate registers its read tool on it when it starts. */
const toolsStub = () => ({ getTool: () => undefined, registerTool: () => undefined });

const TREE_DELTA = 'application/vnd.neusym.tree-delta+json';

interface StubArtifact {
  readonly id: string;
  readonly sha256: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly trusted?: boolean;
  readonly kind?: string;
  readonly taskId?: string;
  readonly metadata?: Record<string, unknown>;
  readonly text: string;
}

function artifactsStub(items: readonly StubArtifact[]) {
  return {
    async getArtifact(_ctx: unknown, id: string) {
      return items.find((a) => a.id === id);
    },
    async getArtifactContent(_ctx: unknown, id: string) {
      const a = items.find((x) => x.id === id);
      return a ? { artifact: a, text: a.text, content: new TextEncoder().encode(a.text) } : undefined;
    },
    async listArtifacts(_ctx: unknown, filter: { taskId?: string; kind?: string }) {
      return items.filter((a) => (filter.taskId === undefined || a.taskId === filter.taskId) && (filter.kind === undefined || a.kind === filter.kind));
    },
  };
}

async function boot(kitConfig: Record<string, unknown>, stubs: Record<string, unknown> = {}) {
  return bootKitInIsolation(reversibilityGateKit, {
    level: 'execute',
    driverDefinitions: drivers(),
    kitConfig,
    stubPorts: { [TOOLS_PORT]: toolsStub(), [TASKS_PORT]: {}, ...stubs },
  });
}

const cleanupPolicy = (extra: Record<string, unknown> = {}) => ({
  name: 'cleanup-ladder',
  rules: [{ id: 'data-dir', tier: 'cleanup', mutatedPathPrefixes: ['data/'] }],
  ...extra,
});

describe('@neusym/kit-reversibility-gate characterization: port', () => {
  it('upserts, reads, lists, deactivates and refuses invalid or unknown policies', async () => {
    const h = await boot({});
    try {
      const port = h.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });

      const created = await port.upsertPolicy(ctx, { name: ' ladder-a ', rules: [{ id: 'r1', tier: 'cleanup', toolNames: ['x.apply'] }] });
      assert.equal(created.name, 'ladder-a');
      assert.equal(created.active, true);
      assert.equal(created.tenantId, 't1');
      const updated = await port.upsertPolicy(ctx, { name: 'ladder-a', rules: [{ id: 'r2', tier: 'no_undo' }] });
      assert.equal(updated.createdAt, created.createdAt);
      assert.deepEqual(updated.rules.map((r) => r.id), ['r2']);
      await port.upsertPolicy(ctx, { name: 'ladder-b', rules: [] });

      assert.equal((await port.getPolicy(ctx, ' ladder-a '))?.name, 'ladder-a');
      assert.equal(await port.getPolicy(ctx, 'missing'), undefined);
      assert.deepEqual((await port.listPolicies(ctx)).map((p) => p.name), ['ladder-a', 'ladder-b']);

      const off = await port.setPolicyActive(ctx, 'ladder-b', false);
      assert.equal(off.active, false);
      assert.deepEqual((await port.listPolicies(ctx, { activeOnly: true })).map((p) => p.name), ['ladder-a']);

      await assert.rejects(() => port.upsertPolicy(ctx, { name: 'bad name!', rules: [] }), /must match/);
      await assert.rejects(
        () => port.upsertPolicy(ctx, { name: 'dup', rules: [{ id: 'a', tier: 'cleanup' }, { id: 'a', tier: 'cleanup' }] }),
        /unique non-empty id/
      );
      await assert.rejects(
        () => port.upsertPolicy(ctx, { name: 'tier', rules: [{ id: 'a', tier: 'later' as never }] }),
        /invalid tier/
      );
      await assert.rejects(() => port.setPolicyActive(ctx, 'missing', true), /was not found/);
    } finally {
      await h.stop();
    }
  });

  it('evaluates actions from static and tenant policies; labels escalate but never downgrade', async () => {
    const h = await boot({
      staticPolicies: [
        {
          name: 'static-ladder',
          rules: [{ id: 'data-dir', tier: 'cleanup', mutatedPathPrefixes: ['data/'] }],
          labelTierMap: { trivial: 'one_click', risky: 'no_undo' },
        },
      ],
    });
    try {
      const port = h.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });

      const plain = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute' });
      assert.equal(plain.effectiveTier, 'one_click');
      assert.deepEqual(plain.policyNames, ['static-ladder']);

      const byPath = await port.evaluateAction(ctx, {
        toolName: 'x.apply',
        effect: 'execute',
        mutatedPaths: ['data/a.json'],
        changeLabels: ['trivial'],
      });
      assert.equal(byPath.baseTier, 'cleanup');
      assert.equal(byPath.labelTier, 'one_click');
      assert.equal(byPath.effectiveTier, 'cleanup');
      assert.deepEqual(byPath.matchedRuleIds, ['data-dir']);

      const escalated = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', args: { changeLabels: ['risky'] } });
      assert.equal(escalated.effectiveTier, 'no_undo');
      const unknownLabel = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', changeLabels: ['novel'] });
      assert.equal(unknownLabel.effectiveTier, 'cleanup');

      // The static policy is a floor: a tenant policy of the same name cannot replace it, and
      // deactivating the tenant one removes only the tenant one.
      await port.upsertPolicy(ctx, { name: 'static-ladder', rules: [] });
      assert.equal((await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', mutatedPaths: ['data/a'] })).effectiveTier, 'cleanup');
      await port.setPolicyActive(ctx, 'static-ladder', false);
      const afterDeactivate = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', mutatedPaths: ['data/a'] });
      assert.deepEqual(afterDeactivate.policyNames, ['static-ladder']);
      assert.equal(afterDeactivate.effectiveTier, 'cleanup');
      assert.equal((await port.evaluateAction(ctx, { toolName: 'x.commit', effect: 'commit' })).effectiveTier, 'no_undo');

      // A tenant policy of the same name can still raise the tier: the strictest of both wins.
      await port.upsertPolicy(ctx, {
        name: 'static-ladder',
        active: true,
        rules: [{ id: 'data-strict', tier: 'no_undo', mutatedPathPrefixes: ['data/'] }],
      });
      const raised = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', mutatedPaths: ['data/a'] });
      assert.equal(raised.effectiveTier, 'no_undo');
      assert.deepEqual(raised.matchedRuleIds, ['data-dir', 'data-strict']);
    } finally {
      await h.stop();
    }
  });

  it('reads mutated paths from archive artifact metadata and tree-delta content', async () => {
    const h = await boot(
      { staticPolicies: [cleanupPolicy()] },
      {
        [ARTIFACTS_PORT]: artifactsStub([
          { id: 'arc-1', sha256: 'aa', contentType: 'application/octet-stream', sizeBytes: 3, metadata: { mutatedPaths: ['data/m.json'] }, text: '' },
          { id: 'arc-2', sha256: 'bb', contentType: TREE_DELTA, sizeBytes: 40, text: JSON.stringify({ entries: [{ path: 'data/t.json' }] }) },
          { id: 'arc-3', sha256: 'cc', contentType: TREE_DELTA, sizeBytes: 5, text: 'not json' },
        ]),
      }
    );
    try {
      const port = h.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const fromMeta = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactId: 'arc-1' } });
      assert.equal(fromMeta.effectiveTier, 'cleanup');
      const fromDelta = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactIds: ['arc-2'] } });
      assert.equal(fromDelta.effectiveTier, 'cleanup');
      // An archive whose changes cannot be read is treated as one that cannot be undone: the path
      // rules it might hit cannot be ruled out.
      const unparseable = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', args: { artifactIds: ['arc-3'] } });
      assert.equal(unparseable.effectiveTier, 'no_undo');
      assert.deepEqual(unparseable.unreadableArchiveIds, ['arc-3']);
      const missing = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactId: 'missing' } });
      assert.equal(missing.effectiveTier, 'no_undo');
      assert.deepEqual(missing.unreadableArchiveIds, ['missing']);
      const readable = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactIds: ['arc-2'] } });
      assert.equal(readable.unreadableArchiveIds, undefined);
    } finally {
      await h.stop();
    }
  });

  it('escalates an unreadable archive to no_undo only when a rule looks at mutated paths', async () => {
    // Without artifacts@1 no archive can be read.
    const noArtifacts = await boot({ staticPolicies: [cleanupPolicy()] });
    try {
      const ctx = noArtifacts.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const res = await noArtifacts.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactId: 'arc-1' } });
      assert.equal(res.decision, 'require_approval');
      assert.equal(res.code, CODE_UNDO_TIER_NO_UNDO);
      assert.match(res.reason ?? '', /arc-1/);
    } finally {
      await noArtifacts.stop();
    }
    // A policy whose rules never look at paths cannot be changed by them: no escalation.
    const toolOnly = await boot({ staticPolicies: [{ name: 'by-tool', rules: [{ id: 'other', tier: 'cleanup', toolNames: ['y.apply'] }] }] });
    try {
      const port = toolOnly.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT);
      const ctx = toolOnly.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const res = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactId: 'arc-1' } });
      assert.equal(res.effectiveTier, 'one_click');
    } finally {
      await toolOnly.stop();
    }
  });
});

describe('@neusym/kit-reversibility-gate path rules: a name anywhere, and paths outside a list', () => {
  const pathPolicy = {
    name: 'paths',
    rules: [
      { id: 'manifests', tier: 'no_undo', mutatedPathSegments: ['package.json', '.ci'] },
      { id: 'outside-code', tier: 'no_undo', mutatedPathsOutsidePrefixes: ['src/', 'test/'] },
    ],
    defaultTierByEffect: { execute: 'cleanup' },
  };
  const archives = artifactsStub([
    { id: 'deep-manifest', sha256: 'a1', contentType: TREE_DELTA, sizeBytes: 60, text: JSON.stringify({ entries: [{ path: 'src/libs/a/package.json' }] }) },
    { id: 'deep-folder', sha256: 'a2', contentType: TREE_DELTA, sizeBytes: 60, text: JSON.stringify({ entries: [{ path: 'src/.ci/run.yml' }] }) },
    { id: 'outside', sha256: 'a3', contentType: TREE_DELTA, sizeBytes: 60, text: JSON.stringify({ entries: [{ path: 'src/a.ts' }, { path: 'build/x.yml' }] }) },
    { id: 'inside', sha256: 'a4', contentType: TREE_DELTA, sizeBytes: 60, text: JSON.stringify({ entries: [{ path: 'src/a.ts' }, { path: 'test/a.test.ts' }] }) },
    { id: 'similar-name', sha256: 'a5', contentType: TREE_DELTA, sizeBytes: 60, text: JSON.stringify({ entries: [{ path: 'src/package.json.ts' }] }) },
    { id: 'broken', sha256: 'a6', contentType: TREE_DELTA, sizeBytes: 5, text: 'nope' },
  ]);

  it('matches a file or folder name at any depth and a change outside the listed prefixes, and keeps the base tier inside them', async () => {
    const h = await boot({ staticPolicies: [pathPolicy] }, { [ARTIFACTS_PORT]: archives });
    try {
      const port = h.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const tierOf = async (id: string) => {
        const res = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactId: id } });
        return [res.effectiveTier, res.matchedRuleIds];
      };
      assert.deepEqual(await tierOf('deep-manifest'), ['no_undo', ['manifests']]);
      assert.deepEqual(await tierOf('deep-folder'), ['no_undo', ['manifests']]);
      assert.deepEqual(await tierOf('outside'), ['no_undo', ['outside-code']]);
      assert.deepEqual(await tierOf('inside'), ['cleanup', []], 'inside the list the base tier stands');
      assert.deepEqual(await tierOf('similar-name'), ['cleanup', []], 'a segment matches whole names only');

      // The guard holds the deep manifest change for a person, and lets the inside one through to its ladder.
      const held = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactId: 'deep-manifest' } });
      assert.deepEqual([held.decision, held.code], ['require_approval', CODE_UNDO_TIER_NO_UNDO]);
      const outside = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactId: 'outside' } });
      assert.deepEqual([outside.decision, outside.code], ['require_approval', CODE_UNDO_TIER_NO_UNDO]);
      const inside = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactId: 'inside' } });
      assert.notEqual(inside.code, CODE_UNDO_TIER_NO_UNDO);
    } finally {
      await h.stop();
    }
  });

  it('fails closed on an unreadable archive when only the new fields look at paths, and validates them', async () => {
    for (const rule of [
      { id: 'seg', tier: 'cleanup', mutatedPathSegments: ['package.json'] },
      { id: 'out', tier: 'cleanup', mutatedPathsOutsidePrefixes: ['src/'] },
    ]) {
      const h = await boot({ staticPolicies: [{ name: 'only-new', rules: [rule] }] }, { [ARTIFACTS_PORT]: archives });
      try {
        const port = h.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT);
        const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
        const res = await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', args: { archiveArtifactId: 'broken' } });
        assert.deepEqual([res.effectiveTier, res.unreadableArchiveIds], ['no_undo', ['broken']], rule.id);
      } finally {
        await h.stop();
      }
    }

    const h = await boot({});
    try {
      const port = h.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      for (const rule of [
        { id: 'r', tier: 'no_undo', mutatedPathSegments: [] },
        { id: 'r', tier: 'no_undo', mutatedPathSegments: ['a/b'] },
        { id: 'r', tier: 'no_undo', mutatedPathSegments: [''] },
        { id: 'r', tier: 'no_undo', mutatedPathsOutsidePrefixes: 'src/' },
      ]) {
        await assert.rejects(() => port.upsertPolicy(ctx, { name: 'bad', rules: [rule as never] }), /mutatedPath/, JSON.stringify(rule));
      }
      const ok = await port.upsertPolicy(ctx, { name: 'good', rules: [{ id: 'r', tier: 'no_undo', mutatedPathSegments: [' package.json ', 'package.json'], mutatedPathsOutsidePrefixes: ['src/'] }] });
      assert.deepEqual(ok.rules[0]!.mutatedPathSegments, ['package.json']);
    } finally {
      await h.stop();
    }
  });
});

describe('@neusym/kit-reversibility-gate characterization: undo-tier-gate guard', () => {
  it('abstains without policies and for reads; records one_click evaluations as an event', async () => {
    const none = await boot({});
    try {
      const ctx = none.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const res = await none.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'x.apply', effect: 'execute', args: {} });
      assert.equal(res.decision, 'allow');
      assert.equal((await none.kernel.readEvents('t1')).filter((e) => e.type === EVENT_REVERSIBILITY_EVALUATED).length, 0);
    } finally {
      await none.stop();
    }

    const h = await boot({ staticPolicies: [cleanupPolicy()] });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const read = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'x.read', effect: 'read', args: { paths: ['data/a'] } });
      assert.equal(read.decision, 'allow');
      assert.equal((await h.kernel.readEvents('t1')).filter((e) => e.type === EVENT_REVERSIBILITY_EVALUATED).length, 0);

      const oneClick = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'x.apply', effect: 'execute', args: { paths: ['docs/a'] } });
      assert.equal(oneClick.decision, 'allow');
      const events = (await h.kernel.readEvents('t1')).filter((e) => e.type === EVENT_REVERSIBILITY_EVALUATED);
      assert.equal(events.length, 1);
      assert.deepEqual(events[0]?.payload, {
        toolName: 'x.apply',
        effect: 'execute',
        baseTier: 'one_click',
        effectiveTier: 'one_click',
        matchedRuleIds: [],
        policyNames: ['cleanup-ladder'],
      });
    } finally {
      await h.stop();
    }
  });

  it('cleanup tier: denies without the required ok trace, then allows once it is present', async () => {
    let observations: Array<{ toolName: string; status: string }> = [];
    const h = await boot(
      { staticPolicies: [cleanupPolicy({ requiredTraceToolsForCleanup: ['check.backup'] })], requireReviewOnCleanupWhenUnbound: false },
      { [TASKS_PORT]: { getLatestRunForTask: async () => ({ checkpoint: { observations } }) } }
    );
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      const input = { toolName: 'x.apply', effect: 'execute' as const, args: { paths: ['data/a.json'] } };
      const denied = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input);
      assert.equal(denied.decision, 'deny');
      assert.equal(denied.code, CODE_UNDO_TIER_TRACE_REQUIRED);
      observations = [{ toolName: 'check.backup', status: 'error' }];
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input)).code, CODE_UNDO_TIER_TRACE_REQUIRED);
      observations = [{ toolName: 'check.backup', status: 'ok' }];
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input)).decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it('cleanup tier: without review@1 a person approves it instead, unless the operator turns that off', async () => {
    const approved: Array<Record<string, unknown>> = [];
    const h = await boot(
      { staticPolicies: [cleanupPolicy()] },
      { [APPROVALS_PORT]: { listApprovals: async () => approved } }
    );
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const input = { toolName: 'x.apply', effect: 'execute' as const, args: { paths: ['data/a.json'] } };
      const asked = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input);
      assert.equal(asked.decision, 'require_approval');
      assert.equal(asked.code, CODE_UNDO_TIER_REVIEW_REQUIRED);
      approved.push({
        toolName: 'x.apply',
        effect: 'execute',
        paramsHash: approvalParamsHash('x.apply', input.args),
        usedCount: 0,
      });
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input)).decision, 'allow');
    } finally {
      await h.stop();
    }

    const off = await boot({ staticPolicies: [cleanupPolicy()], requireReviewOnCleanupWhenUnbound: false });
    try {
      const ctx = off.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const input = { toolName: 'x.apply', effect: 'execute' as const, args: { paths: ['data/a.json'] } };
      assert.equal((await off.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input)).decision, 'allow');
    } finally {
      await off.stop();
    }
  });

  it('cleanup tier: requires an approved independent review when review@1 is bound', async () => {
    let status = 'pending';
    const seen: string[] = [];
    const h = await boot(
      { staticPolicies: [cleanupPolicy()] },
      { [REVIEW_PORT]: { getLatestForBinding: async (_ctx: unknown, bindingHash: string) => (seen.push(bindingHash), { status }) } }
    );
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const input = { toolName: 'x.apply', effect: 'execute' as const, args: { paths: ['data/a.json'] } };
      const denied = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input);
      assert.equal(denied.decision, 'deny');
      assert.equal(denied.code, CODE_UNDO_TIER_REVIEW_REQUIRED);
      status = 'approved';
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input)).decision, 'allow');
      assert.equal(seen.length, 2);
      assert.equal(seen[0], seen[1]);
    } finally {
      await h.stop();
    }
  });

  it('a refusal says how to ask for the review, and which made-up labels alone raised the tier', async () => {
    const h = await boot(
      { staticPolicies: [cleanupPolicy({ labelTierMap: { cosmetic: 'one_click', migration: 'cleanup' } })] },
      { [REVIEW_PORT]: { getLatestForBinding: async () => undefined } }
    );
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const reason = async (path: string, changeLabels: string[]) =>
        (await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'x.apply', effect: 'execute' as const, args: { paths: [path], changeLabels } })).reason ?? '';
      const how = /Call review\.request with subjectKind "action", subjectId "x\.apply" and args set to exactly the arguments/;
      const made = await reason('src/a.ts', ['bugfix', 'cosmetic']);
      assert.match(made, how);
      assert.match(made, /cleanup and not one_click only because of changeLabels no policy knows: "bugfix"\. Known labels: "cosmetic", "migration"\./);
      // The path, or a label the policy knows, asks for the tier by itself: the labels are not to blame.
      for (const [path, labels] of [['data/a.json', ['bugfix']], ['src/a.ts', ['bugfix', 'migration']]] as const) {
        const text = await reason(path, [...labels]);
        assert.match(text, how);
        assert.doesNotMatch(text, /no policy knows/);
      }
      assert.equal(await reason('src/a.ts', ['cosmetic']), '');
    } finally {
      await h.stop();
    }
  });

  it('requires trusted passing JSON evidence for the configured tiers', async () => {
    const evidence: StubArtifact[] = [];
    const h = await boot(
      { staticPolicies: [cleanupPolicy({ requireTrustedEvidenceTiers: ['cleanup'] })], requireReviewOnCleanupWhenUnbound: false },
      { [ARTIFACTS_PORT]: artifactsStub(evidence) }
    );
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      const input = { toolName: 'x.apply', effect: 'execute' as const, args: { paths: ['data/a.json'] } };
      const denied = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input);
      assert.equal(denied.decision, 'deny');
      assert.equal(denied.code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      evidence.push({ id: 'ev-untrusted', sha256: '1', contentType: 'application/json', sizeBytes: 15, kind: 'evidence', taskId: 'task-1', text: '{"passed":true}' });
      evidence.push({ id: 'ev-failed', sha256: '2', contentType: 'application/json', sizeBytes: 16, trusted: true, kind: 'evidence', taskId: 'task-1', text: '{"passed":false}' });
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input)).code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      evidence.push({ id: 'ev-ok', sha256: '3', contentType: 'application/vnd.x+json', sizeBytes: 15, trusted: true, kind: 'evidence', taskId: 'task-1', text: '{"passed":true}' });
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input)).decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it('fails closed when evidence or a trace is required but the call has no task, or evidence cannot be read', async () => {
    const input = { toolName: 'x.apply', effect: 'execute' as const, args: { paths: ['data/a.json'] } };
    const okEvidence: StubArtifact = { id: 'ev-ok', sha256: '3', contentType: 'application/json', sizeBytes: 15, trusted: true, kind: 'evidence', taskId: 'task-1', text: '{"passed":true}' };

    // Evidence is looked up per task: a call outside any task has none, so it is refused.
    const withArtifacts = await boot(
      { staticPolicies: [cleanupPolicy({ requireTrustedEvidenceTiers: ['cleanup'] })], requireReviewOnCleanupWhenUnbound: false },
      { [ARTIFACTS_PORT]: artifactsStub([okEvidence]) }
    );
    try {
      const noTask = withArtifacts.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const denied = await withArtifacts.kernel.runGuards(POINT_ACTION_AUTHORIZE, noTask, input);
      assert.equal(denied.decision, 'deny');
      assert.equal(denied.code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      const inTask = withArtifacts.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      assert.equal((await withArtifacts.kernel.runGuards(POINT_ACTION_AUTHORIZE, inTask, input)).decision, 'allow');
    } finally {
      await withArtifacts.stop();
    }

    // Without artifacts@1 no evidence can be read, so a tier that requires it is refused, as task.complete is.
    const noArtifacts = await boot({ staticPolicies: [cleanupPolicy({ requireTrustedEvidenceTiers: ['cleanup'] })], requireReviewOnCleanupWhenUnbound: false });
    try {
      const inTask = noArtifacts.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      const denied = await noArtifacts.kernel.runGuards(POINT_ACTION_AUTHORIZE, inTask, input);
      assert.equal(denied.decision, 'deny');
      assert.equal(denied.code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);
    } finally {
      await noArtifacts.stop();
    }

    // A required trace is a task run's observation: a call outside any task has none.
    const trace = await boot(
      { staticPolicies: [cleanupPolicy({ requiredTraceToolsForCleanup: ['check.backup'] })], requireReviewOnCleanupWhenUnbound: false },
      { [TASKS_PORT]: { getLatestRunForTask: async () => ({ checkpoint: { observations: [{ toolName: 'check.backup', status: 'ok' }] } }) } }
    );
    try {
      const noTask = trace.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const denied = await trace.kernel.runGuards(POINT_ACTION_AUTHORIZE, noTask, input);
      assert.equal(denied.decision, 'deny');
      assert.equal(denied.code, CODE_UNDO_TIER_TRACE_REQUIRED);
      const inTask = trace.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      assert.equal((await trace.kernel.runGuards(POINT_ACTION_AUTHORIZE, inTask, input)).decision, 'allow');
    } finally {
      await trace.stop();
    }
  });

  it('ties evidence and traces to the archives the action applies: verifying one never unlocks another', async () => {
    const archives: StubArtifact[] = [
      { id: 'arc-A', sha256: 'aa', contentType: TREE_DELTA, sizeBytes: 40, text: JSON.stringify({ entries: [{ path: 'data/a.json' }] }) },
      { id: 'arc-B', sha256: 'bb', contentType: TREE_DELTA, sizeBytes: 40, text: JSON.stringify({ entries: [{ path: 'data/b.json' }] }) },
    ];
    const evidence = (id: string, body: Record<string, unknown>): StubArtifact => ({
      id, sha256: id, contentType: 'application/json', sizeBytes: 64, trusted: true, kind: 'evidence', taskId: 'task-1', text: JSON.stringify(body),
    });
    const apply = (args: Record<string, unknown>) => ({ toolName: 'x.apply', effect: 'execute' as const, args });

    const items: StubArtifact[] = [...archives, evidence('ev-task', { passed: true }), evidence('ev-A', { passed: true, archiveArtifactId: 'arc-A' })];
    const ev = await boot(
      { staticPolicies: [cleanupPolicy({ requireTrustedEvidenceTiers: ['cleanup'] })], requireReviewOnCleanupWhenUnbound: false },
      { [ARTIFACTS_PORT]: artifactsStub(items) }
    );
    try {
      const ctx = ev.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      assert.equal((await ev.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ archiveArtifactId: 'arc-A' }))).decision, 'allow');
      // Passing evidence for arc-A, or evidence naming no archive, says nothing about arc-B.
      const other = await ev.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ archiveArtifactId: 'arc-B' }));
      assert.equal(other.decision, 'deny');
      assert.equal(other.code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      assert.equal((await ev.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ archiveArtifactIds: ['arc-A', 'arc-B'] }))).code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      // Once every archive applied is covered by passing evidence, the action passes.
      items.push(evidence('ev-AB', { passed: true, archiveArtifactId: 'arc-A', archiveArtifactIds: ['arc-A', 'arc-B'] }));
      assert.equal((await ev.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ archiveArtifactIds: ['arc-A', 'arc-B'] }))).decision, 'allow');
      assert.equal((await ev.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ archiveArtifactId: 'arc-B' }))).decision, 'allow');
      // A failed verification of an archive never covers it.
      items.push({ ...archives[1]!, id: 'arc-C' }, evidence('ev-C', { passed: false, archiveArtifactId: 'arc-C' }));
      assert.equal((await ev.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ archiveArtifactId: 'arc-C' }))).code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);
    } finally {
      await ev.stop();
    }

    let observations: Array<{ toolName: string; status: string; evidence?: Record<string, unknown> }> = [];
    const trace = await boot(
      { staticPolicies: [cleanupPolicy({ requiredTraceToolsForCleanup: ['check.verify'] })], requireReviewOnCleanupWhenUnbound: false },
      {
        [ARTIFACTS_PORT]: artifactsStub(archives),
        [TASKS_PORT]: { getLatestRunForTask: async () => ({ checkpoint: { observations } }) },
      }
    );
    try {
      const ctx = trace.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      observations = [{ toolName: 'check.verify', status: 'ok', evidence: { passed: true, archiveArtifactId: 'arc-A' } }];
      assert.equal((await trace.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ archiveArtifactId: 'arc-A' }))).decision, 'allow');
      const other = await trace.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ archiveArtifactId: 'arc-B' }));
      assert.equal(other.decision, 'deny');
      assert.equal(other.code, CODE_UNDO_TIER_TRACE_REQUIRED);
      assert.equal((await trace.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ archiveArtifactIds: ['arc-A', 'arc-B'] }))).code, CODE_UNDO_TIER_TRACE_REQUIRED);
      // An observation that does not say which archive it checked covers none.
      observations = [{ toolName: 'check.verify', status: 'ok' }];
      assert.equal((await trace.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ archiveArtifactId: 'arc-A' }))).code, CODE_UNDO_TIER_TRACE_REQUIRED);
      // An action that applies no archive is still satisfied by the tool's ok observation alone.
      assert.equal((await trace.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply({ paths: ['data/a.json'] }))).decision, 'allow');
    } finally {
      await trace.stop();
    }
  });

  it('archive scope: evidence another task saved unlocks the call only for the archive, tool and verdict it names', async () => {
    const archives: StubArtifact[] = [
      { id: 'arc-A', sha256: 'aa', contentType: TREE_DELTA, sizeBytes: 40, text: JSON.stringify({ entries: [{ path: 'data/a.json' }] }) },
      { id: 'arc-B', sha256: 'bb', contentType: TREE_DELTA, sizeBytes: 40, text: JSON.stringify({ entries: [{ path: 'data/b.json' }] }) },
    ];
    const evidence = (id: string, body: Record<string, unknown>, extra: Partial<StubArtifact> = {}): StubArtifact => ({
      id, sha256: id, contentType: 'application/json', sizeBytes: 64, trusted: true, kind: 'evidence', taskId: 'task-verify',
      metadata: { producedByTool: 'check.verify' }, text: JSON.stringify(body), ...extra,
    });
    const items: StubArtifact[] = [
      ...archives,
      evidence('ev-A', { passed: true, archiveArtifactId: 'arc-A' }),
      evidence('ev-A-other-tool', { passed: true, archiveArtifactId: 'arc-A' }, { metadata: { producedByTool: 'other.tool' } }),
      evidence('ev-A-unstamped', { passed: true, archiveArtifactId: 'arc-A' }, { metadata: {} }),
      evidence('ev-A-untrusted', { passed: true, archiveArtifactId: 'arc-A' }, { trusted: false }),
      evidence('ev-A-draft', { passed: true, archiveArtifactId: 'arc-A' }, { kind: 'draft' }),
      evidence('ev-B-failed', { passed: false, archiveArtifactId: 'arc-B' }),
      // The applying task's own evidence: an archive-scoped policy reads only what the call names.
      evidence('ev-B-own', { passed: true, archiveArtifactId: 'arc-B' }, { taskId: 'task-merge' }),
    ];
    const apply = (args: Record<string, unknown>) => ({ toolName: 'x.apply', effect: 'execute' as const, args });
    const scoped = (extra: Record<string, unknown>) =>
      cleanupPolicy({ evidenceScope: 'archive', evidenceTools: ['check.verify'], ...extra });

    const ev = await boot(
      { staticPolicies: [scoped({ requireTrustedEvidenceTiers: ['cleanup'] })], requireReviewOnCleanupWhenUnbound: false },
      { [ARTIFACTS_PORT]: artifactsStub(items) }
    );
    try {
      const ctx = ev.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-merge' });
      const code = async (args: Record<string, unknown>) => {
        const res = await ev.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply(args));
        return res.decision === 'deny' ? res.code : res.decision;
      };
      assert.equal(await code({ archiveArtifactId: 'arc-A', evidenceArtifactId: 'ev-A' }), 'allow');
      // Nothing named, the applying task's own evidence, or evidence about another archive: refused.
      assert.equal(await code({ archiveArtifactId: 'arc-A' }), CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      assert.equal(await code({ archiveArtifactId: 'arc-B' }), CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      assert.equal(await code({ archiveArtifactId: 'arc-B', evidenceArtifactId: 'ev-B-own' }), 'allow');
      assert.equal(await code({ archiveArtifactId: 'arc-B', evidenceArtifactId: 'ev-A' }), CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      assert.equal(await code({ archiveArtifactIds: ['arc-A', 'arc-B'], evidenceArtifactIds: ['ev-A'] }), CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      // Evidence from a tool not on the list, unstamped, untrusted, not of kind evidence, or failed: refused.
      for (const id of ['ev-A-other-tool', 'ev-A-unstamped', 'ev-A-untrusted', 'ev-A-draft']) {
        assert.equal(await code({ archiveArtifactId: 'arc-A', evidenceArtifactId: id }), CODE_UNDO_TIER_EVIDENCE_REQUIRED, id);
      }
      assert.equal(await code({ archiveArtifactId: 'arc-B', evidenceArtifactId: 'ev-B-failed' }), CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      // An unknown id is not found; a call that applies no archive has nothing to tie evidence to.
      assert.equal(await code({ archiveArtifactId: 'arc-A', evidenceArtifactId: 'ev-missing' }), CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      assert.equal(await code({ paths: ['data/a.json'], evidenceArtifactId: 'ev-A' }), CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      // Every archive applied must be covered.
      assert.equal(await code({ archiveArtifactIds: ['arc-A', 'arc-B'], evidenceArtifactIds: ['ev-A', 'ev-B-own'] }), 'allow');
    } finally {
      await ev.stop();
    }

    // As a trace, a named artifact the required tool produced counts for the archives it names.
    const trace = await boot(
      { staticPolicies: [scoped({ requiredTraceToolsForCleanup: ['check.verify'] })], requireReviewOnCleanupWhenUnbound: false },
      { [ARTIFACTS_PORT]: artifactsStub(items), [TASKS_PORT]: { getLatestRunForTask: async () => undefined } }
    );
    try {
      const ctx = trace.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-merge' });
      const run = (args: Record<string, unknown>) => trace.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, apply(args));
      assert.equal((await run({ archiveArtifactId: 'arc-A', evidenceArtifactId: 'ev-A' })).decision, 'allow');
      assert.equal((await run({ archiveArtifactId: 'arc-A', evidenceArtifactId: 'ev-A-other-tool' })).code, CODE_UNDO_TIER_TRACE_REQUIRED);
      assert.equal((await run({ archiveArtifactId: 'arc-B', evidenceArtifactId: 'ev-A' })).code, CODE_UNDO_TIER_TRACE_REQUIRED);
      assert.equal((await run({ paths: ['data/a.json'], evidenceArtifactId: 'ev-A' })).code, CODE_UNDO_TIER_TRACE_REQUIRED);
    } finally {
      await trace.stop();
    }

    // Completion is checked against task-scoped policies only: a completion applies no archive.
    const complete = await boot(
      { staticPolicies: [scoped({ requireTrustedEvidenceTiers: ['cleanup'] })], enforceOnTaskComplete: true },
      { [ARTIFACTS_PORT]: artifactsStub([]) }
    );
    try {
      const ctx = complete.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-merge' });
      const res = await complete.kernel.runGuards(POINT_TASK_COMPLETE, ctx, { taskId: 'task-merge', output: 'done', evidenceIds: [], observations: [] });
      assert.equal(res.decision, 'allow');
    } finally {
      await complete.stop();
    }
  });

  it('appliesToTools: a policy governs only the tools it names, and never task completion', async () => {
    const evidence: StubArtifact[] = [];
    const scoped = {
      name: 'apply-only',
      appliesToTools: ['x.apply', 'deploy.*'],
      rules: [{ id: 'mig', tier: 'no_undo', mutatedPathPrefixes: ['migrations/'] }],
      requireTrustedEvidenceTiers: ['one_click'],
    };
    const h = await boot({ staticPolicies: [scoped], enforceOnTaskComplete: true }, { [ARTIFACTS_PORT]: artifactsStub(evidence) });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      const call = (toolName: string, args: Record<string, unknown> = {}) =>
        h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName, effect: 'execute' as const, args });
      // Named tools (exact or by namespace) need the evidence; any other tool is not governed at all.
      assert.equal((await call('x.apply')).code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      assert.equal((await call('deploy.ship')).code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      assert.equal((await call('x.revert')).decision, 'allow');
      assert.equal((await call('x.revert', { paths: ['migrations/001.sql'] })).decision, 'allow');
      assert.equal((await call('deployer.ship')).decision, 'allow');
      // Its rules classify only its tools.
      const port = h.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT);
      assert.equal((await port.evaluateAction(ctx, { toolName: 'x.apply', effect: 'execute', mutatedPaths: ['migrations/1.sql'] })).effectiveTier, 'no_undo');
      assert.equal((await port.evaluateAction(ctx, { toolName: 'x.revert', effect: 'execute', mutatedPaths: ['migrations/1.sql'] })).effectiveTier, 'one_click');
      // A completion is no call to a named tool.
      const done = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, { taskId: 'task-1', output: 'done', evidenceIds: [], observations: [] });
      assert.equal(done.decision, 'allow');
      // Once the evidence is there, the named tool passes.
      evidence.push({ id: 'ev', sha256: 'e', contentType: 'application/json', sizeBytes: 15, trusted: true, kind: 'evidence', taskId: 'task-1', text: '{"passed":true}' });
      assert.equal((await call('x.apply')).decision, 'allow');
    } finally {
      await h.stop();
    }
    for (const bad of [[], [''], ['x.*.y'], ['has space']]) {
      await assert.rejects(boot({ staticPolicies: [{ ...scoped, appliesToTools: bad }] }), /appliesToTools/, JSON.stringify(bad));
    }
  });

  it('archive scope: a policy that requires evidence must name the tools whose evidence counts', async () => {
    const h = await boot({});
    try {
      const port = h.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const base = { name: 'scoped', rules: [], requireTrustedEvidenceTiers: ['cleanup' as const] };
      await assert.rejects(port.upsertPolicy(ctx, { ...base, evidenceScope: 'archive' }), /evidenceTools/);
      await assert.rejects(port.upsertPolicy(ctx, { ...base, evidenceScope: 'archive', evidenceTools: [' '] }), /evidenceTools/);
      await assert.rejects(port.upsertPolicy(ctx, { ...base, evidenceScope: 'other' as 'task' }), /evidenceScope/);
      const saved = await port.upsertPolicy(ctx, { ...base, evidenceScope: 'archive', evidenceTools: ['check.verify', 'check.verify'] });
      assert.equal(saved.evidenceScope, 'archive');
      assert.deepEqual(saved.evidenceTools, ['check.verify']);
    } finally {
      await h.stop();
    }
    // Static policies are validated the same way when the kit starts.
    await assert.rejects(boot({ staticPolicies: [{ name: 'bad', rules: [], requireTrustedEvidenceTiers: ['cleanup'], evidenceScope: 'archive' }] }), /evidenceTools/);
  });

  it('no_undo tier: requires approval unless an unused matching approval exists', async () => {
    const args = { paths: ['data/a.json'] };
    let approvals: Array<Record<string, unknown>> = [];
    const h = await boot(
      { staticPolicies: [{ name: 'hard', rules: [{ id: 'data-dir', tier: 'no_undo', mutatedPathPrefixes: ['data/'] }] }] },
      { [APPROVALS_PORT]: { listApprovals: async () => approvals } }
    );
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const input = { toolName: 'x.apply', effect: 'execute' as const, args };
      const needs = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input);
      assert.equal(needs.decision, 'require_approval');
      assert.equal(needs.code, CODE_UNDO_TIER_NO_UNDO);
      const matching = { toolName: 'x.apply', effect: 'execute', paramsHash: approvalParamsHash('x.apply', args), status: 'approved' };
      approvals = [{ ...matching, usedCount: 1 }];
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input)).decision, 'require_approval');
      approvals = [{ ...matching, paramsHash: 'other' }];
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input)).decision, 'require_approval');
      approvals = [matching];
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, input)).decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it('task.complete: enforces trusted evidence only when enforceOnTaskComplete is set', async () => {
    const completeInput = { taskId: 'task-1', output: 'done', evidenceIds: [], observations: [] };
    const evidence: StubArtifact[] = [];
    const policy = cleanupPolicy({ requireTrustedEvidenceTiers: ['cleanup'] });

    const lax = await boot({ staticPolicies: [policy] }, { [ARTIFACTS_PORT]: artifactsStub(evidence) });
    try {
      const ctx = lax.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      assert.equal((await lax.kernel.runGuards(POINT_TASK_COMPLETE, ctx, completeInput)).decision, 'allow');
    } finally {
      await lax.stop();
    }

    const strict = await boot({ staticPolicies: [policy], enforceOnTaskComplete: true }, { [ARTIFACTS_PORT]: artifactsStub(evidence) });
    try {
      const ctx = strict.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      const denied = await strict.kernel.runGuards(POINT_TASK_COMPLETE, ctx, completeInput);
      assert.equal(denied.decision, 'deny');
      assert.equal(denied.code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);
      evidence.push({ id: 'ev-ok', sha256: '3', contentType: 'application/json', sizeBytes: 15, trusted: true, kind: 'evidence', taskId: 'task-1', text: '{"passed":true}' });
      assert.equal((await strict.kernel.runGuards(POINT_TASK_COMPLETE, ctx, completeInput)).decision, 'allow');
    } finally {
      await strict.stop();
    }

    const noEvidencePolicy = await boot({ staticPolicies: [cleanupPolicy()], enforceOnTaskComplete: true });
    try {
      const ctx = noEvidencePolicy.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
      assert.equal((await noEvidencePolicy.kernel.runGuards(POINT_TASK_COMPLETE, ctx, completeInput)).decision, 'allow');
    } finally {
      await noEvidencePolicy.stop();
    }
  });
});
