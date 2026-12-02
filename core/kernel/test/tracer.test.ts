import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RuntimeContext, SpanRecord, SpanSink } from '@neusym/sdk';
import { DEFAULT_SPAN_MAX_IN_FLIGHT, Tracer } from '../src/tracer.js';

const clock = { nowMs: () => 1_000, nowIso: () => '2026-01-01T00:00:01.000Z' };
let seq = 0;
const ids = { next: (prefix = 'id') => `${prefix}_${++seq}` };
const ctx = { tenantId: 't1', traceId: 'tr-1', mode: 'live', level: 'review' } as unknown as RuntimeContext;

/** A sink whose writes stay pending until the test settles them. */
function pendingSink() {
  const recorded: SpanRecord[] = [];
  const settle: (() => void)[] = [];
  const sink: SpanSink = {
    recordSpan(span) {
      recorded.push(span);
      return new Promise<void>((resolve) => settle.push(resolve));
    },
  };
  return { sink, recorded, settleAll: () => settle.splice(0).forEach((resolve) => resolve()) };
}

const span = (tracer: Tracer, name: string) => tracer.run(ctx, name, 'k', undefined, async () => name);

describe('Tracer: span writes still pending are bounded', () => {
  it('drops and counts spans while too many writes are pending, and records again once they settle', async () => {
    const { sink, recorded, settleAll } = pendingSink();
    const tracer = new Tracer(sink, clock, ids, { maxInFlight: 2 });
    for (const name of ['a', 'b', 'c', 'd']) assert.equal(await span(tracer, name), name, 'the work is never affected');
    assert.deepEqual(recorded.map((r) => r.name), ['a', 'b']);
    assert.equal(tracer.droppedSpans, 2);

    settleAll();
    await tracer.flush(1_000);
    await span(tracer, 'e');
    assert.deepEqual(recorded.map((r) => r.name), ['a', 'b', 'e']);
    assert.equal(tracer.droppedSpans, 2);
    settleAll();
    await tracer.flush(1_000);
  });

  it('defaults to a bound, and refuses one that is not a positive integer', () => {
    assert.ok(Number.isInteger(DEFAULT_SPAN_MAX_IN_FLIGHT) && DEFAULT_SPAN_MAX_IN_FLIGHT > 0);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => new Tracer(undefined, clock, ids, { maxInFlight: bad }), /maxInFlight/);
    }
  });
});
