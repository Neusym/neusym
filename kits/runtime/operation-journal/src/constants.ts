import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const OPERATION_JOURNAL_KIT: KitManifest = kitJson as KitManifest;

export const OPERATIONS_COLLECTION = 'operations' as const;
export const OPERATION_SIGNAL_KIND = 'operation' as const;

export const ACTION_OUTPUT_ENVELOPE_KEYS: ReadonlySet<string> = new Set(['data', 'untrusted', 'fetchedAtMs', 'wait']);
/** A write refused under `requireBusinessOpKeyOnWrite`: it carries no caller or business operation key. */
export const CODE_BUSINESS_OP_KEY_REQUIRED = 'BUSINESS_OP_KEY_REQUIRED' as const;
/**
 * An `execute` or `commit` call refused in `shadow` or `simulation` mode: no gate stage before the
 * journal answered it (an eval replay's recording, a simulation dry run), so it would reach the live
 * tool. Nothing is journaled for it. The same code string as the releases@1 and evals@1 shadow gates
 * and tool-gateway's own refusal.
 */
export const CODE_SHADOW_SIDE_EFFECT_BLOCKED = 'SHADOW_SIDE_EFFECT_BLOCKED' as const;
