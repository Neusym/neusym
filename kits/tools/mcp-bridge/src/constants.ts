import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const MCP_BRIDGE_KIT: KitManifest = kitJson as KitManifest;

export const CODE_MCP_DECLASSIFY_EXTRACT_FAILED = 'MCP_DECLASSIFY_EXTRACT_FAILED' as const;

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const MAX_ERROR_SUMMARY_CHARS = 500;
/**
 * At most this many verified schema pins are cached (`schemaPinCacheMs`), one per tenant, server, tool
 * and pinned hash. Past it the oldest goes first: its next call lists the server's tools again.
 */
export const MAX_VERIFIED_PINS = 10_000;
