import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildTelemetryContractCases } from '@neusym/contract-telemetry';
import { createJsonlTelemetry } from '../src/index.js';

describe('@neusym/driver-telemetry-jsonl (contract suite)', () => {
  const cases = buildTelemetryContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-tel-'));
    return {
      telemetry: createJsonlTelemetry({ file: join(dir, 'traces.jsonl') }),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  });

  for (const c of cases) {
    it(c.name, () => c.run());
  }

  it('writes parseable JSONL lines for spans, events, and costs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-tel-lines-'));
    const file = join(dir, 'traces.jsonl');
    try {
      const tel = createJsonlTelemetry({ file });
      tel.recordEvent({
        traceId: 'tr-1',
        tenantId: 't1',
        name: 'intake.accepted',
        timestamp: '2026-01-01T00:00:00.000Z',
      });
      tel.recordCost({
        traceId: 'tr-1',
        tenantId: 't1',
        modelId: 'm1',
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0.001,
        timestamp: '2026-01-01T00:00:01.000Z',
      });
      const lines = readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { kind: string });
      assert.deepEqual(
        lines.map((l) => l.kind),
        ['event', 'cost']
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('review #42: reads spans back in chunks, keeping lines and multi-byte characters across chunk edges', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-tel-chunks-'));
    const file = join(dir, 'traces.jsonl');
    try {
      const writer = createJsonlTelemetry({ file });
      const names = ['adım ğüşçö', 'шаг 🚀', 'plain step', '步骤 ✓'];
      names.forEach((name, i) =>
        writer.recordSpan({
          spanId: `sp-${i}`,
          traceId: 'tr-1',
          tenantId: 't1',
          kitId: 'harness',
          name,
          startedAt: '2026-01-01T00:00:00.000Z',
          endedAt: '2026-01-01T00:00:00.100Z',
          durationMs: 100,
          status: 'ok',
          attributes: {},
        })
      );
      // A torn last line (a writer crashed mid-append) is skipped.
      appendFileSync(file, '{"kind":"span","spanId":"torn"', 'utf8');
      // 7-byte chunks split nearly every line and multi-byte character.
      const reader = createJsonlTelemetry({ file, readChunkBytes: 7 });
      const spans = await reader.readSpans({ tenantId: 't1' });
      assert.deepEqual(
        spans.map((sp) => sp.name),
        names
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const span = (i: number, over: Record<string, unknown> = {}) => ({
    spanId: `sp-${i}`,
    traceId: 'tr-1',
    tenantId: 't1',
    kitId: 'harness',
    name: `step ${i}`,
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:00.100Z',
    durationMs: 100,
    status: 'ok' as const,
    attributes: {},
    ...over,
  });

  it('skips a line longer than maxLineChars, whole in one chunk or across many, and reads the lines around it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-tel-long-'));
    const file = join(dir, 'traces.jsonl');
    try {
      const writer = createJsonlTelemetry({ file });
      writer.recordSpan(span(1));
      writer.recordSpan(span(2, { attributes: { blob: 'x'.repeat(5_000) } }));
      appendFileSync(file, `${'y'.repeat(50_000)}\n`, 'utf8');
      writer.recordSpan(span(3));
      appendFileSync(file, `{"kind":"span","spanId":"tail","pad":"${'z'.repeat(50_000)}`, 'utf8');
      for (const readChunkBytes of [64, 1_048_576]) {
        const reader = createJsonlTelemetry({ file, readChunkBytes, maxLineChars: 1_000 });
        assert.deepEqual(
          (await reader.readSpans({ tenantId: 't1' })).map((sp) => sp.spanId),
          ['sp-1', 'sp-3'],
          `with ${readChunkBytes}-byte chunks`
        );
      }
      assert.deepEqual(
        (await createJsonlTelemetry({ file }).readSpans({ tenantId: 't1' })).map((sp) => sp.spanId),
        ['sp-1', 'sp-2', 'sp-3'],
        'the default bound is far above a real span'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps only matching spans while reading, and still answers a limit with the earliest by start time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-tel-limit-'));
    const file = join(dir, 'traces.jsonl');
    try {
      const writer = createJsonlTelemetry({ file });
      // Start times out of file order, with ties, across two tenants.
      for (let i = 0; i < 600; i++) {
        const second = String((i * 37) % 50).padStart(2, '0');
        writer.recordSpan(span(i, { tenantId: i % 3 === 0 ? 't2' : 't1', startedAt: `2026-01-01T00:00:${second}.000Z` }));
      }
      const all = await writer.readSpans({ tenantId: 't1' });
      assert.equal(all.length, 400);
      assert.ok(all.every((sp, i) => i === 0 || all[i - 1]!.startedAt <= sp.startedAt));
      const limited = await writer.readSpans({ tenantId: 't1', limit: 10 });
      assert.deepEqual(
        limited.map((sp) => sp.spanId),
        all.slice(0, 10).map((sp) => sp.spanId)
      );
      assert.deepEqual(await writer.readSpans({ tenantId: 't1', limit: 0 }), []);
      assert.deepEqual(await createJsonlTelemetry({ file: join(dir, 'none.jsonl') }).readSpans({ tenantId: 't1' }), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
