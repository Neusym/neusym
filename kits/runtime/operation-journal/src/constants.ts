import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const OPERATION_JOURNAL_KIT: KitManifest = kitJson as KitManifest;

export const OPERATIONS_COLLECTION = 'operations' as const;
export const OPERATION_SIGNAL_KIND = 'operation' as const;

export const ACTION_OUTPUT_ENVELOPE_KEYS: ReadonlySet<string> = new Set(['data', 'untrusted', 'fetchedAtMs', 'wait']);
