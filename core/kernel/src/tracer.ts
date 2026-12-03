import {
  captureOf,
  isValidSessionId,
  type ActiveSpan,
  type Clock,
  type IdGenerator,
  type RuntimeContext,
  type SpanAttributes,
  type SpanAttributeValue,
  type SpanDetail,
  type SpanRecord,
  type SpanSink,
} from '@neusym/sdk';

function errorCodeOf(err: unknown): string {
  if (err !== null && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
    const name = (err as { name?: unknown }).name;
    if (typeof name === 'string' && name.length > 0) return name;
  }
  return 'Error';
}

/** Asynchronous span writes that may be pending at once when `maxInFlight` is not set. */
export const DEFAULT_SPAN_MAX_IN_FLIGHT = 10_000;

export interface TracerSettings {
  /** Which spans are recorded (default `stages`: all of them). */
  readonly detail?: SpanDetail;
  /** Whether span records carry the work's session id (default `true`). */
  readonly sessions?: boolean;
  /**
   * How many asynchronous span writes may be pending at once (default `DEFAULT_SPAN_MAX_IN_FLIGHT`).
   * While that many are, finished spans are dropped and counted instead of sent, so a sink slower
   * than the work it measures cannot grow memory without bound.
   */
  readonly maxInFlight?: number;
}

export interface SpanOptions {
  /**
   * A fine-grained span: one stage of an extension point, or one event delivery. Recorded only at
   * span detail `stages`; otherwise the work runs in its parent's span and opens no span of its own.
   */
  readonly stage?: boolean;
}

/**
 * Opens child spans of a context and sends each finished span to the sink. Span ids are assigned
 * even when nothing is recorded, so events committed inside a span still name the span they came
 * from. Nothing is recorded for work whose capture is `none`, or with span detail `off`. A failing
 * sink never fails the work it measures: the span is dropped and counted, as it is while
 * `maxInFlight` writes are still pending.
 */
export class Tracer {
  private dropped = 0;
  private readonly detail: SpanDetail;
  private readonly sessions: boolean;
  private readonly maxInFlight: number;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly sink: SpanSink | undefined,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    settings: TracerSettings = {}
  ) {
    this.detail = settings.detail ?? 'stages';
    this.sessions = settings.sessions !== false;
    const maxInFlight = settings.maxInFlight ?? DEFAULT_SPAN_MAX_IN_FLIGHT;
    if (!Number.isInteger(maxInFlight) || maxInFlight < 1) {
      throw new Error(`Tracer maxInFlight must be a positive integer, got ${settings.maxInFlight}.`);
    }
    this.maxInFlight = maxInFlight;
  }

  /**
   * Spans not recorded: the sink refused them (threw or rejected), they were still pending when
   * `flush` gave up, or they finished while `maxInFlight` writes were pending.
   */
  get droppedSpans(): number {
    return this.dropped;
  }

  /**
   * Waits for every asynchronous `SpanSink.recordSpan` call started so far to settle, for at most
   * `timeoutMs`: a sink that never settles (an export stuck on the network) must not keep the host
   * from stopping. Spans still in flight at the deadline are counted as dropped and abandoned.
   */
  async flush(timeoutMs = 5_000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      // Kept referenced (and cleared once the writes settle): `stop()` must actually return.
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    try {
      while (this.inFlight.size > 0) {
        const outcome = await Promise.race([Promise.all([...this.inFlight]).then(() => 'settled' as const), deadline]);
        if (outcome === 'timeout') {
          this.dropped += this.inFlight.size;
          this.inFlight.clear();
          return;
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async run<T>(
    ctx: RuntimeContext,
    name: string,
    kitId: string | undefined,
    attributes: SpanAttributes | undefined,
    fn: (span: ActiveSpan) => Promise<T>,
    options: SpanOptions = {}
  ): Promise<T> {
    if (options.stage === true && this.detail !== 'stages') {
      // No span of its own: the stage runs in its parent's span, so nothing it does points at a
      // span that was never recorded.
      return fn({ ctx, spanId: ctx.spanId ?? '', setAttributes() {}, setError() {} });
    }

    const spanId = this.ids.next('span');
    // A copy keeps the kernel binding of `ctx`, so the child context is accepted wherever `ctx` is.
    const spanCtx: RuntimeContext = { ...ctx, spanId, parentSpanId: ctx.spanId };
    if (!this.sink || this.detail === 'off' || captureOf(ctx) === 'none') {
      return fn({ ctx: spanCtx, spanId, setAttributes() {}, setError() {} });
    }

    const startMs = this.clock.nowMs();
    const startedAt = this.clock.nowIso();
    const attrs: Record<string, SpanAttributeValue> = { ...(attributes ?? {}) };
    let errorCode: string | undefined;
    const span: ActiveSpan = {
      ctx: spanCtx,
      spanId,
      setAttributes(more) {
        Object.assign(attrs, more);
      },
      setError(code) {
        errorCode = code;
      },
    };

    try {
      return await fn(span);
    } catch (err) {
      errorCode ??= errorCodeOf(err);
      throw err;
    } finally {
      if (errorCode !== undefined) attrs['error.code'] = errorCode;
      const record: SpanRecord = {
        spanId,
        ...(ctx.spanId !== undefined ? { parentSpanId: ctx.spanId } : {}),
        traceId: ctx.traceId,
        tenantId: ctx.tenantId,
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
        ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
        ...(this.sessions && isValidSessionId(ctx.sessionId) ? { sessionId: ctx.sessionId } : {}),
        ...(kitId !== undefined ? { kitId } : {}),
        name,
        startedAt,
        endedAt: this.clock.nowIso(),
        durationMs: Math.max(0, this.clock.nowMs() - startMs),
        status: errorCode === undefined ? 'ok' : 'error',
        attributes: attrs,
      };
      this.emit(record);
    }
  }

  private emit(record: SpanRecord): void {
    if (this.inFlight.size >= this.maxInFlight) {
      this.dropped++;
      return;
    }
    try {
      const pending = this.sink?.recordSpan(record);
      if (pending && typeof (pending as Promise<void>).then === 'function') {
        const tracked = (pending as Promise<void>)
          .catch(() => {
            this.dropped++;
          })
          .finally(() => {
            this.inFlight.delete(tracked);
          });
        this.inFlight.add(tracked);
      }
    } catch {
      this.dropped++;
    }
  }
}
