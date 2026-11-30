import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SANDBOX_KIT: KitManifest = kitJson as KitManifest;

export const SANDBOX_VERIFY_ARCHIVE_TOOL = 'sandbox.verify_archive' as const;
export const SANDBOX_INTEGRATE_ARCHIVES_TOOL = 'sandbox.integrate_archives' as const;
export const CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED = 'SANDBOX_VERIFY_COMMAND_NOT_ALLOWED' as const;
export const CODE_ARCHIVE_ARTIFACT_NOT_FOUND = 'ARCHIVE_ARTIFACT_NOT_FOUND' as const;
export const CODE_INVALID_ARCHIVE_ARTIFACT = 'INVALID_ARCHIVE_ARTIFACT' as const;
export const TREE_DELTA_CONTENT_TYPE = 'application/vnd.neusym.tree-delta+json';
export const MERGE_CONFLICT_CONTENT_TYPE = 'application/vnd.neusym.merge-conflict+json';
