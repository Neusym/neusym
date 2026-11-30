import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const HARNESS_KIT: KitManifest = kitJson as KitManifest;

/** Span names this kit opens. */
export const STEP_SPAN = 'agent.step';
export const MODEL_CALL_SPAN = 'model.call';
/** This kit's collection of run manifests (one document per run, keyed by run id). */
export const RUN_MANIFESTS = 'run_manifests';
/** This kit's collection of versioned agent definitions and active pointers. */
export const AGENT_DEFS = 'agent_defs';
export const AGENT_DEF_NAME = /^[A-Za-z0-9._-]{1,64}$/;
export const MAX_CAS_ATTEMPTS = 5;
export const DEFAULT_AGENT_DEF_NAME = 'default';
export const ACTIVE_DEFAULT_DOC_ID = '__active__';

/** Longest model failure message kept on the `model.called` event. */
export const MAX_ERROR_MESSAGE_CHARS = 300;

/**
 * `haltCode` of a run whose step was refused with `TOKENS_RESERVED` (other runs' calls held the
 * tokens or cost its call needed) more than `maxTokenRequeues` times in a row: it is halted instead
 * of being requeued again.
 */
export const HALT_REQUEUE_LIMIT_EXCEEDED = 'REQUEUE_LIMIT_EXCEEDED';

/** Marks the resume state this kit keeps in `RunCheckpoint.executorState`. */
export const STATE_FORMAT = 'harness/1';
