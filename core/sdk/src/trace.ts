import type { RuntimeContext } from './context.js';

/** A span attribute: an id, code, count or flag. Never payload content (prompts, tool data, outputs). */
export type SpanAttributeValue = string | number | boolean | readonly string[];
export type SpanAttributes = Readonly<Record<string, SpanAttributeValue>>;
export type SpanStatus = 'ok' | 'error';

/** One finished span: a timed unit of work inside a trace. */
export interface SpanRecord {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly traceId: string;
  readonly tenantId: string;
  readonly runId?: string;
  readonly taskId?: string;
  /** The session the work belongs to; absent when it has none or sessions are off. */
  readonly sessionId?: string;
  /** The kit that opened the span. Absent on spans the kernel opens around extension points. */
  readonly kitId?: string;
  readonly name: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  /** `error` when the work threw or called `setError`. A guard `deny` is a decision, not an error. */
  readonly status: SpanStatus;
  readonly attributes?: SpanAttributes;
}

/** Where the kernel sends finished spans. By default the bound `telemetry@1` driver. */
export interface SpanSink {
  recordSpan(span: SpanRecord): void | Promise<void>;
}

/** A span that stays open while a kit's work runs inside it. */
export interface ActiveSpan {
  /** The context for work inside this span: same tenant, run and task, carrying this span's id. */
  readonly ctx: RuntimeContext;
  readonly spanId: string;
  setAttributes(attributes: SpanAttributes): void;
  /** Marks the span failed without throwing, for work that ends in a refusal rather than an exception. */
  setError(code: string): void;
}
