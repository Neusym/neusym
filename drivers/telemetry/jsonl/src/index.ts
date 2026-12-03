import { appendFileSync, mkdirSync, promises as fsp } from 'node:fs';
import { dirname } from 'node:path';
import {
  selectSpans,
  spanMatches,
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
  /** A line longer than this many characters is skipped when reading back, unread (default 4 Mi). */
  maxLineChars?: number;
}

const DEFAULT_READ_CHUNK_BYTES = 1_048_576;
const DEFAULT_MAX_LINE_CHARS = 4 * 1_048_576;

function isMissing(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ENOENT';
}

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

  /**
   * Reads the spans this file holds (written by any process) back; a torn or foreign line is
   * skipped, and so is a line longer than `maxLineChars`. Only the spans the query matches are kept
   * while reading (with a limit, about twice that many), so memory follows the answer, not the file.
   */
  async readSpans(query: SpanQuery): Promise<readonly TelemetrySpan[]> {
    let handle: Awaited<ReturnType<typeof fsp.open>>;
    try {
      handle = await fsp.open(this.options.file, 'r');
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
    const limit = query.limit === undefined ? undefined : Math.max(0, query.limit);
    const maxLineChars = Math.max(1, this.options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS);
    let spans: TelemetrySpan[] = [];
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
      if (!spanMatches(span, query)) return;
      spans.push(span);
      // The earliest `limit` by start time: past twice that, keep those (in order, so ties still
      // fall in file order) and drop the rest.
      if (limit !== undefined && spans.length > Math.max(64, 2 * limit)) spans = selectSpans(spans, query);
    };
    // review #42: read line by line in chunks, never the whole file as one string (V8 caps a string
    // near 512 MiB, which a long-lived local log reaches). The decoder keeps a UTF-8 character split
    // across two chunks whole. A line that grows past maxLineChars without ending (a corrupt or
    // foreign file) is dropped as it is read, up to its newline, so it never fills memory either.
    try {
      const decoder = new TextDecoder('utf-8');
      const chunk = Buffer.allocUnsafe(Math.max(1, this.options.readChunkBytes ?? DEFAULT_READ_CHUNK_BYTES));
      let carry = '';
      let skipping = false;
      const feed = (text: string): void => {
        let start = 0;
        for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n', start)) {
          if (!skipping && carry.length + (nl - start) <= maxLineChars) take(carry + text.slice(start, nl));
          carry = '';
          skipping = false;
          start = nl + 1;
        }
        if (skipping) return;
        carry += text.slice(start);
        if (carry.length > maxLineChars) {
          carry = '';
          skipping = true;
        }
      };
      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        feed(decoder.decode(chunk.subarray(0, bytesRead), { stream: true }));
      }
      feed(decoder.decode());
      if (!skipping) take(carry); // a last line without its newline (feed bounded its length)
    } finally {
      await handle.close();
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
