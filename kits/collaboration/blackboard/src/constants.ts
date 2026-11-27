export const LOCKS_COLLECTION = 'blackboard_locks';
export const LEASES_COLLECTION = 'blackboard_leases';
export const CONTRACTS_COLLECTION = 'blackboard_contracts';
export const NOTES_COLLECTION = 'blackboard_notes';

export const MIN_LEASE_TTL_MS = 1_000;
export const DEFAULT_MAX_LEASE_TTL_MS = 1_800_000;
export const DEFAULT_LEASE_TTL_MS = 300_000;
export const MAX_LEASES_PER_SCOPE = 256;
export const MAX_PATHS_PER_LEASE = 64;
export const MAX_NOTES_PER_SCOPE = 256;
export const MAX_NOTE_BYTES = 16_384;
export const MAX_CONTRACT_BYTES = 32_768;
export const DEFAULT_MAX_CAS_RETRIES = 32;
export const DEFAULT_LIST_LIMIT = 200;
export const MAX_LIST_LIMIT = 1_000;
export const VALID_NOTE_KINDS: ReadonlySet<string> = new Set(['symbol_map', 'constraint', 'interface_spec', 'discovery']);
