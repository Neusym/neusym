export const LOCKS_COLLECTION = 'blackboard_locks';
export const LEASES_COLLECTION = 'blackboard_leases';
export const CONTRACTS_COLLECTION = 'blackboard_contracts';
export const NOTES_COLLECTION = 'blackboard_notes';
export const WAIT_EDGES_COLLECTION = 'blackboard_wait_edges';
/**
 * Source of a live-sync item for a contract the system froze from clean context: one of
 * `TRUSTED_CONTEXT_SOURCES`, so the context filters keep it trusted (every other item is untrusted).
 */
export const TRUSTED_CONTRACT_SOURCE = 'policy';
export const WAIT_EDGE_TTL_MS = 60_000;
/** Page size for reading one run's own lease or wait-edge rows. */
export const RUN_ROWS_PAGE = 256;
/** How many runs one deadlock search visits at most (each costs one `by_waiter` read). */
export const MAX_CYCLE_SEARCH_RUNS = 1_024;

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
