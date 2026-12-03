import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Kernel } from '@neusym/kernel';
import { KernelSupervisor, type SupervisedWorkspaceHandle } from '../src/index.js';

interface FakeHandle extends SupervisedWorkspaceHandle {
  readonly n: number;
  closed: boolean;
}

/** Generations whose kernels have no ports; each records whether it was closed. */
function fakeWorkspaces(): { readonly opened: FakeHandle[]; open(): Promise<FakeHandle> } {
  const opened: FakeHandle[] = [];
  return {
    opened,
    async open() {
      const kernel = {
        level: 'commit',
        plan: { kits: [] },
        getPort: () => undefined,
        settleEvents: async () => undefined,
      } as unknown as Kernel;
      const handle: FakeHandle = {
        n: opened.length + 1,
        kernel,
        closed: false,
        async close() {
          handle.closed = true;
        },
      };
      opened.push(handle);
      return handle;
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe('KernelSupervisor leases', () => {
  it('closes a retired generation only once the work that leased it has ended', async () => {
    const ws = fakeWorkspaces();
    const supervisor = new KernelSupervisor({ openWorkspace: ws.open });
    await supervisor.start();
    const first = supervisor.acquire();
    const second = supervisor.acquire();
    assert.equal(first.handle.n, 1);

    const outcome = await supervisor.reload();
    assert.equal(outcome.generation, 2);
    assert.equal(supervisor.acquire().handle.n, 2, 'new work leases the new generation');
    let retired = false;
    void outcome.retired.then(() => (retired = true));

    await tick();
    assert.equal(ws.opened[0]!.closed, false, 'generation 1 still has leases');
    first.release();
    first.release(); // a second release counts once
    await tick();
    assert.equal(ws.opened[0]!.closed, false, 'one lease is still held');
    assert.equal(retired, false);

    second.release();
    await outcome.retired;
    assert.equal(ws.opened[0]!.closed, true);
    assert.equal(ws.opened[1]!.closed, false);
  });

  it('closes a retired generation anyway once retireTimeoutMs has passed', async () => {
    const ws = fakeWorkspaces();
    const supervisor = new KernelSupervisor({ openWorkspace: ws.open, retireTimeoutMs: 30 });
    await supervisor.start();
    const stuck = supervisor.acquire();
    const outcome = await supervisor.reload();
    await outcome.retired;
    assert.equal(ws.opened[0]!.closed, true);
    stuck.release(); // after the generation was closed: harmless
    await supervisor.close();
  });

  it('tells swap listeners before the previous generation closes', async () => {
    const ws = fakeWorkspaces();
    const supervisor = new KernelSupervisor({ openWorkspace: ws.open });
    await supervisor.start();
    const seen: string[] = [];
    const off = supervisor.onSwap((next, previous) => {
      seen.push(`${previous.kernel === ws.opened[0]!.kernel ? 1 : '?'}->${next.n} closed=${String((previous as FakeHandle).closed)}`);
    });
    supervisor.onSwap(() => {
      throw new Error('a failing listener does not undo the swap');
    });
    await (await supervisor.reload()).retired;
    off();
    await (await supervisor.reload()).retired;
    assert.deepEqual(seen, ['1->2 closed=false']);
    assert.equal(supervisor.generation, 3);
    await supervisor.close();
  });

  it('close() waits for retiring generations and for the current one, then refuses leases', async () => {
    const ws = fakeWorkspaces();
    const supervisor = new KernelSupervisor({ openWorkspace: ws.open });
    await supervisor.start();
    const onFirst = supervisor.acquire();
    await supervisor.reload();
    const onSecond = supervisor.acquire();

    let closed = false;
    const closing = supervisor.close().then(() => (closed = true));
    await tick();
    assert.equal(closed, false);
    assert.throws(() => supervisor.acquire(), { code: 'SUPERVISOR_CLOSED' });
    onFirst.release();
    await tick();
    assert.equal(ws.opened[0]!.closed, true);
    assert.equal(closed, false, 'generation 2 is still leased');
    onSecond.release();
    await closing;
    assert.equal(ws.opened[1]!.closed, true);
  });
});
