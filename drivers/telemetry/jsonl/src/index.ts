import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  selectSpans,
  TELEMETRY_CONTRACT,
  type CostRecord,
  type SpanQuery,
  type TelemetryDriver,
  type TelemetryEvent,
  type TelemetrySpan,
} from '@neusym/contract-telemetry';
import type { DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const JSONL_TELEMETRY_MANIFEST: DriverManifest = driverJson as DriverManifest;

export interface JsonlTelemetryOptions {
  file: string;
  /** Bytes read at a time when reading spans back (default 1 MiB). */
  readChunkBytes?: number;
}

const DEFAULT_READ_CHUNK_BYTES = 1_048_576;

export class JsonlTelemetry implements TelemetryDriver {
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
    const take = (line: string): void => {
      if (line.trim() === '') return;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        return;
      }
      if (record === null || typeof record !== 'object' || (record as { kind?: unknown }).kind !== 'span') return;
      const { kind: _kind, ...span } = record as { kind: string } & TelemetrySpan;
      if (typeof span.spanId !== 'string' || typeof span.tenantId !== 'string') return;
      spans.push(span);
    };
    // review #42: read line by line in chunks, never the whole file as one string (V8 caps a string
    // near 512 MiB, which a long-lived local log reaches). The decoder keeps a UTF-8 character split
    // across two chunks whole.
    const fd = openSync(this.options.file, 'r');
    try {
      const decoder = new TextDecoder('utf-8');
      const chunk = Buffer.allocUnsafe(Math.max(1, this.options.readChunkBytes ?? DEFAULT_READ_CHUNK_BYTES));
      let carry = '';
      for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) {
        const lines = (carry + decoder.decode(chunk.subarray(0, n), { stream: true })).split('\n');
        carry = lines.pop() ?? '';
        for (const line of lines) take(line);
      }
      take(carry + decoder.decode());
    } finally {
      closeSync(fd);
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

export const jsonlTelemetryDriver: DriverDefinition<JsonlTelemetry> = {
  manifest: JSONL_TELEMETRY_MANIFEST,
  contract: TELEMETRY_CONTRACT,
  create(_env, config) {
    return new JsonlTelemetry({ file: config.file as string });
  },
};

export default jsonlTelemetryDriver;
