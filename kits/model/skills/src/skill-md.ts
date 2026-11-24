import type { SkillPackageConfig } from './index.js';

const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Validates a skill package definition (from config or parsed `SKILL.md`), returning any structural
 * errors. Empty array means the skill package is valid.
 */
export function validateSkillPackage(pkg: SkillPackageConfig): readonly string[] {
  const errors: string[] = [];
  if (typeof pkg.id !== 'string' || !SKILL_ID_PATTERN.test(pkg.id)) {
    errors.push(`Skill id "${String(pkg.id)}" must match ${SKILL_ID_PATTERN.source}.`);
  }
  if (typeof pkg.workKind !== 'string' || pkg.workKind.trim().length === 0) {
    errors.push(`Skill "${pkg.id}" must declare a non-empty workKind.`);
  }
  if (typeof pkg.title !== 'string' || pkg.title.trim().length === 0) {
    errors.push(`Skill "${pkg.id}" must declare a non-empty title.`);
  }
  if (typeof pkg.instructions !== 'string' || pkg.instructions.trim().length === 0) {
    errors.push(`Skill "${pkg.id}" must contain non-empty instructions.`);
  }
  if (pkg.triggers !== undefined) {
    if (!Array.isArray(pkg.triggers) || pkg.triggers.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
      errors.push(`Skill "${pkg.id}" triggers must be an array of non-empty strings.`);
    }
  }
  if (pkg.script !== undefined) {
    if (typeof pkg.script.command !== 'string' || pkg.script.command.trim().length === 0) {
      errors.push(`Skill "${pkg.id}" script.command must be a non-empty string.`);
    }
  }
  return errors;
}

function stripQuotes(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function parseListValue(raw: string): string[] {
  const trimmed = raw.trim();
  const inner =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1).trim() : trimmed;
  if (inner.length === 0) return [];
  return inner
    .split(',')
    .map((part) => stripQuotes(part))
    .filter((part) => part.length > 0);
}

/**
 * Parses a portable `SKILL.md` document (YAML frontmatter delimited by `---` followed by Markdown
 * playbook instructions) into a validated `SkillPackageConfig`.
 */
export function parseSkillMarkdown(markdown: string): SkillPackageConfig {
  const normalized = markdown.replace(/\r\n/g, '\n').trim();
  if (!normalized.startsWith('---\n')) {
    throw new Error('SKILL.md must begin with YAML frontmatter ("---").');
  }
  const closingIdx = normalized.indexOf('\n---\n', 4);
  if (closingIdx < 0) {
    throw new Error('SKILL.md is missing closing YAML frontmatter delimiter ("---").');
  }

  const headerLines = normalized.slice(4, closingIdx).split('\n');
  const instructions = normalized.slice(closingIdx + 5).trim();
  const fields: Record<string, string> = {};
  const listFields: Record<string, string[]> = {};
  let activeListKey: string | undefined;

  for (const line of headerLines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    if (activeListKey !== undefined && trimmed.startsWith('-')) {
      const item = stripQuotes(trimmed.slice(1));
      if (item.length > 0) listFields[activeListKey]!.push(item);
      continue;
    }
    activeListKey = undefined;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) {
      throw new Error(`Invalid frontmatter line in SKILL.md: "${trimmed}".`);
    }
    const key = trimmed.slice(0, colon).trim();
    const rawVal = trimmed.slice(colon + 1).trim();
    if (rawVal.length === 0) {
      listFields[key] = [];
      activeListKey = key;
    } else {
      fields[key] = stripQuotes(rawVal);
    }
  }

  const triggers =
    listFields.triggers !== undefined
      ? listFields.triggers
      : fields.triggers !== undefined
        ? parseListValue(fields.triggers)
        : undefined;
  const scriptCommand = fields.command;
  const scriptArgs =
    listFields.args !== undefined
      ? listFields.args
      : fields.args !== undefined
        ? parseListValue(fields.args)
        : undefined;

  const pkg: SkillPackageConfig = {
    id: fields.id ?? '',
    workKind: fields.workKind ?? fields.work_kind ?? 'general',
    title: fields.title ?? fields.name ?? fields.id ?? '',
    instructions,
    ...(triggers && triggers.length > 0 ? { triggers } : {}),
    ...(scriptCommand && scriptCommand.length > 0
      ? { script: { command: scriptCommand, ...(scriptArgs && scriptArgs.length > 0 ? { args: scriptArgs } : {}) } }
      : {}),
  };

  const errors = validateSkillPackage(pkg);
  if (errors.length > 0) {
    throw new Error(`Invalid SKILL.md: ${errors.join(' ')}`);
  }
  return pkg;
}

/**
 * Checks whether a skill package should be activated for `queryText`.
 * Skills without `triggers` (or when no `queryText` is provided) are always active; skills with
 * `triggers` match when at least one trigger keyword/phrase appears case-insensitively.
 */
export function matchesSkillTriggers(pkg: SkillPackageConfig, queryText?: string): boolean {
  if (!pkg.triggers || pkg.triggers.length === 0 || queryText === undefined || queryText.trim().length === 0) {
    return true;
  }
  const lower = queryText.toLowerCase();
  return pkg.triggers.some((trigger) => lower.includes(trigger.toLowerCase()));
}
