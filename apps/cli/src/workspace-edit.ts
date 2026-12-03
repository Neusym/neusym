import { readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { locateWorkspaceConfigFile, parsePackageSpec, parseYaml, readConfigFile } from '@neusym/loader';
import { stableJson, type WorkspaceConfig } from '@neusym/sdk';

// `neusym kit add` edits the workspace file a person wrote. A JSON file is rewritten whole; a YAML
// file is edited where it lists the kits (and the isolation), so its comments and layout stay, and
// the result is parsed again: an edit that would not read back as intended is refused, never written.

/** A kit to add: its spec, and its kit id when it runs in a worker isolate. */
export interface KitAddition {
  readonly spec: string;
  readonly isolateKitId?: string;
}

/**
 * The workspace with the kit in its kits: in place of a spec of the same package (one package is
 * listed once), else at the end; and, given its id, run in a worker isolate.
 */
export function withKitAdded(ws: WorkspaceConfig, addition: KitAddition): WorkspaceConfig {
  const name = parsePackageSpec(addition.spec).name;
  const at = ws.kits.findIndex((k) => parsePackageSpec(k).name === name);
  const kits = at < 0 ? [...ws.kits, addition.spec] : ws.kits.map((k, i) => (i === at ? addition.spec : k));
  return {
    ...ws,
    kits,
    ...(addition.isolateKitId !== undefined ? { isolation: { ...(ws.isolation ?? {}), [addition.isolateKitId]: 'worker' } } : {}),
  };
}

/**
 * Adds the kit to the workspace file of `workspaceDir` (`workspace.json`, `.yaml` or `.yml`) and
 * returns the file and the workspace as it now reads.
 */
export function addKitToWorkspaceFile(workspaceDir: string, addition: KitAddition): { file: string; workspace: WorkspaceConfig } {
  const file = locateWorkspaceConfigFile(workspaceDir);
  const ws = readConfigFile<WorkspaceConfig>(file);
  const next = withKitAdded(ws, addition);
  const ext = extname(file).toLowerCase();
  if (ext !== '.yaml' && ext !== '.yml') {
    writeFileSync(file, JSON.stringify(next, null, 2) + '\n', 'utf8');
    return { file, workspace: next };
  }
  const text = readFileSync(file, 'utf8');
  const edited = editWorkspaceYaml(text, next, addition);
  let reread: unknown;
  try {
    reread = edited === undefined ? undefined : parseYaml(edited, file);
  } catch {
    reread = undefined;
  }
  if (edited === undefined || stableJson(reread) !== stableJson(next)) {
    throw new Error(
      `${file} could not be edited in place without changing more than the kits; add "${addition.spec}" to its kits` +
        (addition.isolateKitId !== undefined ? ` and \`${addition.isolateKitId}: worker\` under isolation` : '') +
        ' by hand.'
    );
  }
  writeFileSync(file, edited, 'utf8');
  return { file, workspace: next };
}

const TOP_LEVEL_KEY = /^([A-Za-z_][\w-]*)\s*:(.*)$/;

/** A line that belongs to no key: blank, or only a comment. */
function isFiller(line: string): boolean {
  const t = line.trim();
  return t === '' || t.startsWith('#');
}

/** The comment that ends a value, with the spaces before it (`  # note`), or ''. */
function trailingComment(rest: string): string {
  const m = /\s+#.*$/.exec(rest);
  return m ? m[0] : '';
}

/**
 * The lines of a top-level key's block: from the line after the key to the last line that belongs to
 * it (indented, or a `- ` item at column 0), leaving out trailing blank and comment lines.
 */
function blockOf(lines: readonly string[], keyLine: number): { first: number; last: number } {
  let last = keyLine;
  for (let i = keyLine + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (isFiller(line)) continue;
    if (/^\s/.test(line) || /^-(\s|$)/.test(line)) last = i;
    else break;
  }
  return { first: keyLine + 1, last };
}

function editWorkspaceYaml(text: string, next: WorkspaceConfig, addition: KitAddition): string | undefined {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const findKey = (key: string): number => lines.findIndex((l) => TOP_LEVEL_KEY.exec(l)?.[1] === key);

  // kits
  const kitsLine = findKey('kits');
  if (kitsLine < 0) return undefined;
  const kitsRest = TOP_LEVEL_KEY.exec(lines[kitsLine]!)![2]!;
  if (kitsRest.trim().startsWith('[')) {
    // A flow list: written again from the kits, with its comment.
    lines[kitsLine] = `kits: [${next.kits.map((k) => JSON.stringify(k)).join(', ')}]${trailingComment(kitsRest)}`;
  } else if (!isFiller(kitsRest)) {
    return undefined;
  } else {
    const { first, last } = blockOf(lines, kitsLine);
    const name = parsePackageSpec(addition.spec).name;
    let replaced = false;
    let indent: string | undefined;
    for (let i = first; i <= last; i++) {
      const item = /^(\s*)-\s+(.*)$/.exec(lines[i]!);
      if (!item) continue;
      indent ??= item[1]!;
      const comment = trailingComment(item[2]!);
      const value = item[2]!.slice(0, item[2]!.length - comment.length).trim().replace(/^(['"])(.*)\1$/, '$2');
      if (parsePackageSpec(value).name === name) {
        lines[i] = `${item[1]}- ${JSON.stringify(addition.spec)}${comment}`;
        replaced = true;
        break;
      }
    }
    if (!replaced) lines.splice(last + 1, 0, `${indent ?? '  '}- ${JSON.stringify(addition.spec)}`);
  }

  // isolation
  if (addition.isolateKitId !== undefined) {
    const id = addition.isolateKitId;
    const isoLine = findKey('isolation');
    if (isoLine < 0) {
      while (lines.length > 0 && lines.at(-1) === '') lines.pop();
      lines.push('', 'isolation:', `  ${id}: worker`, '');
    } else {
      const isoRest = TOP_LEVEL_KEY.exec(lines[isoLine]!)![2]!;
      if (isoRest.trim().startsWith('{')) {
        const entries = Object.entries(next.isolation ?? {}).map(([k, v]) => `${k}: ${v}`);
        lines[isoLine] = `isolation: { ${entries.join(', ')} }${trailingComment(isoRest)}`;
      } else if (!isFiller(isoRest)) {
        return undefined;
      } else {
        const { first, last } = blockOf(lines, isoLine);
        let indent: string | undefined;
        let replaced = false;
        for (let i = first; i <= last; i++) {
          const entry = /^(\s+)(['"]?)([\w-]+)\2\s*:(.*)$/.exec(lines[i]!);
          if (!entry) continue;
          indent ??= entry[1]!;
          if (entry[3] === id) {
            lines[i] = `${entry[1]}${id}: worker${trailingComment(entry[4]!)}`;
            replaced = true;
          }
        }
        if (!replaced) lines.splice(last + 1, 0, `${indent ?? '  '}${id}: worker`);
      }
    }
  }
  return lines.join(eol);
}
