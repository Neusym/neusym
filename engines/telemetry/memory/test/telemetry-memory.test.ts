import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildTelemetryContractCases } from '@neusym/contract-telemetry';
import { createMemoryTelemetry } from '../src/index.js';

describe('@neusym/engine-telemetry-memory (contract suite)', () => {
  const cases = buildTelemetryContractCases(() => ({
    telemetry: createMemoryTelemetry(),
  }));

  for (const c of cases) {
    it(c.name, () => c.run());
  }

  it('aggregates per-tenant costs and stores cloned snapshots', () => {
    const t = createMemoryTelemetry();
    t.recordCost({
      traceId: 'tr-1',
      tenantId: 'a',
      modelId: 'm1',
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.25,
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    t.recordCost({
      traceId: 'tr-2',
      tenantId: 'b',
      modelId: 'm1',
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.75,
      timestamp: '2026-01-01T00:00:01.000Z',
    });
    assert.equal(t.totalCostUsd('a'), 0.25);
    assert.equal(t.totalCostUsd(), 1.0);
  });
});
