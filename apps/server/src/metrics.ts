/**
 * The operator server's own metrics in the Prometheus text format (0.0.4): requests by route and
 * status, open event streams, worker tick durations and failures, `UNKNOWN` operations, and the
 * process's memory and CPU. Process-wide counts only: no tenant id ever becomes a label.
 */

/** Worker tick duration buckets (seconds): a quiet tick takes milliseconds, a busy one runs tasks. */
const TICK_BOUNDS_S = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const KNOWN_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export interface ServerMetricsGauges {
  readonly sseActiveStreams: number;
  /** `UNKNOWN` operations across the tenants the server knows; absent without `operations@1`. */
  readonly operationsUnknown?: number;
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return '+Inf';
  if (value === Number.NEGATIVE_INFINITY) return '-Inf';
  return String(value);
}

export class ServerMetrics {
  /** `method \0 route \0 status` -> count. Bounded: methods are a closed set, routes the route table. */
  private readonly requests = new Map<string, number>();
  private readonly tickBuckets: number[] = new Array<number>(TICK_BOUNDS_S.length + 1).fill(0);
  private tickCount = 0;
  private tickSumS = 0;
  private tickFailures = 0;
  private readonly startTimeS = Math.floor(Date.now() / 1000 - process.uptime());

  countRequest(method: string, route: string, status: number): void {
    const m = KNOWN_METHODS.has(method) ? method : 'other';
    const key = `${m}\u0000${route}\u0000${status}`;
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
  }

  observeWorkerTick(seconds: number, failed: boolean): void {
    const s = Math.max(0, seconds);
    this.tickCount++;
    this.tickSumS += s;
    let bucket = TICK_BOUNDS_S.findIndex((bound) => s <= bound);
    if (bucket === -1) bucket = TICK_BOUNDS_S.length;
    this.tickBuckets[bucket]!++;
    if (failed) this.tickFailures++;
  }

  render(gauges: ServerMetricsGauges): string {
    const out: string[] = [];
    const family = (name: string, type: string, help: string): void => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    };

    family('neusym_http_requests_total', 'counter', 'HTTP requests answered, by method, route id and status.');
    for (const [key, count] of [...this.requests].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const [method, route, status] = key.split('\u0000') as [string, string, string];
      out.push(`neusym_http_requests_total{method="${escapeLabel(method)}",route="${escapeLabel(route)}",status="${status}"} ${count}`);
    }

    family('neusym_sse_active_streams', 'gauge', 'Open GET /events/stream connections.');
    out.push(`neusym_sse_active_streams ${gauges.sseActiveStreams}`);

    family('neusym_worker_tick_duration_seconds', 'histogram', 'Duration of the background worker loop ticks.');
    let cumulative = 0;
    TICK_BOUNDS_S.forEach((bound, i) => {
      cumulative += this.tickBuckets[i]!;
      out.push(`neusym_worker_tick_duration_seconds_bucket{le="${bound}"} ${cumulative}`);
    });
    out.push(`neusym_worker_tick_duration_seconds_bucket{le="+Inf"} ${this.tickCount}`);
    out.push(`neusym_worker_tick_duration_seconds_sum ${formatNumber(this.tickSumS)}`);
    out.push(`neusym_worker_tick_duration_seconds_count ${this.tickCount}`);

    family('neusym_worker_tick_failures_total', 'counter', 'Worker loop ticks that failed.');
    out.push(`neusym_worker_tick_failures_total ${this.tickFailures}`);

    if (gauges.operationsUnknown !== undefined) {
      family('neusym_operations_unknown', 'gauge', 'Operations whose outcome is UNKNOWN, across the tenants this server knows.');
      out.push(`neusym_operations_unknown ${gauges.operationsUnknown}`);
    }

    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    family('process_resident_memory_bytes', 'gauge', 'Resident memory size in bytes.');
    out.push(`process_resident_memory_bytes ${memory.rss}`);
    family('process_heap_bytes', 'gauge', 'V8 heap in use, in bytes.');
    out.push(`process_heap_bytes ${memory.heapUsed}`);
    family('process_cpu_seconds_total', 'counter', 'User and system CPU time spent, in seconds.');
    out.push(`process_cpu_seconds_total ${formatNumber((cpu.user + cpu.system) / 1e6)}`);
    family('process_start_time_seconds', 'gauge', 'Start time of the process since the Unix epoch, in seconds.');
    out.push(`process_start_time_seconds ${this.startTimeS}`);

    return `${out.join('\n')}\n`;
  }
}
