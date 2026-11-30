/** A key press, a run of typed text, a paste or a mouse wheel step, decoded from terminal bytes. */
export interface Key {
  /** `text` for typed characters, `paste` for a bracketed paste, else the key's name (`up`, `enter`, `escape`, `a` with ctrl...). */
  readonly name: string;
  readonly ctrl?: boolean;
  readonly alt?: boolean;
  readonly shift?: boolean;
  /** The characters for `text` and `paste`. */
  readonly text?: string;
}

export interface ParsedKeys {
  readonly keys: readonly Key[];
  /** Bytes that may be the start of a longer sequence: keep them and prepend them to the next chunk. */
  readonly rest: string;
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

function applyModifier(key: Key, mod: number): Key {
  if (!Number.isFinite(mod) || mod < 2) return key;
  const bits = mod - 1;
  return {
    ...key,
    ...(bits & 1 ? { shift: true } : {}),
    ...(bits & 2 ? { alt: true } : {}),
    ...(bits & 4 ? { ctrl: true } : {}),
  };
}

const CSI_LETTERS: Readonly<Record<string, string>> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'tab' };
const CSI_TILDE: Readonly<Record<string, string>> = { '1': 'home', '2': 'insert', '3': 'delete', '4': 'end', '5': 'pageup', '6': 'pagedown', '7': 'home', '8': 'end' };

/**
 * Decodes as many keys as `input` completes. A lone ESC, or an unfinished escape sequence, stays in
 * `rest` (the caller turns a lone ESC into the Escape key after a short wait, see `flushKeys`).
 */
export function parseKeys(input: string): ParsedKeys {
  const keys: Key[] = [];
  let i = 0;
  let text = '';
  const flushText = () => {
    if (text.length > 0) {
      keys.push({ name: 'text', text });
      text = '';
    }
  };
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\x1b') {
      flushText();
      if (i + 1 >= input.length) return { keys, rest: input.slice(i) };
      const next = input[i + 1]!;
      if (next === '[') {
        if (input.startsWith(PASTE_START, i)) {
          const end = input.indexOf(PASTE_END, i + PASTE_START.length);
          if (end < 0) return { keys, rest: input.slice(i) };
          keys.push({ name: 'paste', text: input.slice(i + PASTE_START.length, end).replace(/\r\n?/g, '\n') });
          i = end + PASTE_END.length;
          continue;
        }
        let j = i + 2;
        while (j < input.length && input.charCodeAt(j) >= 0x30 && input.charCodeAt(j) <= 0x3f) j++;
        while (j < input.length && input.charCodeAt(j) >= 0x20 && input.charCodeAt(j) <= 0x2f) j++;
        if (j >= input.length) return { keys, rest: input.slice(i) };
        const params = input.slice(i + 2, j);
        const final = input[j]!;
        i = j + 1;
        if (params.startsWith('<') && (final === 'M' || final === 'm')) {
          const button = Number(params.slice(1).split(';')[0]);
          if (final === 'M' && button === 64) keys.push({ name: 'wheelup' });
          else if (final === 'M' && button === 65) keys.push({ name: 'wheeldown' });
          continue;
        }
        const parts = params.split(';');
        const mod = parts.length > 1 ? Number(parts[1]) : 1;
        if (final === '~') {
          const name = CSI_TILDE[parts[0] ?? ''];
          if (name !== undefined) keys.push(applyModifier({ name }, mod));
        } else {
          const name = CSI_LETTERS[final];
          if (name !== undefined) keys.push(final === 'Z' ? { name, shift: true } : applyModifier({ name }, mod));
        }
        continue;
      }
      if (next === 'O') {
        if (i + 2 >= input.length) return { keys, rest: input.slice(i) };
        const name = CSI_LETTERS[input[i + 2]!];
        if (name !== undefined) keys.push({ name });
        i += 3;
        continue;
      }
      if (next === '\x1b') {
        keys.push({ name: 'escape' });
        i += 1;
        continue;
      }
      // ESC followed by a key is that key with Alt held.
      const inner = parseKeys(input.slice(i + 1));
      if (inner.keys.length > 0) {
        const first = inner.keys[0]!;
        if (first.name === 'text' && first.text !== undefined && first.text.length > 0) {
          const chars = [...first.text];
          keys.push({ name: 'text', text: chars[0]!, alt: true });
          const remainder = chars.slice(1).join('');
          if (remainder.length > 0) keys.push({ name: 'text', text: remainder });
        } else {
          keys.push({ ...first, alt: true });
        }
        keys.push(...inner.keys.slice(1));
        return { keys, rest: inner.rest };
      }
      return { keys, rest: input.slice(i) };
    }
    const code = ch.charCodeAt(0);
    if (ch === '\r') {
      flushText();
      keys.push({ name: 'enter' });
    } else if (ch === '\n') {
      flushText();
      keys.push({ name: 'j', ctrl: true });
    } else if (ch === '\t') {
      flushText();
      keys.push({ name: 'tab' });
    } else if (ch === '\x7f' || ch === '\b') {
      flushText();
      keys.push({ name: 'backspace' });
    } else if (code === 0) {
      flushText();
      keys.push({ name: 'space', ctrl: true });
    } else if (code >= 1 && code <= 26) {
      flushText();
      keys.push({ name: String.fromCharCode(code + 96), ctrl: true });
    } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      flushText();
    } else {
      const cp = input.codePointAt(i)!;
      const piece = String.fromCodePoint(cp);
      text += piece;
      i += piece.length;
      continue;
    }
    i += 1;
  }
  flushText();
  return { keys, rest: '' };
}

/** What a held-back lone ESC (or other unfinished sequence) means once nothing more arrived: the Escape key. */
export function flushKeys(rest: string): readonly Key[] {
  return rest.length > 0 ? [{ name: 'escape' }] : [];
}

/** True when `key` is the typed character `ch` with no modifier. */
export function isChar(key: Key, ch: string): boolean {
  return key.name === 'text' && key.text === ch && key.alt !== true;
}
