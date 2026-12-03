import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { DIAGNOSTICS_PORT, type DiagnosticsPort, type FailureReport } from '@neusym/contract-diagnostics';
import type { EvalRunReport, EvalSuiteSummary } from '@neusym/contract-evals';
import { QUEUE_PORT } from '@neusym/contract-queue';
import { SCHEDULER_PORT, TIMER_SIGNAL_KIND, type SchedulerPort } from '@neusym/contract-scheduler';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import type { StoredEvent } from '@neusym/sdk';
import { executeCommand, openWorkspace, planWorkspaceDir, runCli, type WorkspaceSession } from '../src/index.js';
import { renderEvalReport, renderSuites } from '../src/render.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const demoDir = resolve(repoRoot, 'examples/demo-product');
const hasSupplyChainKit = existsSync(join(repoRoot, 'kits/safety/supply-chain/src'));

describe('@neusym/cli plan command (package-name loading & kernel socket rules)', () => {
  it('plans examples/demo-product cleanly by package name and demand-driven driver selection', async () => {
    const summary = await planWorkspaceDir(demoDir, repoRoot);
    assert.equal(summary.profile, 'test');
    assert.equal(summary.level, 'review');
    assert.equal(summary.kits.length, 13);
    assert.ok(summary.kits.includes('intake') && summary.kits.includes('injection-guard') && summary.kits.includes('worker-pool'));
    assert.ok(summary.kits.includes('scheduler'));
    assert.equal(summary.drivers.store, 'store-memory');
    assert.equal(summary.drivers.bus, 'bus-inproc');
    // worker-pool needs queue@1, so the profile's queue driver is bound
    assert.equal(summary.drivers.queue, 'queue-memory');
    // Demand-driven: review kits do not pull in unused drivers like runner or index
    assert.equal(summary.drivers.runner, undefined);
    assert.equal(summary.drivers.index, undefined);

    const cliRes = await runCli(['plan', demoDir], repoRoot);
    assert.equal(cliRes.exitCode, 0);
    const parsed = JSON.parse(cliRes.stdout) as { level: string; kits: string[] };
    assert.equal(parsed.level, 'review');
    assert.equal(parsed.kits.length, 13);
  });

  it('Rule 8: allows unplugging observability at review, while kernel Z5 refuses omitting injection-guard', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-sockets-'));
    try {
      cpSync(demoDir, dir, { recursive: true, filter: (src) => !src.includes('node_modules') && !src.includes('dist') });
      const wsPath = join(dir, 'workspace.json');

      // Unplugging observability MUST succeed (no fixed kit-id list!)
      const wsNoObs = JSON.parse(readFileSync(wsPath, 'utf8')) as { kits: string[] };
      wsNoObs.kits = wsNoObs.kits.filter((k) => !k.includes('observability'));
      writeFileSync(wsPath, JSON.stringify(wsNoObs));
      const plannedNoObs = await planWorkspaceDir(dir, repoRoot);
      assert.equal(plannedNoObs.kits.length, 12);
      assert.equal(plannedNoObs.drivers.telemetry, undefined);

      // Omitting injection-guard MUST fail via kernel Z5 socket check
      const wsNoGuard = JSON.parse(readFileSync(wsPath, 'utf8')) as { kits: string[] };
      wsNoGuard.kits = wsNoGuard.kits.filter((k) => !k.includes('injection-guard'));
      writeFileSync(wsPath, JSON.stringify(wsNoGuard));
      await assert.rejects(() => planWorkspaceDir(dir, repoRoot), /\[Z5\].*taint/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Rule 1: loads an external kit package from outside kits/<section>/ by package name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-ext-'));
    try {
      cpSync(demoDir, dir, { recursive: true, filter: (src) => !src.includes('node_modules') && !src.includes('dist') });

      // Install a third-party kit inside the workspace's own node_modules (outside kits/<section>/)
      const extKitDir = join(dir, 'node_modules', '@acme', 'kit-extra-guard');
      mkdirSync(extKitDir, { recursive: true });
      writeFileSync(
        join(extKitDir, 'package.json'),
        JSON.stringify({
          name: '@acme/kit-extra-guard',
          version: '0.1.0',
          type: 'module',
          exports: { '.': './index.js', './kit.json': './kit.json' },
        })
      );
      // A kit is code as well as a manifest: planning refuses a package with nothing to run.
      writeFileSync(join(extKitDir, 'index.js'), 'export default {};\n');
      writeFileSync(
        join(extKitDir, 'kit.json'),
        JSON.stringify({
          id: 'extra-guard',
          version: '0.1.0',
          needs: { minLevel: 'review' },
          provides: [],
          requires: [],
          optional: [],
          owns: [],
          collections: [],
          runs: [],
          contributes: [
            // Shares phase "budget" with @neusym/kit-budget (Rule 6: phases allow multiple kits)
            { point: 'action.authorize', kind: 'guard', stage: 'acme-extra', phase: 'budget' },
          ],
          events: { publishes: [], listens: [] },
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        })
      );

      const wsPath = join(dir, 'workspace.json');
      const ws = JSON.parse(readFileSync(wsPath, 'utf8')) as { kits: string[] };
      ws.kits.push('@acme/kit-extra-guard@0.1.0');
      writeFileSync(wsPath, JSON.stringify(ws));

      const summary = await planWorkspaceDir(dir, repoRoot);
      assert.ok(summary.kits.includes('extra-guard'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses manifest-only scaffolds, versions the installed package does not have, and packs that cannot run tasks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-runnable-'));
    try {
      cpSync(demoDir, dir, { recursive: true, filter: (src) => !src.includes('node_modules') && !src.includes('dist') });
      const wsPath = join(dir, 'workspace.json');
      const original = readFileSync(wsPath, 'utf8');
      const write = (edit: (ws: { kits: string[] }) => void): void => {
        const ws = JSON.parse(original) as { kits: string[] };
        edit(ws);
        writeFileSync(wsPath, JSON.stringify(ws));
      };

      // A designed-but-unbuilt kit has a kit.json and no code: it must not plan cleanly.
      const scaffold = join(dir, 'node_modules', 'manifest-only-fixture');
      mkdirSync(scaffold, { recursive: true });
      writeFileSync(join(scaffold, 'package.json'), JSON.stringify({
        name: 'manifest-only-fixture', version: '0.1.0', exports: { './kit.json': './kit.json' },
      }));
      cpSync(join(repoRoot, 'kits/tasks/tasks/kit.json'), join(scaffold, 'kit.json'));
      write((ws) => ws.kits.push('manifest-only-fixture@0.1.0'));
      await assert.rejects(() => planWorkspaceDir(dir, repoRoot), /manifest-only-fixture.*no runnable entry point/);

      // A requested version the installed package does not have is an error, not ignored.
      write((ws) => {
        ws.kits = ws.kits.map((k) => (k.startsWith('@neusym/kit-intake') ? '@neusym/kit-intake@99.0.0' : k));
      });
      await assert.rejects(() => planWorkspaceDir(dir, repoRoot), /kit-intake" is version 0\.1\.0.*"99\.0\.0"/);
      write((ws) => {
        ws.kits = ws.kits.map((k) => (k.startsWith('@neusym/kit-intake') ? '@neusym/kit-intake@^0.1.0' : k));
      });
      assert.equal((await planWorkspaceDir(dir, repoRoot)).kits.length, 13);

      // Without harness nothing provides executor@1, which the demo pack needs to run its tasks.
      write((ws) => {
        ws.kits = ws.kits.filter((k) => !k.includes('kit-harness'));
      });
      await assert.rejects(() => planWorkspaceDir(dir, repoRoot), /requires port "executor@1"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists the drivers a pack and its connectors ask for, as boot loads them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-pack-ports-'));
    try {
      mkdirSync(join(dir, 'packs', 'archive', 'conn'), { recursive: true });
      writeFileSync(
        join(dir, 'packs', 'archive', 'pack.json'),
        JSON.stringify({ id: 'archive', version: '1.0.0', needsPorts: ['blobs@1'], connectors: { store: './conn/index.mjs' }, line: [] })
      );
      writeFileSync(
        join(dir, 'packs', 'archive', 'conn', 'manifest.json'),
        JSON.stringify({
          id: 'archive-store',
          version: '1.0.0',
          requires: [],
          optional: ['search-index@1'],
          network: false,
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        })
      );
      writeFileSync(join(dir, 'packs', 'archive', 'conn', 'index.mjs'), 'export default {};\n');
      writeFileSync(
        join(dir, 'workspace.json'),
        JSON.stringify({ level: 'empty', profile: 'test', kits: [], packs: ['./packs/archive/pack.json'] })
      );
      const summary = await planWorkspaceDir(dir, repoRoot);
      // No kit asks for either port: the pack does, and its connector optionally.
      assert.equal(summary.drivers.blobs, 'blobs-memory');
      assert.equal(summary.drivers['search-index'], 'search-index-memory');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Rule 11: rejects misspelled config keys or config for an unloaded kit in workspace.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-cfg-'));
    try {
      cpSync(demoDir, dir, { recursive: true, filter: (src) => !src.includes('node_modules') && !src.includes('dist') });
      const wsPath = join(dir, 'workspace.json');
      const ws = JSON.parse(readFileSync(wsPath, 'utf8')) as Record<string, unknown>;
      ws.kitConfigs = { harness: { maxStep: 10 } };
      writeFileSync(wsPath, JSON.stringify(ws));
      await assert.rejects(() => planWorkspaceDir(dir, repoRoot), /unknown config key/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const inspectTurn = (id: string, itemId: string) => ({ toolCalls: [{ id, toolName: 'demo_inspect', args: { itemId } }] });

describe('@neusym/cli run, runs, report, feedback and eval (the learning loop from the command line)', () => {
  it('runs a task with a trace view, then lists, reports, rates and replays it in one session', async () => {
    const session = await openWorkspace(demoDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: {
        model: {
          turns: [
            // The recorded run: reads item-1, then answers wrongly.
            inspectTurn('c1', 'item-1'),
            { text: 'item-1 is broken' },
            // The replay: reads the same item (answered from the recording) and answers right.
            inspectTurn('c2', 'item-1'),
            { text: 'item-1 is healthy' },
          ],
        },
      },
    });
    try {
      const run = await executeCommand(session, 'run', ['Inspect', 'item-1']);
      assert.equal(run.exitCode, 0, run.stdout);
      assert.match(run.stdout, /· completed/);
      assert.match(run.stdout, /answer:\n  item-1 is broken/);
      // The trace view shows the run's tree down to each model and tool call.
      for (const line of [/^task\.run task_\S+  completed/m, /├─ step 0  tool_calls/, /model\.call  scripted-v1  140 tok/, /tool\.call demo_inspect  ok/, /guard action\.authorize  allow/]) {
        assert.match(run.stdout, line);
      }
      assert.match(run.stdout, /summary: ok · 2 step\(s\) · 2 model call\(s\) · 280 tokens · \$0\.0010 · 1 tool call\(s\) · manifest rm_/);
      const runId = /run (run_\S+) ·/.exec(run.stdout)![1]!;
      // Admission and run share one trace: the intake guards show up in the run's trace view
      assert.match(run.stdout, /guard trigger\.admit  allow/);
      assert.doesNotMatch(run.stdout, /event delivery:/);

      // The event log reads back per run and per trace, with the actor and the chain depth stamped
      const traceId = /^trace (\S+)$/m.exec(run.stdout)![1]!;
      const runEvents = JSON.parse((await executeCommand(session, 'events', ['--run', runId, '--json'])).stdout) as StoredEvent[];
      assert.ok(runEvents.some((e) => e.type === 'model.called'));
      assert.ok(runEvents.every((e) => e.runId === runId && e.actorId === 'cli' && e.depth === 0 && e.traceId === traceId));
      const admitted = await executeCommand(session, 'events', ['--trace', traceId, '--type', 'intake.accepted']);
      assert.match(admitted.stdout, /^seq\s+time\s+type\s+source\s+depth\s+actor\s+caused by/);
      assert.match(admitted.stdout, /intake\.accepted\s+intake\s+0\s+cli\s+-/);
      assert.equal((await executeCommand(session, 'events', ['--failures'])).stdout, 'No failed deliveries.');
      const paged = await executeCommand(session, 'events', ['--limit', '2']);
      assert.match(paged.stdout, /\(first 2; continue with --after \d+\)$/);

      const runs = await executeCommand(session, 'runs', []);
      assert.match(runs.stdout, new RegExp(`${runId}\\s+task_\\S+\\s+completed\\s+ok`));
      const byTool = await executeCommand(session, 'report', ['--by', 'tool']);
      assert.match(byTool.stdout, /tool report · 1 run\(s\) · 0 failed/);
      const byRefusal = await executeCommand(session, 'report', ['--by', 'refusal']);
      assert.match(byRefusal.stdout, /refusal report · 1 run\(s\) · 0 failed\nNo refusals recorded\./);
      assert.match(byTool.stdout, /demo_inspect\s+1\s+0\s+0%/);

      // The demo workspace auto-captures runs rated down into the "rated-down" suite.
      const rated = await executeCommand(session, 'feedback', [runId, 'down', '--correction', 'item-1 is healthy', '--label', 'wrong-answer']);
      assert.match(rated.stdout, new RegExp(`run ${runId} rated down · eval case in rated-down`));
      const listed = await executeCommand(session, 'runs', ['--feedback', 'down', '--json']);
      assert.equal((JSON.parse(listed.stdout) as unknown[]).length, 1);

      const cases = await executeCommand(session, 'eval', ['rated-down'], 'list');
      assert.match(cases.stdout, /completed passes|completed fails/);
      assert.match(cases.stdout, /"outputExcludes":\["item-1 is broken"\]/);

      const replay = await executeCommand(session, 'eval', ['rated-down'], 'run');
      assert.equal(replay.exitCode, 0, replay.stdout);
      assert.match(replay.stdout, /1 case\(s\) × 1 · pass 100% · pass\^1 100% · 1 fixed · 0 regressed/);
      assert.match(replay.stdout, /fixed {5}rated down/);
      // The replay is a shadow run: live listings leave it out.
      assert.equal((JSON.parse((await executeCommand(session, 'runs', ['--json'])).stdout) as unknown[]).length, 1);
      assert.equal((JSON.parse((await executeCommand(session, 'runs', ['--json', '--shadow'])).stdout) as unknown[]).length, 2);
    } finally {
      await session.close();
    }
  });

  it('runs queued tasks with `work`, under each task\'s own actor and trace', async () => {
    const session = await openWorkspace(demoDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [{ text: 'first answer' }, { text: 'second answer' }] } },
    });
    try {
      const tasks = session.port<TasksPort>(TASKS_PORT)!;
      const queued = [
        await tasks.createTask(session.newContext(), { prompt: 'one' }),
        await tasks.createTask(session.newContext(), { prompt: 'two' }),
      ];
      const worked = await executeCommand(session, 'work', ['--json']);
      assert.equal(worked.exitCode, 0, worked.stdout);
      const { outcomes } = JSON.parse(worked.stdout) as { outcomes: { taskId: string; outcome: string }[] };
      assert.deepEqual(outcomes.map((o) => o.outcome).sort(), ['completed', 'completed']);
      assert.deepEqual(outcomes.map((o) => o.taskId).sort(), queued.map((t) => t.id).sort());
      for (const t of queued) {
        const events = await session.kernel.readEvents(session.tenantId, { taskId: t.id });
        assert.ok(events.every((e) => e.actorId === 'cli'));
      }
      assert.equal((await executeCommand(session, 'work', [])).stdout, 'Nothing queued.');
    } finally {
      await session.close();
    }
  });

  it('`work` fires due timers first, so a task parked on one wakes and runs in the same call', async () => {
    const session = await openWorkspace(demoDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [{ text: 'checked again' }] } },
    });
    try {
      const tasks = session.port<TasksPort>(TASKS_PORT)!;
      const scheduler = session.port<SchedulerPort>(SCHEDULER_PORT)!;
      const ctx = session.newContext();
      const task = await tasks.createTask(ctx, { prompt: 'check again later' });
      await tasks.transitionTask(ctx, task.id, 'running');
      const timer = await scheduler.scheduleTimer(ctx, { delayMs: 0, taskId: task.id });
      await tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: { kind: TIMER_SIGNAL_KIND, ref: timer.id } });

      const worked = await executeCommand(session, 'work', ['--json']);
      assert.equal(worked.exitCode, 0, worked.stdout);
      const report = JSON.parse(worked.stdout) as { timersFired: number; outcomes: { taskId: string; outcome: string }[] };
      assert.equal(report.timersFired, 1);
      assert.ok(report.outcomes.some((o) => o.taskId === task.id && o.outcome === 'completed'));
      const done = await tasks.getTask(ctx, task.id);
      assert.equal(done?.status, 'completed');
      assert.equal(done?.signal?.ref, timer.id);
      assert.equal((await scheduler.getTimer(ctx, timer.id))?.status, 'fired');
    } finally {
      await session.close();
    }
  });

  it('`work --watch` keeps working a full queue without pausing, and stops after the current batch on Ctrl-C', async () => {
    /** A session whose queue is never empty (or always empty), stopped with SIGINT after `stopAfter` batches. */
    const watch = async (leased: number, stopAfter: number) => {
      let batches = 0;
      const workers: WorkersPort = {
        async runPending() {
          batches++;
          if (batches === stopAfter) process.emit('SIGINT');
          return { leased, outcomes: [] };
        },
      };
      const port = (name: string) => (name === WORKERS_PORT ? workers : undefined);
      const session = {
        kernel: { settleEvents: async () => {}, drainEvents: async () => ({ failures: [] }), getPort: port },
        port,
      } as unknown as WorkspaceSession;
      const startedMs = Date.now();
      const result = await executeCommand(session, 'work', ['--watch', '--interval', '60000', '--json']);
      return { batches, result, elapsedMs: Date.now() - startedMs };
    };

    // Only the command's own handler may see the simulated Ctrl-C (not the test runner's).
    const others = process.listeners('SIGINT');
    process.removeAllListeners('SIGINT');
    try {
      // Busy: no 60 s pause after round 50, and Ctrl-C ends the loop after the batch it came in.
      const busy = await watch(1, 60);
      assert.equal(busy.batches, 60);
      assert.equal(busy.result.exitCode, 0);
      assert.ok(busy.elapsedMs < 10_000, `took ${busy.elapsedMs} ms`);
      // Idle: Ctrl-C during the wait between polls ends it at once.
      const idleStop = setTimeout(() => process.emit('SIGINT'), 50);
      const idle = await watch(0, -1);
      clearTimeout(idleStop);
      assert.equal(idle.batches, 1);
      assert.ok(idle.elapsedMs < 10_000, `took ${idle.elapsedMs} ms`);
      assert.equal(process.listenerCount('SIGINT'), 0);

      // A transient delivery error (a busy database) is reported, and the watcher keeps working.
      let polls = 0;
      let failOnce = true;
      const flakyPort = (name: string) =>
        name === WORKERS_PORT
          ? {
              async runPending() {
                polls++;
                if (polls === 3) process.emit('SIGINT');
                return { leased: 1, outcomes: [] };
              },
            }
          : undefined;
      const flaky = {
        kernel: { settleEvents: async () => {}, drainEvents: async () => ({ failures: [] }), getPort: flakyPort },
        takeDeliveryFailures: () => {
          if (failOnce) {
            failOnce = false;
            throw new Error('Event delivery failed: SQLITE_BUSY');
          }
          return [];
        },
        port: flakyPort,
      } as unknown as WorkspaceSession;
      const stderrWrite = process.stderr.write;
      let stderr = '';
      process.stderr.write = ((chunk: string) => {
        stderr += chunk;
        return true;
      }) as typeof process.stderr.write;
      try {
        const kept = await executeCommand(flaky, 'work', ['--watch', '--json']);
        assert.equal(kept.exitCode, 0);
      } finally {
        process.stderr.write = stderrWrite;
      }
      assert.equal(polls, 3, 'kept polling after the delivery error');
      assert.match(stderr, /SQLITE_BUSY \(continuing\)/);
    } finally {
      for (const listener of others) process.on('SIGINT', listener);
    }
  });

  it('`work` reports kit jobs and fails on a dead one; `--watch` wakes when a task is queued and stops on SIGTERM', async () => {
    const deadJob = {
      tenantId: 'default',
      kind: 'memory-consolidation/consolidate',
      key: 'scope-1',
      jobId: 'job-1',
      attempt: 3,
      outcome: 'gave_up' as const,
      error: 'embedding service down',
    };
    /** A session whose workers answer from `batches`, with a queue that tells subscribers about new tasks. */
    const fakeSession = (batches: ((n: number) => Awaited<ReturnType<WorkersPort['runPending']>>)) => {
      let calls = 0;
      const subscribers = new Map<string, () => void>();
      const workers: WorkersPort = {
        async runPending() {
          calls++;
          return batches(calls);
        },
      };
      const queue = {
        subscribe(name: string, onAvailable: () => void) {
          subscribers.set(name, onAvailable);
          return () => subscribers.delete(name);
        },
      };
      const port = (name: string) => (name === WORKERS_PORT ? workers : name === QUEUE_PORT ? queue : undefined);
      const session = {
        kernel: {
          settleEvents: async () => {},
          drainEvents: async () => ({ failures: [] }),
          getPort: port,
          // The kit providing workers@1 is found by its port, whatever its id.
          plan: { portProviders: new Map([[WORKERS_PORT, 'kit:pool']]) },
        },
        kitConfigs: { pool: { allowedRoles: ['coder'] } },
        port,
      } as unknown as WorkspaceSession;
      return { session, subscribers, calls: () => calls };
    };

    // One-shot: the dead kit job is listed with the tasks, and the exit code says something died.
    const once = fakeSession((n) => (n === 1 ? { leased: 1, outcomes: [], jobOutcomes: [deadJob] } : { leased: 0, outcomes: [] }));
    const oneShot = await executeCommand(once.session, 'work', []);
    assert.equal(oneShot.exitCode, 1);
    assert.match(oneShot.stdout, /kit job\s+key\s+tenant\s+attempt\s+outcome\s+error/);
    assert.match(oneShot.stdout, /memory-consolidation\/consolidate\s+scope-1\s+default\s+3\s+gave_up\s+embedding service down/);
    assert.equal(once.subscribers.size, 0, 'one-shot work subscribes to nothing');

    // Watch: idle on a 60 s poll, woken by a task queued on a role's queue, stopped by SIGTERM.
    // (Its watcher prints the dead job's line to stdout as it happens: capturing stdout here would
    // also swallow the test runner's own report lines.)
    const others = process.listeners('SIGTERM');
    process.removeAllListeners('SIGTERM');
    try {
      const watched = fakeSession((n) => {
        if (n === 2) {
          process.emit('SIGTERM');
          return { leased: 1, outcomes: [], jobOutcomes: [deadJob] };
        }
        return { leased: 0, outcomes: [] };
      });
      const queued = setTimeout(() => watched.subscribers.get('tasks:coder')?.(), 50);
      const startedMs = Date.now();
      let result: Awaited<ReturnType<typeof executeCommand>>;
      try {
        result = await executeCommand(watched.session, 'work', ['--watch', '--interval', '60000', '--json']);
      } finally {
        clearTimeout(queued);
      }
      assert.ok(Date.now() - startedMs < 10_000, 'the queued task woke the watcher before the poll');
      assert.equal(watched.calls(), 2, 'SIGTERM stopped the watcher after the batch it came in');
      assert.equal(result.exitCode, 1);
      assert.deepEqual((JSON.parse(result.stdout) as { jobOutcomes: unknown[] }).jobOutcomes, [deadJob]);
      assert.deepEqual([...watched.subscribers.keys()], [], 'the watcher unsubscribed from the queues');
      assert.equal(process.listenerCount('SIGTERM'), 0);
    } finally {
      for (const listener of others) process.on('SIGTERM', listener);
    }
  });

  it('keeps runs across separate invocations on a durable store, and reports an interrupted run as resumable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-loop-'));
    try {
      cpSync(demoDir, dir, { recursive: true, filter: (src) => !src.includes('node_modules') && !src.includes('dist') });
      const wsPath = join(dir, 'workspace.json');
      const ws = JSON.parse(readFileSync(wsPath, 'utf8')) as Record<string, unknown>;
      ws.bindingOverrides = { store: { driver: '@neusym/driver-store-sqlite', config: { path: join(dir, 'state.db') } } };
      writeFileSync(wsPath, JSON.stringify(ws));
      const turnsFile = join(dir, 'turns.json');
      writeFileSync(turnsFile, JSON.stringify([inspectTurn('c1', 'item-1'), { text: 'item-1 is healthy' }]));

      const first = await runCli(['run', dir, 'Inspect item-1', '--model-turns', turnsFile], repoRoot);
      assert.equal(first.exitCode, 0, first.stdout);
      // No turns left this time: the model call fails, the run is interrupted and stays resumable.
      const second = await runCli(['run', dir, 'Inspect item-2'], repoRoot);
      assert.equal(second.exitCode, 1);
      assert.match(second.stdout, /· interrupted/);
      assert.match(second.stdout, /error: ScriptedModel exhausted/);
      assert.match(second.stdout, /resume it with --resume task_/);
      assert.match(second.stdout, /✗ model\.call  model-scripted  MODEL_CALL_FAILED/);

      const runs = await runCli(['runs', dir, '--json'], repoRoot);
      const listed = JSON.parse(runs.stdout) as { category: string }[];
      assert.deepEqual(listed.map((r) => r.category).sort(), ['model_error', 'ok']);
      const report = await runCli(['report', dir, '--by', 'haltCode'], repoRoot);
      assert.match(report.stdout, /MODEL_CALL_FAILED\s+1\s+1\s+100%/);

      const defectReport = await runCli(['report', dir, '--by', 'defect'], repoRoot);
      assert.equal(defectReport.exitCode, 0, defectReport.stdout);
      assert.match(defectReport.stdout, /defect report · 2 run\(s\) · 1 failed/);
      assert.match(defectReport.stdout, /No defects recorded\./);

      const usage = await runCli(['nope'], repoRoot);
      assert.equal(usage.exitCode, 1);
      assert.match(usage.stdout, /neusym eval run <dir> <suite>/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports defect tags by defect across several runs: tagged runs, failures, sources and example runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-defects-'));
    try {
      cpSync(demoDir, dir, { recursive: true, filter: (src) => !src.includes('node_modules') && !src.includes('dist') });
      const wsPath = join(dir, 'workspace.json');
      const ws = JSON.parse(readFileSync(wsPath, 'utf8')) as Record<string, unknown>;
      ws.bindingOverrides = { store: { driver: '@neusym/driver-store-sqlite', config: { path: join(dir, 'state.db') } } };
      writeFileSync(wsPath, JSON.stringify(ws));
      const turnsFile = join(dir, 'turns.json');
      writeFileSync(turnsFile, JSON.stringify([inspectTurn('c1', 'item-1'), { text: 'item-1 is healthy' }]));
      assert.equal((await runCli(['run', dir, 'Inspect item-1', '--model-turns', turnsFile], repoRoot)).exitCode, 0);
      // No turns left: this run fails (interrupted by a model error).
      assert.equal((await runCli(['run', dir, 'Inspect item-2'], repoRoot)).exitCode, 1);
      const runs = JSON.parse((await runCli(['runs', dir, '--json'], repoRoot)).stdout) as { runId: string; category: string }[];
      const okRun = runs.find((r) => r.category === 'ok')!.runId;
      const failedRun = runs.find((r) => r.category === 'model_error')!.runId;

      // Tags come from validators, verifiers and people through the port; the CLI only reports them.
      const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
      try {
        const diagnostics = session.port<DiagnosticsPort>(DIAGNOSTICS_PORT)!;
        const ctx = session.newContext({ actorId: 'reviewer-1' });
        await diagnostics.registerDefectDefinition!(ctx, { id: 'wrong-total', title: 'Wrong total', severity: 'high' });
        await diagnostics.registerDefectDefinition!(ctx, { id: 'missing-citation', title: 'Missing citation', severity: 'medium' });
        await diagnostics.tagRunDefect!(ctx, { runId: okRun, defectId: 'wrong-total', source: 'validator' });
        await diagnostics.tagRunDefect!(ctx, { runId: failedRun, defectId: 'wrong-total', source: 'verifier' });
        // A second verifier finding on the same run counts as a source, not as another run.
        await diagnostics.tagRunDefect!(ctx, { runId: failedRun, defectId: 'wrong-total', source: 'verifier', dedupeKey: 'second-check' });
        await diagnostics.tagRunDefect!(ctx, { runId: okRun, defectId: 'missing-citation', source: 'person', summary: 'No source given.' });
      } finally {
        await session.close();
      }

      const report = await runCli(['report', dir, '--by', 'defect'], repoRoot);
      assert.equal(report.exitCode, 0, report.stdout);
      const lines = report.stdout.split('\n');
      assert.equal(lines[0], 'defect report · 2 run(s) · 1 failed');
      assert.match(lines[1]!, /^defect\s+tagged\s+failed\s+rate\s+cost\s+what went wrong\s+examples$/);
      // Most failures first: the defect seen on the failed run leads.
      assert.equal(lines.length, 4, report.stdout);
      assert.match(lines[2]!, /^wrong-total\s+2\s+1\s+50%\s+\$\d+\.\d{4}\s+verifier×2 validator×1\s+\S+ \S+$/);
      assert.deepEqual(lines[2]!.split(/\s+/).slice(-2).sort(), [okRun, failedRun].sort());
      assert.match(lines[3]!, new RegExp(`^missing-citation\\s+1\\s+0\\s+0%\\s+\\$\\d+\\.\\d{4}\\s+person×1\\s+${okRun}$`));

      const json = JSON.parse((await runCli(['report', dir, '--by', 'defect', '--json'], repoRoot)).stdout) as FailureReport;
      assert.deepEqual(
        json.rows.map((r) => [r.key, r.total, r.failed, r.codes]),
        [
          ['wrong-total', 2, 1, { verifier: 2, validator: 1 }],
          ['missing-citation', 1, 0, { person: 1 }],
        ]
      );
      assert.equal(json.truncated, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('follows a session from start to end across invocations, and keeps only what --capture allows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-session-'));
    try {
      cpSync(demoDir, dir, { recursive: true, filter: (src) => !src.includes('node_modules') && !src.includes('dist') });
      const wsPath = join(dir, 'workspace.json');
      const ws = JSON.parse(readFileSync(wsPath, 'utf8')) as Record<string, unknown>;
      ws.bindingOverrides = {
        store: { driver: '@neusym/driver-store-sqlite', config: { path: join(dir, 'state.db') } },
        telemetry: { driver: '@neusym/driver-telemetry-jsonl', config: { file: join(dir, 'trace.jsonl') } },
      };
      writeFileSync(wsPath, JSON.stringify(ws));
      const turnsFile = join(dir, 'turns.json');
      writeFileSync(turnsFile, JSON.stringify([inspectTurn('c1', 'item-1'), { text: 'item-1 is healthy' }]));

      const run = await runCli(['run', dir, 'Inspect item-1', '--session', 'ses-chat-1', '--model-turns', turnsFile], repoRoot);
      assert.equal(run.exitCode, 0, run.stdout);
      assert.match(run.stdout, /^session ses-chat-1$/m);
      assert.match(run.stdout, /intake\.admit  accepted/);
      const runId = /run (run_\S+) ·/.exec(run.stdout)![1]!;

      // Later invocations: feedback lands in the rated run's session; the session reads back whole,
      // spans included (from the telemetry file, written by the earlier process).
      const rated = await runCli(['feedback', dir, runId, 'down', '--comment', 'wrong item'], repoRoot);
      assert.equal(rated.exitCode, 0, rated.stdout);
      const shown = await runCli(['session', dir, 'ses-chat-1'], repoRoot);
      assert.equal(shown.exitCode, 0, shown.stdout);
      assert.match(shown.stdout, /^session ses-chat-1 · /);
      assert.match(shown.stdout, /admissions: 1 accepted, 0 refused/);
      assert.match(shown.stdout, /tasks: 1 · runs: 1 · ended: completed×1/);
      assert.match(shown.stdout, /feedback: 0↑ 1↓/);
      assert.match(shown.stdout, /intake\.accepted\s+intake/);
      assert.match(shown.stdout, /feedback\.recorded\s+diagnostics/);
      assert.match(shown.stdout, /^task\.run task_\S+  completed/m);
      const events = JSON.parse((await runCli(['events', dir, '--session', 'ses-chat-1', '--json'], repoRoot)).stdout) as StoredEvent[];
      assert.ok(events.length > 0 && events.every((e) => e.sessionId === 'ses-chat-1'));
      const runView = JSON.parse((await runCli(['runs', dir, '--run', runId, '--json'], repoRoot)).stdout) as {
        summary: { sessionId?: string };
        spans: { name: string }[];
      };
      assert.equal(runView.summary.sessionId, 'ses-chat-1');
      assert.ok(runView.spans.some((s) => s.name === 'task.run'), 'the run\'s spans read back after its process exited');

      // --capture metadata: the run is summarized, but no content is kept (feedback text included)
      const meta = await runCli(['run', dir, 'Inspect item-1', '--capture', 'metadata', '--model-turns', turnsFile], repoRoot);
      assert.equal(meta.exitCode, 0, meta.stdout);
      assert.match(meta.stdout, /^session ses_\S+ · capture metadata$/m);
      const metaRun = /run (run_\S+) ·/.exec(meta.stdout)![1]!;
      const metaRated = await runCli(['feedback', dir, metaRun, 'down', '--comment', 'private words'], repoRoot);
      assert.match(metaRated.stdout, /not kept: comment/);
      const sessions = await runCli(['sessions', dir], repoRoot);
      assert.match(sessions.stdout, /ses-chat-1\s+1\s+1\s+completed×1/);
      assert.match(sessions.stdout, /ses_\S+\s+1\s+1\s+completed×1\s+0\s+1\s+\$0\.\d+\s+0↑ 1↓\s+metadata/);

      // --capture none: the run happens and is on the event log, but nothing observes it
      const none = await runCli(['run', dir, 'Inspect item-1', '--capture', 'none', '--model-turns', turnsFile], repoRoot);
      assert.equal(none.exitCode, 0, none.stdout);
      assert.doesNotMatch(none.stdout, /^session /m);
      assert.doesNotMatch(none.stdout, /^trace /m);
      assert.doesNotMatch(none.stdout, /^summary: /m);
      assert.match(none.stdout, /· completed/);

      // Unknown CLI flags fail loudly instead of silently returning unfiltered data
      await assert.rejects(() => runCli(['runs', dir, '--categry', 'loop'], repoRoot), /Unknown option "--categry"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates and passes connectorConfigs at plan and openWorkspace, and resolves relative runner workspaces', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-conn-'));
    try {
      cpSync(demoDir, dir, { recursive: true, filter: (src) => !src.includes('node_modules') && !src.includes('dist') });
      const wsPath = join(dir, 'workspace.json');
      const baseWs = JSON.parse(readFileSync(wsPath, 'utf8')) as Record<string, unknown>;

      // 1. Valid connectorConfigs: simulateStaleData=true flows into connector-demo so demo_inspect is quarantined
      writeFileSync(
        wsPath,
        JSON.stringify({ ...baseWs, connectorConfigs: { 'connector-demo': { simulateStaleData: true } } }, null, 2)
      );
      const planned = await planWorkspaceDir(dir, repoRoot);
      assert.equal(planned.level, 'review');

      const session = await openWorkspace(dir, { fallbackRoot: repoRoot });
      try {
        const tools = session.port<ToolsPort>(TOOLS_PORT)!;
        const res = await tools.invoke(session.newContext(), {
          toolName: 'demo_inspect',
          args: { itemId: 'item-1' },
        });
        assert.equal(res.status, 'quarantined');
        assert.equal(res.code, 'STALE_CONNECTOR_PAYLOAD');
      } finally {
        await session.close();
      }

      // 2. Unknown connector id in connectorConfigs fails both plan and boot
      writeFileSync(
        wsPath,
        JSON.stringify({ ...baseWs, connectorConfigs: { 'unknown-connector': { foo: 1 } } }, null, 2)
      );
      await assert.rejects(() => planWorkspaceDir(dir, repoRoot), /Config supplied for connector "unknown-connector"/);
      await assert.rejects(() => openWorkspace(dir, { fallbackRoot: repoRoot }), /Config supplied for connector "unknown-connector"/);

      // 3. Invalid key/type in connectorConfigs["connector-demo"] fails both plan and boot
      writeFileSync(
        wsPath,
        JSON.stringify({ ...baseWs, connectorConfigs: { 'connector-demo': { bogusFlag: true } } }, null, 2)
      );
      await assert.rejects(() => planWorkspaceDir(dir, repoRoot), /unknown config key/i);
      await assert.rejects(() => openWorkspace(dir, { fallbackRoot: repoRoot }), /unknown config key/i);

      writeFileSync(
        wsPath,
        JSON.stringify({ ...baseWs, connectorConfigs: { 'connector-demo': { simulateStaleData: 'yes' } } }, null, 2)
      );
      await assert.rejects(() => planWorkspaceDir(dir, repoRoot), /expected boolean/i);
      await assert.rejects(() => openWorkspace(dir, { fallbackRoot: repoRoot }), /expected boolean/i);

      // 4. Relative runner workspace baseDir and allowedMountRoots resolve against the workspace directory
      const repoTree = join(dir, 'repo-src');
      mkdirSync(repoTree, { recursive: true });
      writeFileSync(join(repoTree, 'marker.txt'), 'relative-ws-ok', 'utf8');
      const draftKits = [
        ...(baseWs.kits as string[]),
        '@neusym/kit-goals@0.1.0',
        '@neusym/kit-artifacts@0.1.0',
        '@neusym/kit-validators@0.1.0',
        '@neusym/kit-completion-gate@0.1.0',
        '@neusym/kit-sandbox@0.1.0',
      ];
      writeFileSync(
        wsPath,
        JSON.stringify(
          {
            ...baseWs,
            level: 'draft',
            kits: draftKits,
            bindingOverrides: {
              runner: {
                config: {
                  testOnly: true,
                  allowedMountRoots: ['.'],
                  workspaces: {
                    project: { baseDir: './repo-src' },
                  },
                },
              },
            },
          },
          null,
          2
        )
      );
      const draftSession = await openWorkspace(dir, { fallbackRoot: repoRoot });
      try {
        const tools = draftSession.port<ToolsPort>(TOOLS_PORT)!;
        const execRes = await tools.invoke(draftSession.newContext(), {
          toolName: 'sandbox.exec',
          args: {
            workspace: 'project',
            command: process.execPath,
            args: ['-e', "console.log(require('node:fs').readFileSync('marker.txt','utf8'))"],
          },
        });
        assert.equal(execRes.status, 'ok');
        assert.equal((execRes.data?.stdout as string).trim(), 'relative-ws-ok');
      } finally {
        await draftSession.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports eval capture --held-out, eval run --agent-def, and renders held-out/scorer/cost summaries', async () => {
    const session = await openWorkspace(demoDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: {
        model: {
          turns: [{ text: 'answer v1' }],
        },
      },
    });
    try {
      const run = await executeCommand(session, 'run', ['Check item']);
      assert.equal(run.exitCode, 0, run.stdout);
      const runId = /run (run_\S+) ·/.exec(run.stdout)![1]!;

      const cap = await executeCommand(
        session,
        'eval',
        ['--suite', 'held-cli', '--run', runId, '--held-out'],
        'capture'
      );
      assert.equal(cap.exitCode, 0, cap.stdout);

      const suitesOut = await executeCommand(session, 'eval', [], 'list');
      assert.match(suitesOut.stdout, /held-cli \[held-out\]/);

      // Running with --agent-def surfaces AGENT_DEF_NOT_FOUND cleanly when undefined, proving flag wiring.
      const replay = await executeCommand(session, 'eval', ['held-cli', '--agent-def', 'assistant@v99'], 'run');
      assert.equal(replay.exitCode, 1);
      assert.match(replay.stdout, /\[held-out\] · agent assistant@v99/);
    } finally {
      await session.close();
    }

    const summary: EvalSuiteSummary = { suite: 'release-gate', cases: 2, baselinePassed: 2, heldOut: true };
    assert.match(renderSuites([summary]), /release-gate \[held-out\]/);

    const report: EvalRunReport = {
      id: 'evalrun_1',
      suite: 'release-gate',
      repeats: 1,
      startedAt: '2026-11-23T00:00:00Z',
      finishedAt: '2026-11-23T00:00:01Z',
      cases: [],
      passRate: 1,
      passAllRate: 1,
      fixed: 0,
      regressed: 0,
      heldOut: true,
      agentDefId: 'assistant@v2',
      deterministicPassRate: 1,
      scoredPassRate: 0.9,
      costRegressed: true,
      costSummary: {
        baselineCostUsd: 0.001,
        candidateCostUsd: 0.005,
        costDeltaUsd: 0.004,
        costRatio: 5,
        baselineTokens: 100,
        candidateTokens: 300,
        tokenDelta: 200,
        tokenRatio: 3,
        baselineSteps: 1,
        candidateSteps: 2,
        stepDelta: 1,
        moreExpensive: true,
        reasons: ['Average cost increased 5x'],
      },
    };
    const rendered = renderEvalReport(report);
    assert.match(rendered, /\[held-out\] · agent assistant@v2.*\[COST REGRESSION\]/);
    assert.match(rendered, /det 100% · scored 90% · cost \$0\.0010 -> \$0\.0050 \(5x\)/);
  });

  it(
    'vets pack connectors under platform tenant default even with --tenant tenant-b, and supports neusym lock',
    { skip: !hasSupplyChainKit && 'EE kit-supply-chain not present in OSS checkout' },
    async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-cli-sc-lock-'));
    try {
      const connDir = join(wsDir, 'cli-conn');
      mkdirSync(connDir, { recursive: true });
      writeFileSync(
        join(connDir, 'manifest.json'),
        JSON.stringify({
          id: 'cli-conn',
          version: '1.0.0',
          requires: ['tools@1'],
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        })
      );
      const entryPath = join(connDir, 'index.mjs');
      writeFileSync(
        entryPath,
        [
          `export default {`,
          `  manifest: { id: 'cli-conn', version: '1.0.0', requires: ['tools@1'], configSchema: { type: 'object', additionalProperties: false, properties: {} } },`,
          `  create: () => [{ name: 'cli.ping', description: 'ping', effect: 'read', inputSchema: { type: 'object', properties: {} }, execute: () => ({ data: { ok: true }, untrusted: false }) }],`,
          `};`,
        ].join('\n')
      );
      writeFileSync(
        join(wsDir, 'pack.json'),
        JSON.stringify({
          id: 'cli-pack',
          version: '1.0.0',
          minLevel: 'review',
          needsPorts: ['tools@1'],
          connectors: { cli: './cli-conn/index.mjs' },
        })
      );
      const baseWs = {
        level: 'review',
        profile: 'local',
        kits: [
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-observability@0.1.0',
          '@neusym/kit-supply-chain@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      };

      // Vet the connector under platform tenant "default"
      writeFileSync(join(wsDir, 'workspace.json'), JSON.stringify(baseWs));
      const { SUPPLY_CHAIN_PORT } = await import('@neusym/contract-supply-chain');
      const { computePackageDigest } = await import('@neusym/loader');
      const bootstrap = await openWorkspace(wsDir, { fallbackRoot: repoRoot });
      try {
        const sc = bootstrap.kernel.requirePort<import('@neusym/contract-supply-chain').SupplyChainPort>(SUPPLY_CHAIN_PORT);
        await sc.registerVetting(bootstrap.newContext({ actorId: 'admin' }), {
          packageName: 'cli-conn',
          version: '1.0.0',
          digest: computePackageDigest(connDir, entryPath),
        });
      } finally {
        await bootstrap.close();
      }

      // Attach pack and generate neusym.lock.json via `neusym lock --write`
      writeFileSync(join(wsDir, 'workspace.json'), JSON.stringify({ ...baseWs, packs: ['./pack.json'] }));
      const lockRes = await runCli(['lock', wsDir, '--write'], repoRoot);
      assert.equal(lockRes.exitCode, 0);
      const lockPath = join(wsDir, 'neusym.lock.json');
      const lockJson = JSON.parse(readFileSync(lockPath, 'utf8')) as { packages: Record<string, string> };
      assert.ok(lockJson.packages['@neusym/kit-tasks@0.1.0']);
      assert.ok(lockJson.packages['@neusym/contract-tasks@0.1.0']);
      assert.ok(lockJson.packages['cli-conn@1.0.0']);

      // Boot with `--tenant tenant-b` and the digest lock: connector vetted under "default" boots cleanly
      const tenantB = await openWorkspace(wsDir, {
        fallbackRoot: repoRoot,
        tenantId: 'tenant-b',
        packageLockPath: lockPath,
      });
      try {
        assert.equal(tenantB.tenantId, 'tenant-b');
      } finally {
        await tenantB.close();
      }

      // `neusym plan` with the digest lock also passes, and fails if a contract is removed from the lock
      const planOk = await runCli(['plan', wsDir], repoRoot, { packageLockPath: lockPath });
      assert.equal(planOk.exitCode, 0);
      delete lockJson.packages['@neusym/contract-tasks@0.1.0'];
      writeFileSync(lockPath, JSON.stringify(lockJson, null, 2));
      await assert.rejects(
        runCli(['plan', wsDir], repoRoot, { packageLockPath: lockPath }),
        (err: unknown) => (err as { code?: unknown }).code === 'PACKAGE_NOT_IN_LOCK'
      );
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
