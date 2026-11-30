import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const BUDGET_KIT: KitManifest = kitJson as KitManifest;

export const KILL_SWITCH_DOC_ID = '__kill_switch__';
/** How long a counted model call is remembered, so a repeat (or its event) is not counted twice. */
export const USAGE_DEDUPE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Ledger updates are optimistic: a concurrent writer causes a re-read and retry, this many times. */
export const MAX_LEDGER_WRITE_ATTEMPTS = 24;
