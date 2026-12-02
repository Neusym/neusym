import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as kernel from '../src/index.js';
import { currentDeliveryDepth, currentGuardPhase, runInDelivery, runInGuardPhase, type GuardPhaseFrame } from '../src/index.js';

/** Resolves on a later turn of the event loop, as a reply from a worker would. */
const laterTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('Guard phase and delivery depth: exported so a host can carry them across a hop', () => {
  it('exports the helpers from the package entry point', () => {
    for (const name of ['runInGuardPhase', 'currentGuardPhase', 'runInDelivery', 'currentDeliveryDepth']) {
      assert.equal(typeof (kernel as Record<string, unknown>)[name], 'function', `${name} is exported`);
    }
  });

  it('re-enters a guard phase captured before a hop, and the frame holds across awaits', async () => {
    const frame: GuardPhaseFrame = { point: 'thing.check', kitId: 'isolated', stage: 'verify' };
    // What a host does around a call into an isolate: remember the frame the call was made in ...
    const captured = runInGuardPhase(frame, () => currentGuardPhase());
    assert.deepEqual(captured, frame);
    // ... and a reply handled outside that chain sees no frame until the host re-enters it.
    assert.equal(currentGuardPhase(), undefined);
    const seen = await runInGuardPhase(captured!, async () => {
      await laterTurn();
      return currentGuardPhase();
    });
    assert.deepEqual(seen, frame);
    assert.equal(currentGuardPhase(), undefined, 'the frame ends with the work it was entered for');
  });

  it('re-enters a delivery depth captured before a hop', async () => {
    assert.equal(currentDeliveryDepth(), 0);
    const depth = runInDelivery(3, () => currentDeliveryDepth());
    assert.equal(depth, 3);
    const seen = await runInDelivery(depth, async () => {
      await laterTurn();
      return currentDeliveryDepth();
    });
    assert.equal(seen, 3);
    assert.equal(currentDeliveryDepth(), 0);
  });
});
