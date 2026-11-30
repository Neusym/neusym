import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildTelemetryContractCases } from '@neusym/contract-telemetry';
import { createJsonlTelemetry } from '../src/index.js';

describe('@neusym/engine-telemetry-jsonl (contract suite)', () => {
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

  it('review #42: reads spans back in chunks, keeping lines and multi-byte characters across chunk edges', () => {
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
      const spans = reader.readSpans({ tenantId: 't1' });
      assert.deepEqual(
        spans.map((sp) => sp.name),
        names
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
