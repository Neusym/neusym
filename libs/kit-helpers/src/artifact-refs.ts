import type { AgentDefRecord, HarnessArtifactKind, HarnessArtifactRef } from '@neusym/contract-executor';
import type { ContextItem } from '@neusym/sdk';

const VALID_ARTIFACT_KINDS: ReadonlySet<string> = new Set<HarnessArtifactKind>([
  'agent_def',
  'prompt_note',
  'skill',
  'constraint_set',
  'rule_table',
  'model_route',
  'memory',
  'working_state',
]);

function isArtifactKind(value: unknown): value is HarnessArtifactKind {
  return typeof value === 'string' && VALID_ARTIFACT_KINDS.has(value);
}

function finiteVersion(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Composes immutable `baseInstructions` ahead of mutable supplemental `instructions` so every
 * executor renders and hashes an agent definition identically.
 */
export function composeAgentInstructions(
  def: Pick<AgentDefRecord, 'baseInstructions' | 'instructions'> | undefined
): string {
  if (!def) return '';
  const base = def.baseInstructions ?? '';
  const supplemental = def.instructions ?? '';
  if (base.length === 0) return supplemental;
  if (supplemental.length === 0) return base;
  return `${base}\n\n${supplemental}`;
}

/**
 * Extracts per-step harness artifact references from `ContextItem.meta`, supporting both singular
 * (`{ artifactKind, artifactId, artifactVersion? }`) and plural (`{ artifactRefs: [...] }`)
 * annotations (for collectors that merge several versioned artifacts into one item).
 */
export function extractHarnessArtifactRefs(
  items: readonly ContextItem[],
  step: number
): HarnessArtifactRef[] {
  const out: HarnessArtifactRef[] = [];
  for (const item of items) {
    const meta = item.meta;
    if (!meta || typeof meta !== 'object') continue;
    const untrusted = item.tainted === true;
    const plural = meta.artifactRefs;
    if (Array.isArray(plural)) {
      for (const entry of plural) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        if (!isArtifactKind(rec.kind) || typeof rec.id !== 'string' || rec.id.length === 0) continue;
        const version = finiteVersion(rec.version);
        out.push({
          kind: rec.kind,
          id: rec.id,
          ...(version !== undefined ? { version } : {}),
          step,
          untrusted,
        });
      }
    }
    if (isArtifactKind(meta.artifactKind) && typeof meta.artifactId === 'string' && meta.artifactId.length > 0) {
      const version = finiteVersion(meta.artifactVersion);
      out.push({
        kind: meta.artifactKind,
        id: meta.artifactId,
        ...(version !== undefined ? { version } : {}),
        step,
        untrusted,
      });
    }
  }
  return out;
}

const refKey = (ref: HarnessArtifactRef): string =>
  `${ref.step}:${ref.kind}:${ref.id}:${ref.version ?? ''}:${ref.untrusted ? '1' : '0'}`;

/** Appends new artifact refs to an existing list while deduplicating identical `(step, kind, id, version, untrusted)` tuples. */
export function mergeHarnessArtifactRefs(
  existing: readonly HarnessArtifactRef[],
  added: readonly HarnessArtifactRef[],
  maxEntries = 256
): HarnessArtifactRef[] {
  if (added.length === 0) return [...existing];
  const seen = new Set(existing.map(refKey));
  const merged = [...existing];
  for (const ref of added) {
    if (merged.length >= maxEntries) break;
    const key = refKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ref);
  }
  return merged;
}
