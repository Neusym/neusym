import type { ModelMessage } from '@nsym/contract-model';

/** Default maximum length of a previously-seen tool message before it is compacted in outbound prompts. */
export const DEFAULT_MAX_SEEN_TOOL_CHARS = 4_000;

/**
 * Compacts one oversized tool result into a JSON-valid summary preserving its opening preview and
 * original size. Never modifies short results.
 */
export function compactToolContent(content: string, maxChars: number): string {
  if (maxChars <= 0 || content.length <= maxChars) return content;
  // Reserve room for the JSON wrapper so the compacted message stays bounded near `maxChars`.
  const wrapperOverhead = 72;
  const previewLen = Math.max(64, maxChars - wrapperOverhead);
  const preview = content.slice(0, previewLen);
  return JSON.stringify({
    _trimmed: true,
    originalChars: content.length,
    preview,
  });
}

/**
 * Trims `role: 'tool'` messages that the model has *already read* in an earlier turn (any tool
 * message appearing before the latest `assistant` message), while leaving the most recent turn's
 * fresh tool results completely intact.
 *
 * Pure and non-mutating: checkpoints and recorded observations keep the full content, while
 * subsequent outbound model requests avoid re-sending large previously-seen tool payloads.
 */
export function trimSeenToolMessages(
  messages: readonly ModelMessage[],
  maxSeenToolChars: number
): readonly ModelMessage[] {
  if (maxSeenToolChars <= 0 || messages.length === 0) return messages;

  let lastAssistantIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'assistant') {
      lastAssistantIndex = i;
      break;
    }
  }
  if (lastAssistantIndex <= 0) return messages;

  let changed = false;
  const next = messages.map((msg, index): ModelMessage => {
    if (index >= lastAssistantIndex || msg.role !== 'tool' || msg.content.length <= maxSeenToolChars) {
      return msg;
    }
    changed = true;
    return {
      ...msg,
      content: compactToolContent(msg.content, maxSeenToolChars),
    };
  });

  return changed ? next : messages;
}
