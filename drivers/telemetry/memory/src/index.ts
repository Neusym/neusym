import {
  selectSpans,
  TELEMETRY_CONTRACT,
  type SpanQuery,
  type CostRecord,
  type TelemetryDriver,
  type TelemetryEvent,
  type TelemetrySpan,
} from '@neusym/contract-telemetry';
import type { DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const MEMORY_TELEMETRY_MANIFEST: DriverManifest = driverJson as DriverManifest;

export class MemoryTelemetry implements TelemetryDriver {
  private readonly spans: TelemetrySpan[] = [];
  private readonly events: TelemetryEvent[] = [];
  private readonly costs: CostRecord[] = [];

  recordSpan(span: TelemetrySpan): void {
    this.spans.push(structuredClone(span));
  }

  recordEvent(event: TelemetryEvent): void {
    this.events.push(structuredClone(event));
  }

  recordCost(cost: CostRecord): void {
    this.costs.push(structuredClone(cost));
  }

  getSpans(): readonly TelemetrySpan[] {
    return this.spans;
  }

  readSpans(query: SpanQuery): readonly TelemetrySpan[] {
    return selectSpans(this.spans, query).map((s) => structuredClone(s));
  }

  getEvents(): readonly TelemetryEvent[] {
    return this.events;
  }

  getCosts(): readonly CostRecord[] {
    return this.costs;
  }

  totalCostUsd(tenantId?: string): number {
    return this.costs
      .filter((c) => !tenantId || c.tenantId === tenantId)
      .reduce((sum, c) => sum + c.costUsd, 0);
  }

  clear(): void {
    this.spans.length = 0;
    this.events.length = 0;
    this.costs.length = 0;
  }

  async flush(): Promise<void> {}
}

export function createMemoryTelemetry(): MemoryTelemetry {
  return new MemoryTelemetry();
}

export const memoryTelemetryDriver: DriverDefinition<MemoryTelemetry> = {
  manifest: MEMORY_TELEMETRY_MANIFEST,
  contract: TELEMETRY_CONTRACT,
  create() {
    return new MemoryTelemetry();
  },
};

export default memoryTelemetryDriver;
