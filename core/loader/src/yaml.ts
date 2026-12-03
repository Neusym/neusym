/**
 * Zero-dependency, deterministic YAML 1.2 data-subset parser for declarative Neusym configs
 * (`workspace.yaml`, `pack.yaml`, `ontology.yaml`, `rules.yaml`, `triggers.yaml`, `SKILL.md` /
 * agent Markdown frontmatter).
 *
 * Supported:
 * - Block mappings (`key: value`, nested mappings, quoted keys)
 * - Block sequences (`- item`, compact sequence-of-mappings `- key: value`)
 * - Flow sequences (`[a, b]`) and flow mappings (`{ a: 1, b: [2, 3] }`), including multiline flow
 * - Block scalars (`|`, `|-`, `|+`, `>`, `>-`, `>+`)
 * - Quoted strings (`"..."` with escapes, `'...'` with `''`), and plain scalars read as the YAML 1.2
 *   core schema reads them: null (`null`/`Null`/`NULL`/`~`), booleans (`true`/`True`/`TRUE`, and
 *   false alike), numbers (`1`, `+1`, `1.`, `.5`, `1e3`, `0x1F`, `0o17`); anything else is a string
 * - `#` comments, a leading `---` and a closing `...` document marker
 *
 * Refused fail-closed:
 * - A second document (`---` after content) and content after `...`
 * - Numbers YAML tools read differently or JSON cannot hold: a leading zero (`0755`: octal in YAML
 *   1.1, decimal in 1.2), `.inf`/`.nan`, and integers beyond 2^53
 * - Tabs in indentation
 * - Anchors/aliases (`&`, `*`) and custom tags (`!`)
 * - Duplicate keys within one mapping and prototype-polluting keys (`__proto__`, `constructor`, `prototype`)
 * - Nesting deeper than `MAX_YAML_DEPTH`, and more than `maxNodes` values (default `MAX_YAML_NODES`)
 */

const MAX_YAML_DEPTH = 64;
/**
 * The most values (scalars, sequence items, mapping entries) one document may hold. No config comes
 * near it; a file that does is refused before building it all.
 */
export const MAX_YAML_NODES = 1_000_000;

export interface ParseYamlOptions {
  /** A lower cap on the values the document may hold (default `MAX_YAML_NODES`). */
  readonly maxNodes?: number;
}
/** Keys a config may not use in YAML or JSON (`readConfigFile`): merged into objects, they could reach a prototype. */
export const FORBIDDEN_CONFIG_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_KEYS = FORBIDDEN_CONFIG_KEYS;

interface SourceLine {
  readonly lineNo: number;
  readonly raw: string;
  readonly indent: number;
  readonly text: string;
}

function yamlError(fileLabel: string | undefined, lineNo: number, message: string): Error {
  const prefix = fileLabel ? `${fileLabel}:${lineNo}` : `YAML line ${lineNo}`;
  return new Error(`${prefix}: ${message}`);
}

/**
 * Whether a quote at `text[i]` starts a quoted scalar. It does only where a scalar may start: at the
 * start of the text, or after whitespace or a flow indicator that follows the start, a value or
 * sequence indicator (`:`, `-`, `?`), a comma or an opening bracket. Anywhere else (`it's`, `a 'b'`) it
 * is a character of a plain scalar, and must not hide a comment, a key's colon or a bracket after it.
 */
function quoteOpensAt(text: string, i: number): boolean {
  let j = i - 1;
  if (j >= 0 && !' \t[{,:'.includes(text[j]!)) return false;
  while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j--;
  return j < 0 || '-?:[{,'.includes(text[j]!);
}

/**
 * Reads YAML text line by line outside block scalars: drops each line's comment and counts open flow
 * brackets, carrying a quoted scalar that is still open from one line to the next (a flow collection
 * may span lines, and so may a quoted scalar inside it).
 */
class LineScanner {
  private quote: '"' | "'" | undefined;
  private escaped = false;
  /** Open `[`/`{` minus closed `]`/`}`, outside quotes, over every line taken so far. */
  balance = 0;

  /** `line` without its comment (and trailing whitespace). */
  take(line: string): string {
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (this.quote === '"') {
        if (this.escaped) this.escaped = false;
        else if (ch === '\\') this.escaped = true;
        else if (ch === '"') this.quote = undefined;
        continue;
      }
      if (this.quote === "'") {
        if (ch === "'") {
          if (line[i + 1] === "'") i++;
          else this.quote = undefined;
        }
        continue;
      }
      if ((ch === '"' || ch === "'") && quoteOpensAt(line, i)) {
        this.quote = ch;
      } else if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
        return line.slice(0, i).trimEnd();
      } else if (ch === '[' || ch === '{') {
        this.balance++;
      } else if (ch === ']' || ch === '}') {
        this.balance--;
      }
    }
    return line.trimEnd();
  }
}

function stripInlineComment(raw: string): string {
  return new LineScanner().take(raw);
}

function unescapeDoubleQuoted(inner: string, fileLabel: string | undefined, lineNo: number): string {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i + 1 >= inner.length) {
      throw yamlError(fileLabel, lineNo, 'unterminated escape sequence in double-quoted string.');
    }
    const next = inner[++i]!;
    switch (next) {
      case '"':
        out += '"';
        break;
      case '\\':
        out += '\\';
        break;
      case '/':
        out += '/';
        break;
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case '0':
        out += '\0';
        break;
      case 'u': {
        const hex = inner.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw yamlError(fileLabel, lineNo, `invalid unicode escape "\\u${hex}".`);
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
        break;
      }
      default:
        throw yamlError(fileLabel, lineNo, `unsupported escape sequence "\\${next}".`);
    }
  }
  return out;
}

function assertSafeKey(key: string, fileLabel: string | undefined, lineNo: number): void {
  if (FORBIDDEN_KEYS.has(key)) {
    throw yamlError(fileLabel, lineNo, `forbidden mapping key "${key}".`);
  }
}

/** Finds the colon separating a mapping key from its value, ignoring colons inside quotes or flow brackets. */
function findMappingColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let flowDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (ch === '"' && quoteOpensAt(text, i)) inDouble = true;
    else if (ch === "'" && quoteOpensAt(text, i)) inSingle = true;
    else if (ch === '[' || ch === '{') flowDepth++;
    else if (ch === ']' || ch === '}') flowDepth = Math.max(0, flowDepth - 1);
    else if (ch === ':' && flowDepth === 0) {
      const after = text[i + 1];
      if (after === undefined || after === ' ' || after === '\t') {
        return i;
      }
    }
  }
  return -1;
}

function parseKeyToken(rawKey: string, fileLabel: string | undefined, lineNo: number): string {
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    throw yamlError(fileLabel, lineNo, 'empty mapping key.');
  }
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) {
      throw yamlError(fileLabel, lineNo, 'unterminated double-quoted mapping key.');
    }
    const key = unescapeDoubleQuoted(trimmed.slice(1, -1), fileLabel, lineNo);
    assertSafeKey(key, fileLabel, lineNo);
    return key;
  }
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) {
      throw yamlError(fileLabel, lineNo, 'unterminated single-quoted mapping key.');
    }
    const key = trimmed.slice(1, -1).replaceAll("''", "'");
    assertSafeKey(key, fileLabel, lineNo);
    return key;
  }
  if (trimmed.startsWith('&') || trimmed.startsWith('*') || trimmed.startsWith('!')) {
    throw yamlError(fileLabel, lineNo, `unsupported YAML anchor/alias/tag in key "${trimmed}".`);
  }
  assertSafeKey(trimmed, fileLabel, lineNo);
  return trimmed;
}

function parseScalar(raw: string, fileLabel: string | undefined, lineNo: number): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) {
      throw yamlError(fileLabel, lineNo, 'unterminated double-quoted string.');
    }
    return unescapeDoubleQuoted(trimmed.slice(1, -1), fileLabel, lineNo);
  }
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) {
      throw yamlError(fileLabel, lineNo, 'unterminated single-quoted string.');
    }
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.startsWith('&') || trimmed.startsWith('*') || trimmed.startsWith('!')) {
    throw yamlError(fileLabel, lineNo, `unsupported YAML anchor/alias/tag "${trimmed}".`);
  }
  // The YAML 1.2 core schema, which other YAML tools reading the same file follow: `False` is false,
  // not the (truthy) string "False".
  if (/^(?:null|Null|NULL|~)$/.test(trimmed)) return null;
  if (/^(?:true|True|TRUE)$/.test(trimmed)) return true;
  if (/^(?:false|False|FALSE)$/.test(trimmed)) return false;
  if (/^[-+]?0[0-9]+$/.test(trimmed)) {
    throw yamlError(
      fileLabel,
      lineNo,
      `ambiguous number "${trimmed}": YAML 1.1 reads a leading zero as octal, YAML 1.2 as decimal. Drop the zero, write 0o for octal, or quote it.`
    );
  }
  if (/^(?:[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/.test(trimmed)) {
    throw yamlError(fileLabel, lineNo, `"${trimmed}" is not a finite number; quote it for a string.`);
  }
  const isInteger = /^(?:[-+]?[0-9]+|0x[0-9a-fA-F]+|0o[0-7]+)$/.test(trimmed);
  if (isInteger || /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || (isInteger && !Number.isSafeInteger(n))) {
      throw yamlError(fileLabel, lineNo, `number "${trimmed}" cannot be held exactly; quote it for a string.`);
    }
    return n;
  }
  return trimmed;
}

class FlowParser {
  private pos = 0;

  constructor(
    private readonly src: string,
    private readonly fileLabel: string | undefined,
    private readonly lineNo: number,
    private readonly baseDepth: number,
    /** Counts one value of the document (and refuses past the cap). */
    private readonly countNode: (lineNo: number) => void
  ) {}

  parse(depth: number): unknown {
    this.skipWs();
    const val = this.parseValue(depth);
    this.skipWs();
    if (this.pos < this.src.length) {
      throw yamlError(this.fileLabel, this.lineNo, `unexpected trailing characters in flow value: "${this.src.slice(this.pos)}".`);
    }
    return val;
  }

  private skipWs(): void {
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        this.pos++;
      } else {
        break;
      }
    }
  }

  private parseValue(depth: number): unknown {
    if (this.baseDepth + depth > MAX_YAML_DEPTH) {
      throw yamlError(this.fileLabel, this.lineNo, `YAML nesting exceeds maximum depth (${MAX_YAML_DEPTH}).`);
    }
    this.countNode(this.lineNo);
    this.skipWs();
    const ch = this.src[this.pos];
    if (ch === '[') return this.parseArray(depth + 1);
    if (ch === '{') return this.parseObject(depth + 1);
    if (ch === '"') return this.parseDoubleQuoted();
    if (ch === "'") return this.parseSingleQuoted();
    const start = this.pos;
    while (this.pos < this.src.length) {
      const c = this.src[this.pos]!;
      if (c === ',' || c === ']' || c === '}') break;
      this.pos++;
    }
    const token = this.src.slice(start, this.pos).trim();
    return parseScalar(token, this.fileLabel, this.lineNo);
  }

  private parseDoubleQuoted(): string {
    this.pos++; // opening "
    let raw = '';
    let escaped = false;
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos++]!;
      if (escaped) {
        raw += '\\' + ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        return unescapeDoubleQuoted(raw, this.fileLabel, this.lineNo);
      } else {
        raw += ch;
      }
    }
    throw yamlError(this.fileLabel, this.lineNo, 'unterminated double-quoted string in flow collection.');
  }

  private parseSingleQuoted(): string {
    this.pos++; // opening '
    let out = '';
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos++]!;
      if (ch === "'") {
        if (this.src[this.pos] === "'") {
          this.pos++;
          out += "'";
        } else {
          return out;
        }
      } else {
        out += ch;
      }
    }
    throw yamlError(this.fileLabel, this.lineNo, 'unterminated single-quoted string in flow collection.');
  }

  private parseArray(depth: number): unknown[] {
    this.pos++; // [
    const out: unknown[] = [];
    this.skipWs();
    if (this.src[this.pos] === ']') {
      this.pos++;
      return out;
    }
    while (this.pos < this.src.length) {
      out.push(this.parseValue(depth));
      this.skipWs();
      const ch = this.src[this.pos];
      if (ch === ',') {
        this.pos++;
        this.skipWs();
        if (this.src[this.pos] === ']') {
          this.pos++;
          return out;
        }
      } else if (ch === ']') {
        this.pos++;
        return out;
      } else {
        throw yamlError(this.fileLabel, this.lineNo, `expected "," or "]" in flow sequence, got "${ch ?? 'EOF'}".`);
      }
    }
    throw yamlError(this.fileLabel, this.lineNo, 'unterminated flow sequence "[".');
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.pos++; // {
    const out: Record<string, unknown> = {};
    this.skipWs();
    if (this.src[this.pos] === '}') {
      this.pos++;
      return out;
    }
    while (this.pos < this.src.length) {
      this.skipWs();
      let key: string;
      const ch = this.src[this.pos];
      if (ch === '"') {
        key = this.parseDoubleQuoted();
        assertSafeKey(key, this.fileLabel, this.lineNo);
      } else if (ch === "'") {
        key = this.parseSingleQuoted();
        assertSafeKey(key, this.fileLabel, this.lineNo);
      } else {
        const start = this.pos;
        while (this.pos < this.src.length) {
          const c = this.src[this.pos]!;
          if (c === ':' || c === ',' || c === '}') break;
          this.pos++;
        }
        key = parseKeyToken(this.src.slice(start, this.pos), this.fileLabel, this.lineNo);
      }
      this.skipWs();
      if (this.src[this.pos] !== ':') {
        throw yamlError(this.fileLabel, this.lineNo, `expected ":" after key "${key}" in flow mapping.`);
      }
      this.pos++;
      if (Object.hasOwn(out, key)) {
        throw yamlError(this.fileLabel, this.lineNo, `duplicate mapping key "${key}".`);
      }
      out[key] = this.parseValue(depth);
      this.skipWs();
      const sep = this.src[this.pos];
      if (sep === ',') {
        this.pos++;
        this.skipWs();
        if (this.src[this.pos] === '}') {
          this.pos++;
          return out;
        }
      } else if (sep === '}') {
        this.pos++;
        return out;
      } else {
        throw yamlError(this.fileLabel, this.lineNo, `expected "," or "}" in flow mapping, got "${sep ?? 'EOF'}".`);
      }
    }
    throw yamlError(this.fileLabel, this.lineNo, 'unterminated flow mapping "{".');
  }
}

const BLOCK_SCALAR_HEADER_RE = /^([|>])([+-])?$/;

function foldLines(lines: readonly string[]): string {
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i]!;
    if (i === 0) {
      out = cur;
      continue;
    }
    const prev = lines[i - 1]!;
    if (cur.length === 0) {
      out += '\n';
    } else if (prev.length === 0) {
      out += cur;
    } else if (cur.startsWith(' ') || prev.startsWith(' ')) {
      out += '\n' + cur;
    } else {
      out += ' ' + cur;
    }
  }
  return out;
}

/**
 * Parses a YAML 1.2 data-subset string into plain JavaScript values (objects, arrays, strings,
 * numbers, booleans, null). Throws with line numbers on malformed or unsupported YAML.
 */
export function parseYaml(source: string, fileLabel?: string, options: ParseYamlOptions = {}): unknown {
  const maxNodes = options.maxNodes ?? MAX_YAML_NODES;
  let nodes = 0;
  const countNode = (lineNo: number): void => {
    if (++nodes > maxNodes) {
      throw yamlError(fileLabel, lineNo, `the document holds more than ${maxNodes} values.`);
    }
  };
  const normalized = source.replace(/\r\n?/g, '\n');
  const rawLines = normalized.split('\n');
  const lines: SourceLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    let indent = 0;
    while (indent < raw.length && raw[indent] === ' ') indent++;
    if (raw[indent] === '\t') {
      throw yamlError(fileLabel, i + 1, 'tabs are not allowed for YAML indentation.');
    }
    lines.push({
      lineNo: i + 1,
      raw,
      indent,
      text: stripInlineComment(raw.slice(indent)),
    });
  }

  // One document per file: `---` may open it and `...` may close it. A marker after content used to
  // be skipped like a comment, silently merging a second document into the first.
  let seenContent = false;
  let ended = false;
  for (const l of lines) {
    if (l.text.length === 0) continue;
    const marker = l.indent === 0 && (l.text === '---' || l.text === '...') ? l.text : undefined;
    if (marker === '---' && (seenContent || ended)) {
      throw yamlError(fileLabel, l.lineNo, 'a second YAML document starts here; a file holds one document.');
    }
    if (marker === '...') ended = true;
    else if (marker === undefined && ended) {
      throw yamlError(fileLabel, l.lineNo, 'content after the document end marker "...".');
    } else if (marker === undefined) seenContent = true;
  }

  let idx = 0;

  const isBlankOrComment = (l: SourceLine): boolean => l.text.length === 0;
  const skipIgnorable = (): void => {
    while (idx < lines.length) {
      const l = lines[idx]!;
      if (isBlankOrComment(l)) {
        idx++;
        continue;
      }
      if (l.indent === 0 && (l.text === '---' || l.text === '...')) {
        idx++;
        continue;
      }
      break;
    }
  };

  const readBlockScalar = (header: string, parentIndent: number, headerLineNo: number): string => {
    const match = BLOCK_SCALAR_HEADER_RE.exec(header);
    if (!match) {
      throw yamlError(fileLabel, headerLineNo, `unsupported block scalar header "${header}".`);
    }
    const style = match[1] as '|' | '>';
    const chomp = (match[2] as '+' | '-' | undefined) ?? '';
    const collected: string[] = [];
    let contentIndent: number | undefined;

    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.raw.trim().length === 0) {
        collected.push('');
        idx++;
        continue;
      }
      if (contentIndent === undefined) {
        if (line.indent <= parentIndent) break;
        contentIndent = line.indent;
      } else if (line.indent < contentIndent) {
        break;
      }
      collected.push(line.raw.slice(contentIndent));
      idx++;
    }

    let trailingEmpty = 0;
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop();
      trailingEmpty++;
    }
    const body = style === '|' ? collected.join('\n') : foldLines(collected);
    if (chomp === '-') return body;
    if (chomp === '+') {
      return body + (collected.length > 0 || trailingEmpty > 0 ? '\n'.repeat(trailingEmpty + (collected.length > 0 ? 1 : 0)) : '');
    }
    return collected.length > 0 ? `${body}\n` : '';
  };

  const readInlineOrFlowValue = (valText: string, lineNo: number, depth: number): unknown => {
    if (valText.startsWith('[') || valText.startsWith('{')) {
      // Each further line is read from its source text, with the quote state the previous line left:
      // inside a quoted scalar, `#` is text and a quote may close; outside, a comment is dropped. One
      // pass over the lines (counting the brackets afresh for every line made a long flow quadratic).
      const scanner = new LineScanner();
      let combined = scanner.take(valText);
      while (scanner.balance > 0 && idx < lines.length) {
        const nextLine = lines[idx++]!;
        const content = scanner.take(nextLine.raw.slice(nextLine.indent));
        if (content.length === 0) continue;
        combined += ' ' + content;
      }
      if (scanner.balance !== 0) {
        throw yamlError(fileLabel, lineNo, 'unterminated flow collection.');
      }
      return new FlowParser(combined, fileLabel, lineNo, depth, countNode).parse(0);
    }
    return parseScalar(valText, fileLabel, lineNo);
  };

  const isSequenceLine = (text: string): boolean => text === '-' || text.startsWith('- ');

  const parseBlock = (minIndent: number, depth: number): unknown => {
    if (depth > MAX_YAML_DEPTH) {
      throw yamlError(fileLabel, lines[idx]?.lineNo ?? 1, `YAML nesting exceeds maximum depth (${MAX_YAML_DEPTH}).`);
    }
    skipIgnorable();
    if (idx >= lines.length) return null;
    const first = lines[idx]!;
    if (first.indent < minIndent) return null;
    if (isSequenceLine(first.text)) {
      return parseSequence(first.indent, depth);
    }
    if (findMappingColon(first.text) >= 0) {
      return parseMapping(first.indent, depth);
    }
    idx++;
    return readInlineOrFlowValue(first.text, first.lineNo, depth);
  };

  const parseSequence = (seqIndent: number, depth: number): unknown[] => {
    if (depth > MAX_YAML_DEPTH) {
      throw yamlError(fileLabel, lines[idx]?.lineNo ?? 1, `YAML nesting exceeds maximum depth (${MAX_YAML_DEPTH}).`);
    }
    const items: unknown[] = [];
    while (idx < lines.length) {
      skipIgnorable();
      if (idx >= lines.length) break;
      const line = lines[idx]!;
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) {
        throw yamlError(fileLabel, line.lineNo, `unexpected indentation (${line.indent} > ${seqIndent}) in sequence.`);
      }
      if (!isSequenceLine(line.text)) break;
      idx++;
      countNode(line.lineNo);
      const rest = line.text === '-' ? '' : line.text.slice(2).trimStart();
      if (rest.length === 0) {
        skipIgnorable();
        if (idx >= lines.length || lines[idx]!.indent <= seqIndent) {
          items.push(null);
        } else {
          items.push(parseBlock(lines[idx]!.indent, depth + 1));
        }
        continue;
      }
      if (BLOCK_SCALAR_HEADER_RE.test(rest)) {
        items.push(readBlockScalar(rest, seqIndent, line.lineNo));
        continue;
      }
      // Where the item's content starts: `- a: 1` at seqIndent + 2, `-   a: 1` further right. A compact
      // mapping's next keys, or a nested compact sequence's next items, line up with it.
      const contentIndent = seqIndent + (line.text.length - rest.length);
      // Compact sequence item: `- key: value` possibly followed by more mapping entries at indent >= itemIndent
      const colon = findMappingColon(rest);
      if (colon >= 0 && !rest.startsWith('{') && !rest.startsWith('[')) {
        const itemIndent = contentIndent;
        const obj: Record<string, unknown> = {};
        const key = parseKeyToken(rest.slice(0, colon), fileLabel, line.lineNo);
        const valText = rest.slice(colon + 1).trim();
        obj[key] = parseMappingValue(valText, itemIndent, line.lineNo, depth + 1);
        parseMappingTail(obj, itemIndent, depth + 1);
        items.push(obj);
        continue;
      }
      if (isSequenceLine(rest)) {
        // Nested compact sequence `- - item`: the rest of the line is read again as the first item of
        // a sequence at its own column, in the slot of the line just taken (not inserted after it,
        // which shifted every later line and made a long run of such items quadratic).
        const nestedIndent = contentIndent;
        const synthetic: SourceLine = {
          lineNo: line.lineNo,
          raw: ' '.repeat(nestedIndent) + rest,
          indent: nestedIndent,
          text: rest,
        };
        lines[--idx] = synthetic;
        items.push(parseSequence(nestedIndent, depth + 1));
        continue;
      }
      items.push(readInlineOrFlowValue(rest, line.lineNo, depth + 1));
    }
    return items;
  };

  const parseMappingValue = (
    valText: string,
    keyIndent: number,
    lineNo: number,
    depth: number
  ): unknown => {
    if (valText.length === 0) {
      skipIgnorable();
      if (idx >= lines.length) return null;
      const next = lines[idx]!;
      // YAML allows block sequence items at the same indent as the mapping key (`items:\n- a`).
      if (next.indent === keyIndent && isSequenceLine(next.text)) {
        return parseSequence(next.indent, depth + 1);
      }
      if (next.indent <= keyIndent) return null;
      return parseBlock(next.indent, depth + 1);
    }
    if (BLOCK_SCALAR_HEADER_RE.test(valText)) {
      return readBlockScalar(valText, keyIndent, lineNo);
    }
    return readInlineOrFlowValue(valText, lineNo, depth + 1);
  };

  const parseMappingTail = (out: Record<string, unknown>, mapIndent: number, depth: number): void => {
    while (idx < lines.length) {
      skipIgnorable();
      if (idx >= lines.length) break;
      const line = lines[idx]!;
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        throw yamlError(fileLabel, line.lineNo, `unexpected indentation (${line.indent} > ${mapIndent}) in mapping.`);
      }
      if (isSequenceLine(line.text)) break;
      const colon = findMappingColon(line.text);
      if (colon < 0) {
        throw yamlError(fileLabel, line.lineNo, `expected "key: value" mapping entry, got "${line.text}".`);
      }
      idx++;
      countNode(line.lineNo);
      const key = parseKeyToken(line.text.slice(0, colon), fileLabel, line.lineNo);
      if (Object.hasOwn(out, key)) {
        throw yamlError(fileLabel, line.lineNo, `duplicate mapping key "${key}".`);
      }
      const valText = line.text.slice(colon + 1).trim();
      out[key] = parseMappingValue(valText, mapIndent, line.lineNo, depth);
    }
  };

  const parseMapping = (mapIndent: number, depth: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    parseMappingTail(out, mapIndent, depth);
    return out;
  };

  skipIgnorable();
  if (idx >= lines.length) return null;
  const result = parseBlock(lines[idx]!.indent, 0);
  skipIgnorable();
  if (idx < lines.length) {
    const extra = lines[idx]!;
    throw yamlError(fileLabel, extra.lineNo, `unexpected trailing content "${extra.text}".`);
  }
  return result;
}

export interface ParsedMarkdownDocument {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
}

/**
 * Parses a Markdown document beginning with YAML frontmatter (`---\n...\n---\n`) using `parseYaml`.
 * The frontmatter ends at the first line that is `---` alone (trailing spaces allowed); a block
 * scalar's lines are indented, so none of them can end it. Empty frontmatter reads as `{}`.
 */
export function parseMarkdownFrontmatter(markdown: string, fileLabel?: string): ParsedMarkdownDocument {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const trimmedStart = normalized.replace(/^\uFEFF/, '').trimStart();
  if (!trimmedStart.startsWith('---\n')) {
    throw new Error(`${fileLabel ?? 'Markdown document'} must begin with YAML frontmatter ("---").`);
  }
  const lines = trimmedStart.slice(4).split('\n');
  const closing = lines.findIndex((line) => line.trimEnd() === '---');
  if (closing < 0) {
    throw new Error(`${fileLabel ?? 'Markdown document'} is missing closing YAML frontmatter delimiter ("---").`);
  }
  const yamlLines = lines.slice(0, closing);
  const parsed = parseYaml(yamlLines.join('\n'), fileLabel);
  const empty = yamlLines.every((line) => line.trim().length === 0 || line.trimStart().startsWith('#'));
  if (parsed === null && empty) {
    return { frontmatter: {}, body: lines.slice(closing + 1).join('\n').trim() };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${fileLabel ?? 'Markdown document'} YAML frontmatter must be a mapping object.`);
  }
  return {
    frontmatter: parsed as Record<string, unknown>,
    body: lines.slice(closing + 1).join('\n').trim(),
  };
}
