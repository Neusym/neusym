/**
 * The lines `neusym-server` writes about itself: plain text for a terminal, or one JSON object per
 * line (`NEUSYM_LOG_FORMAT=json`) for a log pipeline, with the request id of a failed request so its
 * line can be found from the `X-Request-Id` the client got.
 */

export type ServerLogFormat = 'text' | 'json';

export type ServerLogFields = Readonly<Record<string, string | number | boolean | undefined>>;

export interface ServerLogger {
  info(message: string, fields?: ServerLogFields): void;
  error(message: string, err?: unknown, fields?: ServerLogFields): void;
}

export interface ServerLogSinks {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly now: () => Date;
}

const defaultSinks: ServerLogSinks = {
  out: (line) => process.stdout.write(line),
  err: (line) => process.stderr.write(line),
  now: () => new Date(),
};

/** `json` from `NEUSYM_LOG_FORMAT=json`; anything else is `text`. */
export function serverLogFormatFrom(value: string | undefined): ServerLogFormat {
  return value?.trim().toLowerCase() === 'json' ? 'json' : 'text';
}

/** Whether `NEUSYM_ACCESS_LOG` turns on a line per request (`1`, `true`, `on` or `yes`); off by default. */
export function accessLogFrom(value: string | undefined): boolean {
  return /^(1|true|on|yes)$/i.test(value?.trim() ?? '');
}

function errorFields(err: unknown): Record<string, unknown> | undefined {
  if (err === undefined) return undefined;
  if (!(err instanceof Error)) return { message: String(err) };
  const code = (err as { code?: unknown }).code;
  return {
    name: err.name,
    message: err.message,
    ...(typeof code === 'string' ? { code } : {}),
    ...(err.stack !== undefined ? { stack: err.stack } : {}),
  };
}

export function createServerLogger(format: ServerLogFormat, sinks: ServerLogSinks = defaultSinks): ServerLogger {
  const definedFields = (fields: ServerLogFields | undefined): [string, string | number | boolean][] =>
    Object.entries(fields ?? {}).filter((e): e is [string, string | number | boolean] => e[1] !== undefined);

  const write = (level: 'info' | 'error', message: string, err: unknown, fields: ServerLogFields | undefined): void => {
    const time = sinks.now().toISOString();
    const sink = level === 'error' ? sinks.err : sinks.out;
    if (format === 'json') {
      const e = errorFields(err);
      sink(`${JSON.stringify({ time, level, msg: message, ...Object.fromEntries(definedFields(fields)), ...(e ? { err: e } : {}) })}\n`);
      return;
    }
    const extra = definedFields(fields)
      .map(([k, v]) => ` ${k}=${typeof v === 'string' && /\s/.test(v) ? JSON.stringify(v) : String(v)}`)
      .join('');
    const detail = err === undefined ? '' : `\n${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
    sink(`${time} ${message}${extra}${detail}\n`);
  };

  return {
    info: (message, fields) => write('info', message, undefined, fields),
    error: (message, err, fields) => write('error', message, err, fields),
  };
}
