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

describe('KernelSupervisor start, close and retirement', () => {
  /** Workspaces whose opening waits until the test lets it finish. */
  function gatedWorkspaces() {
    const ws = fakeWorkspaces();
    const gates: Array<() => void> = [];
    return {
      opened: ws.opened,
      gates,
      async open() {
        await new Promise<void>((resolve) => gates.push(resolve));
        return ws.open();
      },
    };
  }

  it('concurrent start() calls share one boot', async () => {
    const ws = gatedWorkspaces();
    const supervisor = new KernelSupervisor({ openWorkspace: ws.open });
    const first = supervisor.start();
    const second = supervisor.start();
    await tick();
    assert.equal(ws.gates.length, 1, 'one workspace is opening');
    ws.gates[0]!();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a, b);
    assert.equal(ws.opened.length, 1);
    assert.equal(await supervisor.start(), a);
    await supervisor.close();
  });

  it('a supervisor closed while start() opens its workspace closes that workspace and refuses', async () => {
    const ws = gatedWorkspaces();
    const supervisor = new KernelSupervisor({ openWorkspace: ws.open });
    const starting = supervisor.start();
    await tick();
    let closed = false;
    const closing = supervisor.close().then(() => (closed = true));
    await tick();
    assert.equal(closed, false, 'close() waits for the boot in progress');
    ws.gates[0]!();
    await assert.rejects(starting, { code: 'SUPERVISOR_CLOSED' });
    await closing;
    assert.equal(ws.opened[0]!.closed, true, 'the workspace opened for nothing is closed');
    assert.throws(() => supervisor.current, /closed/);
  });

  it('a supervisor closed while a reload opens its workspace does not swap it in', async () => {
    let gated = false;
    const ws = gatedWorkspaces();
    const plain = fakeWorkspaces();
    const supervisor = new KernelSupervisor({
      openWorkspace: () => (gated ? ws.open() : plain.open()),
    });
    await supervisor.start();
    const swaps: number[] = [];
    supervisor.onSwap((next) => void swaps.push((next as FakeHandle).n));
    gated = true;
    const reloading = supervisor.reload();
    await tick();
    const closing = supervisor.close();
    ws.gates[0]!();
    await assert.rejects(reloading, { code: 'SUPERVISOR_CLOSED' });
    await closing;
    assert.deepEqual(swaps, [], 'no swap after close()');
    assert.equal(ws.opened[0]!.closed, true, 'the new generation is closed');
    assert.equal(plain.opened[0]!.closed, true, 'the serving generation is retired by close()');
  });

  it("reports a retired generation's close error to onRetireError, and the reload still succeeds", async () => {
    const ws = fakeWorkspaces();
    const reported: Array<{ message: string; generation: number }> = [];
    const supervisor = new KernelSupervisor({
      openWorkspace: async () => {
        const handle = await ws.open();
        if (handle.n === 1) {
          handle.close = async () => {
            throw new Error('flush failed');
          };
        }
        return handle;
      },
      onRetireError: (err, generation) => void reported.push({ message: (err as Error).message, generation }),
    });
    await supervisor.start();
    const outcome = await supervisor.reload();
    await outcome.retired;
    assert.deepEqual(reported, [{ message: 'flush failed', generation: 1 }]);
    assert.equal(outcome.generation, 2);
    await supervisor.close();
  });
});
