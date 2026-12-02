import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Clock } from '@neusym/sdk';
import { KitResilienceController } from '../src/index.js';

function manualClock(): Clock & { advance(ms: number): void } {
  let now = 1_000_000;
  return {
    nowMs: () => now,
    nowIso: () => `t+${now}`,
    advance(ms: number) {
      now += ms;
    },
  };
}

function breaker() {
  const clock = manualClock();
  const controller = new KitResilienceController(clock, {
    kitBudgets: { flaky: { circuitFailureThreshold: 2, circuitResetMs: 100 } },
  });
  // Two failures open the circuit; the reset period makes it half open.
  controller.recordFailure('flaky');
  controller.recordFailure('flaky');
  return { clock, controller };
}

describe('KitResilienceController: a half-open circuit lets one trial call through at a time', () => {
  it('lets one trial through and short-circuits the rest until it succeeds', () => {
    const { clock, controller } = breaker();
    assert.equal(controller.canExecuteBypassable('flaky'), false, 'open');
    clock.advance(100);
    assert.equal(controller.snapshot('flaky').state, 'half_open');
    assert.equal(controller.canExecuteBypassable('flaky'), true, 'the trial call');
    assert.equal(controller.canExecuteBypassable('flaky'), false, 'a second caller waits for the trial');
    assert.equal(controller.canExecuteBypassable('flaky'), false);
    controller.recordSuccess('flaky');
    assert.equal(controller.snapshot('flaky').state, 'closed');
    assert.equal(controller.canExecuteBypassable('flaky'), true);
    assert.equal(controller.canExecuteBypassable('flaky'), true, 'a closed circuit lets every call through');
  });

  it('opens again when the trial fails, and lets the next trial through after the next reset', () => {
    const { clock, controller } = breaker();
    clock.advance(100);
    assert.equal(controller.canExecuteBypassable('flaky'), true);
    assert.equal(controller.recordFailure('flaky'), true, 'the failed trial opens the circuit again');
    assert.equal(controller.canExecuteBypassable('flaky'), false);
    clock.advance(100);
    assert.equal(controller.canExecuteBypassable('flaky'), true);
    assert.equal(controller.canExecuteBypassable('flaky'), false);
  });

  it('lets another trial through when one never reports back within a reset period', () => {
    const { clock, controller } = breaker();
    clock.advance(100);
    assert.equal(controller.canExecuteBypassable('flaky'), true);
    clock.advance(99);
    assert.equal(controller.canExecuteBypassable('flaky'), false);
    clock.advance(1);
    assert.equal(controller.canExecuteBypassable('flaky'), true, 'the lost trial no longer holds the circuit');
    assert.equal(controller.canExecuteBypassable('flaky'), false);
  });

  it('leaves a kit without a breaker alone', () => {
    const { controller } = breaker();
    for (let i = 0; i < 5; i++) controller.recordFailure('steady');
    assert.equal(controller.canExecuteBypassable('steady'), true);
    assert.equal(controller.canExecuteBypassable('steady'), true);
  });
});
