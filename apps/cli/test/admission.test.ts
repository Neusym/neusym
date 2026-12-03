import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { executeCommand, openWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

describe('@neusym/cli run (admission through intake)', () => {
  it('admits a prompt as the cli producer, and reports a refusal with the code intake gave', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-admission-'));
    const kits = ['intake', 'tasks', 'harness', 'tool-gateway', 'secrets', 'budget', 'tenancy', 'injection-guard'].map(
      (id) => `@neusym/kit-${id}@0.1.0`
    );
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits,
        grants: { systemStore: ['tenancy'] },
        kitConfigs: { tasks: { allowedCreateRoles: ['coder'] } },
      })
    );
    const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, runtimeOverrides: { model: { turns: [{ text: 'done' }] } } });
    try {
      const ran = await executeCommand(session, 'run', ['say', 'done', '--json']);
      assert.equal(ran.exitCode, 0, ran.stdout);
      const { task } = JSON.parse(ran.stdout) as { task: { id: string; status: string } };
      assert.equal(task.status, 'completed');
      // Intake stamped the task as the cli producer's.
      const admitted = await session.kernel.readEvents(session.tenantId, { taskId: task.id, types: ['task.changed'] });
      assert.ok(admitted.length > 0);
      assert.ok(admitted.every((e) => e.actorId === 'cli'));

      // A role the tasks kit may not create: intake refuses with tasks@1's own code.
      await assert.rejects(
        executeCommand(session, 'run', ['publish', 'it', '--role', 'publisher']),
        (err: unknown) => {
          assert.equal(
            (err as Error).message,
            'Intake did not admit the prompt (WORKER_ROLE_NOT_CREATABLE): This workspace is not allowed to create tasks for workerRole "publisher".'
          );
          assert.equal((err as { code?: unknown }).code, 'WORKER_ROLE_NOT_CREATABLE');
          return true;
        }
      );
      const tasks = session.port<TasksPort>(TASKS_PORT)!;
      assert.equal((await tasks.listTasks!(session.newContext(), {})).length, 1, 'the refused prompt created no task');
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
