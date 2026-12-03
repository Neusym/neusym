import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const TOOL_GATEWAY_KIT: KitManifest = kitJson as KitManifest;

/** The span around one tool invocation (validation, authorization, execution, data contract). */
export const TOOL_CALL_SPAN = 'tool.call';

export const TOOL_EFFECTS: ReadonlySet<string> = new Set(['read', 'draft', 'execute', 'commit']);

