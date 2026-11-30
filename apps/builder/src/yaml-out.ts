/**
 * Writes plain data (mappings, lists, strings, numbers, booleans, null) as block YAML that
 * `@neusym/loader`'s parser reads back to the same value. A string is written plain only when no
 * YAML reader could take it for something else; otherwise it is written as a JSON string, which is
 * valid double-quoted YAML.
 */

const RESERVED = /^(true|false|null|yes|no|on|off|y|n|~)$/i;
const PLAIN = /^[A-Za-z_][A-Za-z0-9_ ./@()+-]*$/;

export function yamlString(s: string): string {
  const plain = PLAIN.test(s) && !RESERVED.test(s) && !s.endsWith(' ') && !s.includes(' #') && !s.includes(': ');
  return plain ? s : JSON.stringify(s);
}

export function yamlKey(k: string): string {
  return /^[A-Za-z0-9_][A-Za-z0-9_.@/-]*$/.test(k) && !RESERVED.test(k) ? k : JSON.stringify(k);
}

function isMap(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function scalar(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return yamlString(v);
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
  if (typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

function isScalar(v: unknown): boolean {
  return v === null || v === undefined || typeof v !== 'object';
}

/** A short list of scalars fits on one line as `[a, b]`. */
function inlineList(v: readonly unknown[]): string | undefined {
  if (!v.every(isScalar)) return undefined;
  const text = `[${v.map(scalar).join(', ')}]`;
  return text.length <= 72 ? text : undefined;
}

/** Lines for `value` at `indent` spaces; a mapping or list writes its entries, a scalar one line. */
export function yamlLines(value: unknown, indent = 0): string[] {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`];
    const out: string[] = [];
    for (const item of value) {
      if (isMap(item) && Object.keys(item).length > 0) {
        const inner = yamlLines(item, indent + 2);
        out.push(`${pad}- ${inner[0]!.trimStart()}`, ...inner.slice(1));
      } else if (Array.isArray(item) && item.length > 0) {
        out.push(`${pad}-`, ...yamlLines(item, indent + 2));
      } else out.push(`${pad}- ${isMap(item) ? '{}' : Array.isArray(item) ? '[]' : scalar(item)}`);
    }
    return out;
  }
  if (isMap(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return [`${pad}{}`];
    const out: string[] = [];
    for (const [k, v] of entries) {
      const key = `${pad}${yamlKey(k)}:`;
      if (Array.isArray(v)) {
        const one = v.length === 0 ? '[]' : inlineList(v);
        if (one !== undefined) out.push(`${key} ${one}`);
        else out.push(key, ...yamlLines(v, indent + 2));
      } else if (isMap(v)) {
        if (Object.keys(v).length === 0) out.push(`${key} {}`);
        else out.push(key, ...yamlLines(v, indent + 2));
      } else out.push(`${key} ${scalar(v)}`);
    }
    return out;
  }
  return [`${pad}${scalar(value)}`];
}

export function toYaml(value: unknown): string {
  return `${yamlLines(value).join('\n')}\n`;
}
