import type { ActionEffectKind, KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const ACTION_GATE_KIT: KitManifest = kitJson as KitManifest;

export const GRANTS_COLLECTION = 'grants' as const;
export const SEALS_COLLECTION = 'standing_seals' as const;
export const DEFAULT_POLICY_VERSION = 'v1';
export const VALID_EFFECTS: ReadonlySet<ActionEffectKind> = new Set(['read', 'draft', 'execute', 'commit']);
