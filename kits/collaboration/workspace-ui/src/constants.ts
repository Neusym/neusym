import type { KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const WORKSPACE_UI_KIT: KitManifest = kitJson as KitManifest;

export const ACTIVITY_COLLECTION = 'ui_task_activity' as const;
export const DEFAULT_TREE_MAX_DEPTH = 4;
export const LIMIT_TREE_MAX_DEPTH = 8;
export const DEFAULT_TREE_MAX_NODES = 200;
export const LIMIT_TREE_MAX_NODES = 1_000;
export const TREE_NODE_ENRICH_LIMIT = 100;
