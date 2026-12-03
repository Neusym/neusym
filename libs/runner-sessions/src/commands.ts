import type { ChildProcess } from 'node:child_process';
import type { RunnerExecResult, RunnerSessionProcess } from '@neusym/contract-runner';

/** What a command reported, before a driver adds how long it took (and a one-shot run its patches). */
export type CommandOutcome = Omit<RunnerExecResult, 'durationMs' | 'patches' | 'patchesTruncated'>;

/** What a command reports when its caller stopped it before it started. */
export function notStartedResult(): RunnerExecResult {
  return {
    exitCode: null,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    durationMs: 0,
  };
}

/** A session process whose caller stopped it before it started: it takes no input and has ended. */
export function notStartedProcess(): RunnerSessionProcess {
  return {
    writeStdin: () => false,
    endStdin: () => {},
    kill: () => {},
    done: Promise.resolve(notStartedResult()),
  };
}

/** What a command printed, as kept by `captureOutput`. */
export interface CapturedOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface OutputCapture {
  /** Takes a chunk of the command's stdout (a `data` listener). */
  readonly stdout: (chunk: Buffer) => void;
  /** Takes a chunk of the command's stderr (a `data` listener). */
  readonly stderr: (chunk: Buffer) => void;
  /** Passes on what the decoders still hold; call once the command has ended. */
  flush(): void;
  /** The output kept so far. */
  result(): CapturedOutput;
}

/**
 * Keeps at most `maxOutputBytes` of each stream (the rest is dropped and the stream marked
 * truncated), and passes the text on to `onStdout` / `onStderr` as it arrives.
 */
export function captureOutput(
  maxOutputBytes: number,
  observers: {
    readonly onStdout?: ((chunk: string) => void) | undefined;
    readonly onStderr?: ((chunk: string) => void) | undefined;
  } = {}
): OutputCapture {
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  let outBytes = 0;
  let errBytes = 0;
  let stdoutTruncated = false;
  let stderrTruncated = false;

  const pushBounded = (
    chunks: Buffer[],
    chunk: Buffer,
    currentBytes: number,
    setTruncated: () => void
  ): number => {
    if (currentBytes >= maxOutputBytes) {
      setTruncated();
      return currentBytes;
    }
    const remaining = maxOutputBytes - currentBytes;
    if (chunk.length > remaining) {
      chunks.push(chunk.subarray(0, remaining));
      setTruncated();
      return maxOutputBytes;
    }
    chunks.push(chunk);
    return currentBytes + chunk.length;
  };

  // One decoder per stream: a character split across two chunks is passed on whole.
  const stdoutDecoder = new TextDecoder('utf-8');
  const stderrDecoder = new TextDecoder('utf-8');
  const emit = (callback: ((chunk: string) => void) | undefined, text: string): void => {
    if (!callback || text.length === 0) return;
    try {
      callback(text);
    } catch {
      // A caller's streaming callback that throws never breaks the capture.
    }
  };

  return {
    stdout: (chunk) => {
      if (observers.onStdout) emit(observers.onStdout, stdoutDecoder.decode(chunk, { stream: true }));
      outBytes = pushBounded(outChunks, chunk, outBytes, () => {
        stdoutTruncated = true;
      });
    },
    stderr: (chunk) => {
      if (observers.onStderr) emit(observers.onStderr, stderrDecoder.decode(chunk, { stream: true }));
      errBytes = pushBounded(errChunks, chunk, errBytes, () => {
        stderrTruncated = true;
      });
    },
    flush: () => {
      if (observers.onStdout) emit(observers.onStdout, stdoutDecoder.decode());
      if (observers.onStderr) emit(observers.onStderr, stderrDecoder.decode());
    },
    result: () => ({
      stdout: Buffer.concat(outChunks).toString('utf8'),
      stderr: Buffer.concat(errChunks).toString('utf8'),
      stdoutTruncated,
      stderrTruncated,
    }),
  };
}

/**
 * Kills a command and everything it started: its process group when it leads one (spawned
 * `detached`, where process groups exist), else the child itself. Killing the direct child alone
 * left grandchildren holding the output pipes open, and the result waited for them (review #38).
 */
export function killProcessTree(child: ChildProcess, groupKill = process.platform !== 'win32'): void {
  if (groupKill && child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // The group is already gone; fall back to the child itself.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already exited.
  }
}
