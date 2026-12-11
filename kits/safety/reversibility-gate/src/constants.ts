import type { UndoTier } from '@neusym/contract-reversibility';
import type { ActionEffectKind, KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const REVERSIBILITY_GATE_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'reversibility_policies' as const;
export const MAX_CAS_ATTEMPTS = 6;
export const POLICY_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** A tool name, or `prefix.*` for every tool in a namespace (`appliesToTools`). */
export const TOOL_PATTERN_RE = /^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*(?:\.\*)?)$/;
export const TREE_DELTA_CONTENT_TYPE = 'application/vnd.neusym.tree-delta+json';
export const MAX_EVIDENCE_JSON_BYTES = 262_144;
/** Most evidence artifacts one call may name for an `archive`-scoped policy; any beyond are not read. */
export const MAX_NAMED_EVIDENCE = 16;

export const DEFAULT_TIER_BY_EFFECT: Readonly<Record<ActionEffectKind, UndoTier>> = {
  read: 'one_click',
  draft: 'one_click',
  execute: 'one_click',
  commit: 'no_undo',
};
