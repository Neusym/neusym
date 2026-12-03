import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const TOOL_GATEWAY_KIT: KitManifest = kitJson as KitManifest;

/** The span around one tool invocation (validation, authorization, execution, data contract). */
export const TOOL_CALL_SPAN = 'tool.call';

export const TOOL_EFFECTS: ReadonlySet<string> = new Set(['read', 'draft', 'execute', 'commit']);

/**
 * A `draft`, `execute` or `commit` call refused in `shadow` or `simulation` mode because no
 * `action.execute` gate stage answered it (an eval replay's recording, a simulation dry run): outside
 * live work only a `read` reaches the live tool. The same code string as the releases@1 and evals@1
 * shadow gates (`CODE_SHADOW_SIDE_EFFECT_BLOCKED`), so the refusal reads the same whichever stage
 * stops the call.
 */
export const CODE_SHADOW_SIDE_EFFECT_BLOCKED = 'SHADOW_SIDE_EFFECT_BLOCKED' as const;
