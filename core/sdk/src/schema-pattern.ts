// Guards the `pattern` keyword of config and data schemas against catastrophic backtracking (ReDoS).
//
// JavaScript's RegExp engine backtracks, and there is no timeout, so one pattern such as `^(a+)+$`
// run on a 30-character model answer, or `\d+\d+\d+x` on a few hundred digits, holds the process for
// seconds. A schema's pattern is written by a kit, a workspace or a tool's author, but the value it
// checks is often a model's or another system's. Three bounds apply before a pattern runs:
//
// 1. The pattern is at most MAX_SCHEMA_PATTERN_LENGTH characters.
// 2. It never lets the engine split the same text more than one way:
//    - no repeated group that itself contains a repetition (`(a+)+`, `(\w*x?)*`), unless every
//      repetition of the group starts, or ends, with a fixed character that none of the group's
//      repeated parts can match, so the input splits into repetitions one way only (`(/[a-z]+)*`,
//      `([a-z0-9]+-)*`);
//    - no repeated group with alternatives, unless each alternative starts with its own fixed
//      character (`(a|b)+` is fine, `(a|ab)+` and `(\w|\d)+` are not);
//    - no two repeated parts in a row that can match the same character, unless a character
//      matched exactly once between them is one the first cannot match (`\d+-\d+` is fine;
//      `\d+\d+`, `[a-z]*\w+` and `.*=.*` are not). Which characters a part matches is read off a
//      sample: ASCII and a few characters beyond it.
// 3. A string longer than MAX_PATTERN_INPUT_LENGTH is refused rather than matched. What a pattern
//    within rule 2 can still cost is about one pass over the input per start position (an unanchored
//    search), which this cap keeps to milliseconds.
//
// The rules are conservative (some harmless patterns are refused) and are no proof. A refused
// pattern always fails closed: the schema is refused up front, and a value is never let through
// unchecked.

/** Longest `pattern` a schema may use. */
export const MAX_SCHEMA_PATTERN_LENGTH = 512;
/** Longest string checked against a `pattern`; a longer one is refused. */
export const MAX_PATTERN_INPUT_LENGTH = 2048;

interface Atom {
  /** Source text of the atom without its quantifier. */
  readonly source: string;
  /** One character, a class, `.` or a class escape: matches exactly one character. */
  readonly single: boolean;
  /** The character it matches when it is a plain literal (`a`, `\.`, `\n`). */
  readonly literal?: string;
  readonly group?: Group;
  /** Quantified with a maximum above one (`*`, `+`, `{2}`, `{0,5}`, `{1,}`). */
  repeated: boolean;
  /** Quantified with a minimum of zero (`?`, `*`, `{0,3}`): it may match nothing. */
  optional: boolean;
}

interface Group {
  readonly branches: Atom[][];
  /** `(?=`, `(?!`, `(?<=`, `(?<!`: matches no text of its own. */
  readonly lookaround: boolean;
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', f: '\f', v: '\v', '0': '\0' };
const QUANTIFIER = /^(?:[*+?]|\{(\d+)(?:(,)(\d*))?\})\??/;

/** Parses `pattern` (already known to compile without flags) into groups of atoms. */
function parse(pattern: string): Group {
  let i = 0;
  const readEscape = (): Atom => {
    const start = i;
    const c = pattern[i + 1] ?? '';
    i += 2;
    if (c === 'x' && /^[\da-fA-F]{2}/.test(pattern.slice(i))) {
      i += 2;
      return { source: pattern.slice(start, i), single: true, literal: String.fromCharCode(parseInt(pattern.slice(i - 2, i), 16)), repeated: false, optional: false };
    }
    if (c === 'u' && /^[\da-fA-F]{4}/.test(pattern.slice(i))) {
      i += 4;
      return { source: pattern.slice(start, i), single: true, literal: String.fromCharCode(parseInt(pattern.slice(i - 4, i), 16)), repeated: false, optional: false };
    }
    if (c === 'c' && /^[A-Za-z]/.test(pattern[i] ?? '')) {
      i += 1;
      return { source: pattern.slice(start, i), single: true, repeated: false, optional: false };
    }
    if (/[1-9]/.test(c)) {
      while (/\d/.test(pattern[i] ?? '')) i++;
      return { source: pattern.slice(start, i), single: false, repeated: false, optional: false };
    }
    if (c === 'k' && pattern[i] === '<') {
      const end = pattern.indexOf('>', i);
      i = end < 0 ? pattern.length : end + 1;
      return { source: pattern.slice(start, i), single: false, repeated: false, optional: false };
    }
    if (c in SIMPLE_ESCAPES) return { source: pattern.slice(start, i), single: true, literal: SIMPLE_ESCAPES[c], repeated: false, optional: false };
    if ('dDwWsS'.includes(c)) return { source: pattern.slice(start, i), single: true, repeated: false, optional: false };
    if (c === 'b' || c === 'B') return { source: pattern.slice(start, i), single: false, repeated: false, optional: false };
    // Any other escape stands for the character itself (`\.`, `\/`, `\-`).
    return { source: pattern.slice(start, i), single: true, literal: c, repeated: false, optional: false };
  };
  const readClass = (): Atom => {
    const start = i;
    i++;
    if (pattern[i] === '^') i++;
    while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
    i++;
    return { source: pattern.slice(start, i), single: true, repeated: false, optional: false };
  };
  const readGroup = (lookaround: boolean): Group => {
    const branches: Atom[][] = [[]];
    while (i < pattern.length && pattern[i] !== ')') {
      const c = pattern[i]!;
      if (c === '|') {
        branches.push([]);
        i++;
        continue;
      }
      let atom: Atom | undefined;
      if (c === '\\') atom = readEscape();
      else if (c === '[') atom = readClass();
      else if (c === '(') {
        const start = i;
        i++;
        let lookaround = false;
        if (pattern[i] === '?') {
          // (?: (?= (?! (?<= (?<! (?<name>
          i++;
          if (pattern[i] === '<' && pattern[i + 1] !== '=' && pattern[i + 1] !== '!') {
            const end = pattern.indexOf('>', i);
            i = end < 0 ? pattern.length : end + 1;
          } else {
            lookaround = pattern[i] !== ':';
            i += pattern[i] === '<' ? 2 : 1;
          }
        }
        const group = readGroup(lookaround);
        i++; // ")"
        atom = { source: pattern.slice(start, i), single: false, group, repeated: false, optional: false };
      } else if (c === '^' || c === '$') {
        i++;
        continue;
      } else {
        i++;
        atom = { source: c, single: true, ...(c === '.' ? {} : { literal: c }), repeated: false, optional: false };
      }
      const q = QUANTIFIER.exec(pattern.slice(i));
      if (q) {
        i += q[0].length;
        const head = q[0][0];
        const max = head === '{' ? (q[2] === undefined ? Number(q[1]) : q[3] === '' ? Infinity : Number(q[3])) : head === '?' ? 1 : Infinity;
        const min = head === '{' ? Number(q[1]) : head === '+' ? 1 : 0;
        atom.repeated = max > 1;
        atom.optional = min === 0;
      }
      branches[branches.length - 1]!.push(atom);
    }
    return { branches, lookaround };
  };
  return readGroup(false);
}

function containsRepetition(group: Group): boolean {
  return group.branches.some((b) => b.some((a) => a.repeated || (a.group !== undefined && containsRepetition(a.group))));
}

// Characters that stand for the ones an atom can match: ASCII, and a few beyond it that classes
// and escapes treat differently (spaces, letters of other scripts, line separators).
const SAMPLES: readonly string[] = [
  ...Array.from({ length: 128 }, (_, c) => String.fromCharCode(c)),
  '\u00a0', '\u00df', '\u00e9', '\u0131', '\u0416', '\u0639', '\u4e2d', '\u2028', '\u3000', '\ufeff',
];
/** Which SAMPLES a character-matching atom matches. */
type CharMask = readonly boolean[];
const ANY: CharMask = SAMPLES.map(() => true);

function maskOf(atom: Atom): CharMask {
  if (!atom.single) return ANY;
  try {
    const re = new RegExp(`^(?:${atom.source})$`);
    return SAMPLES.map((ch) => re.test(ch));
  } catch {
    return ANY;
  }
}
const overlaps = (a: CharMask, b: CharMask): boolean => a.some((x, i) => x && b[i] === true);

function canMatch(atom: Atom, ch: string): boolean {
  try {
    return new RegExp(`^(?:${atom.source})$`).test(ch);
  } catch {
    return true;
  }
}

/** The character `atom` always matches exactly once, or undefined. */
const fixedLiteral = (atom: Atom | undefined): string | undefined =>
  atom && !atom.repeated && !atom.optional ? atom.literal : undefined;

/** Why the repeated group could split its input more than one way, or undefined when it cannot. */
function ambiguity(group: Group): string | undefined {
  if (group.branches.length > 1) {
    const firsts = group.branches.map((b) => fixedLiteral(b[0]));
    if (containsRepetition(group) || firsts.some((f) => f === undefined) || new Set(firsts).size !== firsts.length) {
      return 'it repeats a group whose alternatives can start with the same character';
    }
    return undefined;
  }
  if (!containsRepetition(group)) return undefined;
  const branch = group.branches[0]!;
  const separatedBy = (separator: string | undefined): boolean =>
    separator !== undefined &&
    branch.every((a) => a.group === undefined) &&
    branch.every((a) => !a.repeated || (a.single && !canMatch(a, separator)));
  const separated = separatedBy(fixedLiteral(branch[0])) || separatedBy(fixedLiteral(branch[branch.length - 1]));
  return separated ? undefined : 'it repeats a group that itself repeats';
}

function findAmbiguity(group: Group): string | undefined {
  for (const branch of group.branches) {
    for (const atom of branch) {
      if (!atom.group) continue;
      const own = atom.repeated ? ambiguity(atom.group) : undefined;
      const inner = own ?? findAmbiguity(atom.group);
      if (inner) return inner;
    }
  }
  return undefined;
}

class Overlap extends Error {}

/**
 * Walks one sequence of atoms, given the repeated parts still "open" before it (a run of them could
 * still take the next character), and returns those open after it. Throws Overlap when a repeated
 * part could take a character an open run could take as well (`\d+\d+`, `.*=.*`): the engine would
 * try every split between them, polynomial backtracking that grows with each such pair.
 */
function walk(branch: readonly Atom[], before: readonly CharMask[]): CharMask[] {
  let open = [...before];
  for (const atom of branch) {
    if (atom.group) {
      const group = atom.group;
      if (group.lookaround) {
        // Matches no text of its own: checked on its own, and the runs around it stay as they are.
        for (const b of group.branches) walk(b, []);
        continue;
      }
      const runOnce = (entry: readonly CharMask[]): CharMask[] => group.branches.flatMap((b) => walk(b, entry));
      let after = runOnce(open);
      if (atom.repeated) after = [...after, ...runOnce(after)]; // the next repetition follows the last
      open = atom.optional ? [...open, ...after] : after;
      continue;
    }
    const mask = maskOf(atom);
    if (atom.repeated) {
      if (open.some((o) => overlaps(o, mask))) throw new Overlap();
      open = atom.optional ? [...open, mask] : [mask];
    } else if (!atom.optional) {
      // A character matched exactly once ends every open run that cannot take it.
      open = open.filter((o) => overlaps(o, mask));
    }
  }
  return open;
}

interface PatternVerdict {
  readonly unsafe?: string;
  readonly re?: RegExp;
}
// Verdicts per pattern, so validating many values against one schema analyses its pattern once.
const verdicts = new Map<string, PatternVerdict>();
const MAX_CACHED_VERDICTS = 256;

function verdictFor(pattern: string): PatternVerdict {
  const cached = verdicts.get(pattern);
  if (cached) return cached;
  let verdict: PatternVerdict;
  if (pattern.length > MAX_SCHEMA_PATTERN_LENGTH) {
    verdict = { unsafe: `pattern is longer than ${MAX_SCHEMA_PATTERN_LENGTH} characters` };
  } else {
    let re: RegExp | undefined;
    try {
      re = new RegExp(pattern);
    } catch {
      verdict = { unsafe: 'invalid regular expression' };
    }
    if (re) {
      const tree = parse(pattern);
      let why = findAmbiguity(tree);
      if (!why) {
        try {
          for (const b of tree.branches) walk(b, []);
        } catch (err) {
          if (!(err instanceof Overlap)) throw err;
          why = 'two repeated parts in a row can match the same characters';
        }
      }
      verdict = why ? { unsafe: `pattern could backtrack catastrophically: ${why}` } : { re };
    }
  }
  if (verdicts.size >= MAX_CACHED_VERDICTS) verdicts.clear();
  verdicts.set(pattern, verdict!);
  return verdict!;
}

/**
 * Why `pattern` may not be used in a schema (it does not compile, is too long, or could backtrack
 * catastrophically), or undefined when it may.
 */
export function unsafeSchemaPattern(pattern: string): string | undefined {
  return verdictFor(pattern).unsafe;
}

/**
 * Checks `value` against a schema `pattern`. Returns the reason it fails (the pattern is unsafe,
 * the value is too long to check, or it does not match), or undefined when it matches. With
 * `quoteValue` false the reason never quotes the value (see `JsonValidationOptions.quoteValues`).
 */
export function checkSchemaPattern(pattern: string, value: string, quoteValue = true): string | undefined {
  const { unsafe, re } = verdictFor(pattern);
  if (unsafe === 'invalid regular expression') return `invalid schema pattern ${JSON.stringify(pattern)}`;
  if (unsafe || !re) return `schema pattern ${JSON.stringify(pattern)} cannot be enforced (${unsafe})`;
  if (value.length > MAX_PATTERN_INPUT_LENGTH) {
    return `length ${value.length} is more than the ${MAX_PATTERN_INPUT_LENGTH} characters checked against pattern ${pattern}`;
  }
  if (re.test(value)) return undefined;
  return quoteValue ? `value ${JSON.stringify(value)} does not match pattern ${pattern}` : `value does not match pattern ${pattern}`;
}
