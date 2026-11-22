import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  selectSpans,
  TELEMETRY_CONTRACT,
  type CostRecord,
  type SpanQuery,
  type TelemetryEngine,
  type TelemetryEvent,
  type TelemetrySpan,
} from '@nsym/contract-telemetry';
import type { EngineDefinition, EngineManifest } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const JSONL_TELEMETRY_MANIFEST: EngineManifest = engineJson as EngineManifest;

export interface JsonlTelemetryOptions {
  file: string;
}

export class JsonlTelemetry implements TelemetryEngine {
  constructor(private readonly options: JsonlTelemetryOptions) {
    mkdirSync(dirname(options.file), { recursive: true });
  }

  recordSpan(span: TelemetrySpan): void {
    this.append({ kind: 'span', ...span });
  }

  recordEvent(event: TelemetryEvent): void {
    this.append({ kind: 'event', ...event });
  }

  recordCost(cost: CostRecord): void {
    this.append({ kind: 'cost', ...cost });
  }

  /** Reads the spans this file holds (written by any process) back; a torn or foreign line is skipped. */
  readSpans(query: SpanQuery): readonly TelemetrySpan[] {
    if (!existsSync(this.options.file)) return [];
    const spans: TelemetrySpan[] = [];
    for (const line of readFileSync(this.options.file, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record === null || typeof record !== 'object' || (record as { kind?: unknown }).kind !== 'span') continue;
      const { kind: _kind, ...span } = record as { kind: string } & TelemetrySpan;
      if (typeof span.spanId !== 'string' || typeof span.tenantId !== 'string') continue;
      spans.push(span);
    }
    return selectSpans(spans, query);
  }

  async flush(): Promise<void> {}

  private append(record: Record<string, unknown>): void {
    appendFileSync(this.options.file, `${JSON.stringify(record)}\n`, 'utf8');
  }
}

export function createJsonlTelemetry(options: JsonlTelemetryOptions): JsonlTelemetry {
  return new JsonlTelemetry(options);
}

export const jsonlTelemetryEngine: EngineDefinition<JsonlTelemetry> = {
  manifest: JSONL_TELEMETRY_MANIFEST,
  contract: TELEMETRY_CONTRACT,
  create(_env, config) {
    return new JsonlTelemetry({ file: config.file as string });
  },
};

export default jsonlTelemetryEngine;
