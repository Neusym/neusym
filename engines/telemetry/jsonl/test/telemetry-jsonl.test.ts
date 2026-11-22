import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildTelemetryContractCases } from '@nsym/contract-telemetry';
import { createJsonlTelemetry } from '../src/index.js';

describe('@nsym/engine-telemetry-jsonl (contract suite)', () => {
  const cases = buildTelemetryContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-tel-'));
    return {
      telemetry: createJsonlTelemetry({ file: join(dir, 'traces.jsonl') }),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  });

  for (const c of cases) {
    it(c.name, () => c.run());
  }

  it('writes parseable JSONL lines for spans, events, and costs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-tel-lines-'));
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
});
