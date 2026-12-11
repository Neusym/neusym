export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export class JsonRpcRemoteError extends Error {
  readonly rpcCode: number;
  readonly rpcData?: unknown;

  constructor(err: JsonRpcErrorObject) {
    super(err.message || `JSON-RPC error ${err.code}`);
    this.name = 'JsonRpcRemoteError';
    this.rpcCode = err.code;
    this.rpcData = err.data;
  }
}

export interface JsonRpcStdioOptions {
  /**
   * Writes one line to the agent's stdin. `false` is backpressure, as from a Node stream past its
   * high-water mark: the line is still queued and delivered, so it is not a failed write.
   */
  readonly writeLine: (line: string) => boolean;
  readonly onNotification?: (method: string, params: Record<string, unknown>) => Promise<void> | void;
  readonly onRequest?: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown;
  readonly maxRawLogBytes?: number;
  /**
   * The longest line (one JSON-RPC message) taken from the agent, in UTF-8 bytes. A longer one
   * closes the client with an error, since the message it held is lost (default 8 MiB).
   */
  readonly maxLineBytes?: number;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_MAX_RAW_LOG_BYTES = 1_048_576;
const DEFAULT_MAX_LINE_BYTES = 8 * 1_048_576;

/**
 * What the raw stream log keeps of one line from the agent. A run's own protocol (responses, and
 * `session/*` messages) is kept whole; any other message the agent sends (its auth status, an
 * extension notice) keeps only its method: such messages can carry the operator's account details,
 * and the log is saved with the run.
 */
export function rawLogLine(line: string): string {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return line;
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return line;
  const method = (msg as { method?: unknown }).method;
  if (typeof method !== 'string' || method.startsWith('session/')) return line;
  const id = (msg as { id?: unknown }).id;
  return JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, params: '[omitted]' });
}

export class JsonRpcStdioClient {
  private readonly writeLine: (line: string) => boolean;
  private readonly onNotification?: (method: string, params: Record<string, unknown>) => Promise<void> | void;
  private readonly onRequest?: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown;
  private readonly maxRawLogBytes: number;
  private readonly maxLineBytes: number;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private lineBuffer = '';
  /** UTF-8 bytes in `lineBuffer`, which never holds a newline between calls to feedStdout. */
  private lineBufferBytes = 0;
  private closed = false;
  private rawLogChunks: string[] = [];
  private rawLogBytes = 0;
  private rawLogTruncated = false;
  private dispatchChain: Promise<void> = Promise.resolve();

  constructor(options: JsonRpcStdioOptions) {
    this.writeLine = options.writeLine;
    this.onNotification = options.onNotification;
    this.onRequest = options.onRequest;
    this.maxRawLogBytes = Math.max(0, options.maxRawLogBytes ?? DEFAULT_MAX_RAW_LOG_BYTES);
    this.maxLineBytes = Math.max(1, options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES);
  }

  getRawStreamLog(): { readonly text: string; readonly truncated: boolean } {
    return { text: this.rawLogChunks.join(''), truncated: this.rawLogTruncated };
  }

  private recordRawLine(line: string): void {
    if (this.maxRawLogBytes === 0) return;
    const withNl = `${line}\n`;
    const byteLen = Buffer.byteLength(withNl, 'utf8');
    if (this.rawLogBytes + byteLen > this.maxRawLogBytes) {
      this.rawLogTruncated = true;
      return;
    }
    this.rawLogChunks.push(withNl);
    this.rawLogBytes += byteLen;
  }

  feedStdout(chunk: string): void {
    if (this.closed || chunk.length === 0) return;
    this.lineBuffer += chunk;
    let nlIdx = this.lineBuffer.indexOf('\n');
    const hadLine = nlIdx >= 0;
    while (nlIdx >= 0) {
      const rawLine = this.lineBuffer.slice(0, nlIdx).replace(/\r$/, '');
      this.lineBuffer = this.lineBuffer.slice(nlIdx + 1);
      if (rawLine.trim().length > 0) {
        this.recordRawLine(rawLogLine(rawLine));
        this.handleLine(rawLine);
      }
      nlIdx = this.lineBuffer.indexOf('\n');
    }
    // What is left is a line still being written. After a newline it is the tail of this chunk,
    // so it is counted afresh; otherwise this chunk only adds to it. Counting stays linear.
    this.lineBufferBytes = hadLine
      ? Buffer.byteLength(this.lineBuffer, 'utf8')
      : this.lineBufferBytes + Buffer.byteLength(chunk, 'utf8');
    if (this.lineBufferBytes > this.maxLineBytes) {
      this.lineBuffer = '';
      this.lineBufferBytes = 0;
      this.rawLogTruncated = true;
      this.close(`ACP agent sent a line over ${this.maxLineBytes} bytes without a newline.`);
    }
  }

  flushBuffer(): void {
    const rest = this.lineBuffer.trim();
    this.lineBuffer = '';
    this.lineBufferBytes = 0;
    if (rest.length > 0) {
      this.recordRawLine(rest);
      this.handleLine(rest);
    }
  }

  async drainNotifications(): Promise<void> {
    await this.dispatchChain;
  }

  sendNotification(method: string, params?: Record<string, unknown>): boolean {
    if (this.closed) return false;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
    return this.writeLine(`${payload}\n`);
  }

  sendRequest(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error(`JSON-RPC transport closed before sending "${method}".`));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`JSON-RPC request "${method}" timed out after ${timeoutMs}ms.`), { code: 'RPC_TIMEOUT' }));
      }, Math.max(1, timeoutMs));
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      // `false` only says the pipe is past its high-water mark (any line over ~16 KB, such as a
      // long prompt, does that); the line is queued and still reaches the agent. A pipe that is
      // really gone ends the process, and close() then rejects this call; a line that never
      // arrives runs into the timeout.
      try {
        this.writeLine(`${payload}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`Failed to write JSON-RPC request "${method}" to stdin: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  }

  close(reason = 'JSON-RPC transport closed'): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private handleLine(rawLine: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawLine);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === 'string' ? msg.method : undefined;

    // Response to our outgoing request
    if (hasId && method === undefined) {
      const numericId = typeof msg.id === 'number' ? msg.id : Number(msg.id);
      const pending = this.pending.get(numericId);
      if (!pending) return;
      this.pending.delete(numericId);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: unknown; message?: unknown; data?: unknown };
        pending.reject(
          new JsonRpcRemoteError({
            code: typeof errObj.code === 'number' ? errObj.code : -32000,
            message: typeof errObj.message === 'string' ? errObj.message : 'Unknown JSON-RPC error',
            ...(errObj.data !== undefined ? { data: errObj.data } : {}),
          })
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming request from agent (e.g. session/request_permission)
    if (hasId && method !== undefined) {
      const reqId = msg.id;
      const params =
        msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
      this.dispatchChain = this.dispatchChain.then(async () => {
        if (this.closed) return;
        try {
          if (!this.onRequest) {
            this.writeLine(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: reqId,
                error: { code: -32601, message: `Method not found: ${method}` },
              })}\n`
            );
            return;
          }
          const result = await this.onRequest(method, params);
          this.writeLine(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, result })}\n`);
        } catch (err) {
          this.writeLine(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: reqId,
              error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
            })}\n`
          );
        }
      });
      return;
    }

    // Incoming notification (e.g. session/update)
    if (!hasId && method !== undefined && this.onNotification) {
      const params =
        msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
      this.dispatchChain = this.dispatchChain.then(async () => {
        try {
          await this.onNotification?.(method, params);
        } catch {
          // isolate notification consumer errors
        }
      });
    }
  }
}
