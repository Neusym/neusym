import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const HARNESS_REFINEMENT_KIT = kitJson as unknown as KitManifest;

export const NOTES_COLLECTION = 'harness_prompt_notes' as const;
export const REFINEMENTS_COLLECTION = 'harness_refinements' as const;
export const REFINE_JOB_KIND = 'harness-refinement/refine' as const;
export const PROMPT_NOTE_CONTEXT_KIND = 'prompt_note' as const;
export const PROMPT_NOTE_CONTEXT_SOURCE = 'harness-refinement' as const;
export const MAX_CAS_ATTEMPTS = 8;
export const MAX_KEY_CHARS = 64;
export const MAX_TITLE_CHARS = 160;
export const MAX_REASON_CHARS = 400;
export const MAX_EVIDENCE_RUNS = 8;
export const MAX_TRAJECTORY_EXCERPT_CHARS = 1200;
export const NOTE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
