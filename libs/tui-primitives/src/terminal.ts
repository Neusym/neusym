/** The terminal as the app sees it: bytes in, bytes out, a size. Tests supply a fake. */
export interface TerminalIo {
  write(bytes: string): void;
  size(): { readonly cols: number; readonly rows: number };
  /** Starts delivering input; returns a function that stops it. */
  onData(cb: (chunk: string) => void): () => void;
  onResize(cb: () => void): () => void;
  setRaw(on: boolean): void;
}

/** A chunk of terminal input: text, or a Buffer (what `process.stdin` delivers without an encoding). */
export type TerminalChunk = string | { toString(encoding: 'utf8'): string };

/** What `processTerminal` reads keys from: `process.stdin`, or a stream of the same shape. */
export interface TerminalInput {
  readonly isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  on(event: 'data', listener: (chunk: TerminalChunk) => void): unknown;
  off(event: 'data', listener: (chunk: TerminalChunk) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/** What `processTerminal` draws on: `process.stdout`, or a stream of the same shape. */
export interface TerminalOutput {
  readonly columns?: number;
  readonly rows?: number;
  write(bytes: string): unknown;
  on(event: 'resize', listener: () => void): unknown;
  off(event: 'resize', listener: () => void): unknown;
}

/**
 * The terminal behind `process.stdin` and `process.stdout`. The app passes the streams in; this
 * module never reaches for `process` itself.
 */
export function processTerminal(stdin: TerminalInput, stdout: TerminalOutput): TerminalIo {
  return {
    write: (bytes) => {
      stdout.write(bytes);
    },
    size: () => ({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 }),
    onData(cb) {
      const handler = (d: TerminalChunk) => cb(typeof d === 'string' ? d : d.toString('utf8'));
      stdin.on('data', handler);
      stdin.resume();
      return () => {
        stdin.off('data', handler);
        stdin.pause();
      };
    },
    onResize(cb) {
      stdout.on('resize', cb);
      return () => stdout.off('resize', cb);
    },
    setRaw(on) {
      if (stdin.isTTY) stdin.setRawMode?.(on);
    },
  };
}
