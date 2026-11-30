import type { ModelMessage } from '@neusym/contract-model';
import { compactMessagesForBudget, type ContextCompactionOptions } from './trim.js';

/** Instruction appended when `synthesizeOnMaxSteps` triggers a final tools-off synthesis pass. */
export const MAX_STEPS_SYNTHESIS_NOTE =
  'You have reached the step limit for this run and cannot call any more tools. ' +
  'Answer now using only what you already gathered; state plainly what is missing or what failed.';

/**
 * Builds the outbound message list for the final tools-off synthesis call when `maxSteps` is hit.
 * Compacts previously-seen oversized tool outputs (and folds older turns if a token budget is set)
 * and appends the synthesis instruction as a user turn (never altering system instructions or
 * mutating the checkpoint conversation).
 */
export function buildSynthesisMessages(
  messages: readonly ModelMessage[],
  maxSeenToolChars: number,
  compaction?: Omit<ContextCompactionOptions, 'maxSeenToolChars'>
): readonly ModelMessage[] {
  const compacted = compactMessagesForBudget(messages, {
    maxSeenToolChars,
    ...(compaction ?? {}),
  });
  return [
    ...compacted,
    {
      role: 'user',
      content: MAX_STEPS_SYNTHESIS_NOTE,
    },
  ];
}
