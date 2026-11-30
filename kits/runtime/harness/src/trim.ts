import type { ModelMessage } from '@neusym/contract-model';
import { estimateInputTokens } from './estimate.js';

/** Default maximum length of a previously-seen tool message before it is compacted in outbound prompts. */
export const DEFAULT_MAX_SEEN_TOOL_CHARS = 4_000;
/** Default number of recent assistant+tool turns kept un-folded during token-budget compaction. */
export const DEFAULT_KEEP_RECENT_TURNS = 2;

export interface ContextCompactionOptions {
  readonly maxSeenToolChars: number;
  /** Maximum estimated token budget for outbound messages (0 or undefined disables budget folding). */
  readonly maxContextTokens?: number;
  /** Number of most recent assistant turns (and their tool answers) preserved intact. Default 2. */
  readonly keepRecentTurns?: number;
  /** Optional custom token estimator (defaults to `estimateInputTokens({ messages })`). */
  readonly estimateTokens?: (messages: readonly ModelMessage[]) => number;
}

function summarizeJsonObject(obj: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const key of ['status', 'code', 'untrusted', 'declassified', 'reason']) {
    if (Object.hasOwn(obj, key) && obj[key] !== undefined) {
      const val = obj[key];
      if (typeof val === 'string') {
        summary[key] = val.length > 120 ? `${val.slice(0, 120)}...` : val;
      } else if (typeof val === 'boolean' || typeof val === 'number' || val === null) {
        summary[key] = val;
      }
    }
  }
  const data = obj.data;
  if (data !== null && typeof data === 'object') {
    if (Array.isArray(data)) {
      summary.dataItems = data.length;
    } else {
      const dataSummary: Record<string, unknown> = {};
      let added = 0;
      for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
        if (added >= 6) break;
        if (typeof v === 'boolean' || typeof v === 'number' || v === null) {
          dataSummary[k] = v;
          added++;
        } else if (typeof v === 'string' && v.length <= 64) {
          dataSummary[k] = v;
          added++;
        } else if (Array.isArray(v)) {
          dataSummary[k] = `[array:${v.length}]`;
          added++;
        }
      }
      if (Object.keys(dataSummary).length > 0) summary.dataSummary = dataSummary;
    }
  }
  return summary;
}

/**
 * Compacts one oversized tool result into a JSON-valid summary preserving structured status/fields
 * (when JSON), opening preview, and original size. Never modifies short results.
 */
export function compactToolContent(content: string, maxChars: number): string {
  if (maxChars <= 0 || content.length <= maxChars) return content;

  let structuredSummary: Record<string, unknown> | undefined;
  if (content.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(content);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const s = summarizeJsonObject(parsed as Record<string, unknown>);
        if (Object.keys(s).length > 0) structuredSummary = s;
      }
    } catch {
      // Non-JSON tool output: fall back to preview-only wrapper.
    }
  }

  const summaryOverhead = structuredSummary ? JSON.stringify(structuredSummary).length + 16 : 0;
  const wrapperOverhead = 72 + summaryOverhead;
  const previewLen = Math.max(64, maxChars - wrapperOverhead);
  const preview = content.slice(0, previewLen);
  return JSON.stringify({
    _trimmed: true,
    originalChars: content.length,
    ...(structuredSummary !== undefined ? { summary: structuredSummary } : {}),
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

function summarizeFoldedTurn(msgs: readonly ModelMessage[], turnIndex: number): string {
  const parts: string[] = [];
  for (const m of msgs) {
    if (m.role === 'assistant') {
      const toolNames = (m.toolCalls ?? []).map((tc) => tc.toolName || 'tool');
      const snippet = m.content.trim().slice(0, 120);
      if (toolNames.length > 0) {
        parts.push(`called [${toolNames.join(', ')}]${snippet ? ` ("${snippet}")` : ''}`);
      } else if (snippet) {
        parts.push(`assistant: "${snippet}"`);
      }
    } else if (m.role === 'tool') {
      let statusNote = '';
      if (m.content.startsWith('{')) {
        try {
          const parsed = JSON.parse(m.content) as Record<string, unknown>;
          const s = typeof parsed.status === 'string' ? parsed.status : undefined;
          const c = typeof parsed.code === 'string' ? parsed.code : undefined;
          const sum = parsed.summary as Record<string, unknown> | undefined;
          const status = s ?? (typeof sum?.status === 'string' ? sum.status : undefined);
          const code = c ?? (typeof sum?.code === 'string' ? sum.code : undefined);
          if (status) statusNote = code ? `${status}/${code}` : status;
        } catch {
          // ignore
        }
      }
      const snippet = m.content.slice(0, 80).replace(/\s+/g, ' ');
      parts.push(`tool ${m.name ?? m.toolCallId ?? 'result'}: ${statusNote || snippet}`);
    } else if (m.role === 'user') {
      parts.push(`user: "${m.content.trim().slice(0, 100)}"`);
    }
  }
  return `- Turn ${turnIndex + 1}: ${parts.join('; ')}`;
}

/**
 * Deterministic token-budget-aware context compaction:
 * 1. Applies `trimSeenToolMessages` to oversized previously-seen tool outputs.
 * 2. When `maxContextTokens` is positive and the message list exceeds budget, aggressively
 *    compacts earlier tool messages, then folds older middle turns (strictly on assistant turn
 *    boundaries, never breaking assistant+tool pairs) into one compact `user` summary message.
 * 3. Always preserves leading system/initial-user prefix and the most recent turns.
 *
 * Pure and non-mutating: checkpoints and recorded observations retain full history.
 */
export function compactMessagesForBudget(
  messages: readonly ModelMessage[],
  options: ContextCompactionOptions
): readonly ModelMessage[] {
  const afterTrim = trimSeenToolMessages(messages, options.maxSeenToolChars);
  const budget = options.maxContextTokens;
  if (!budget || budget <= 0 || afterTrim.length === 0) return afterTrim;

  const measure = options.estimateTokens ?? ((msgs: readonly ModelMessage[]) => estimateInputTokens({ messages: msgs }));
  if (measure(afterTrim) <= budget) return afterTrim;

  const assistantIndices: number[] = [];
  for (let i = 0; i < afterTrim.length; i++) {
    if (afterTrim[i]!.role === 'assistant') assistantIndices.push(i);
  }
  if (assistantIndices.length === 0) return afterTrim;

  const firstAssistantIdx = assistantIndices[0]!;
  const keepTurnsRequested = Math.max(1, options.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS);

  // Pass 1: tighten all previously-seen tool outputs before the latest assistant turn.
  const tightToolCap = Math.min(options.maxSeenToolChars > 0 ? options.maxSeenToolChars : 4000, 280);
  const tightened = trimSeenToolMessages(afterTrim, tightToolCap);
  if (measure(tightened) <= budget) return tightened;

  // Pass 2: fold older middle assistant+tool turns on turn boundaries, keeping the prefix and
  // up to `keepRecentTurns` trailing turns (stepping down to 1 trailing turn if still over budget).
  const prefix = tightened.slice(0, firstAssistantIdx);
  for (let keepTurns = Math.min(keepTurnsRequested, assistantIndices.length); keepTurns >= 1; keepTurns--) {
    const tailStart = assistantIndices[assistantIndices.length - keepTurns]!;
    if (tailStart <= firstAssistantIdx) continue;

    // Partition middle messages into per-turn slices anchored at each assistant message.
    const middleAssistantIndices = assistantIndices.filter((idx) => idx >= firstAssistantIdx && idx < tailStart);
    const turnLines: string[] = [];
    for (let t = 0; t < middleAssistantIndices.length; t++) {
      const start = middleAssistantIndices[t]!;
      const end = t + 1 < middleAssistantIndices.length ? middleAssistantIndices[t + 1]! : tailStart;
      turnLines.push(summarizeFoldedTurn(tightened.slice(start, end), t));
    }

    const header = `[compacted conversation summary: ${middleAssistantIndices.length} earlier turn(s) folded to fit token budget]`;
    let summaryText = `${header}\n${turnLines.join('\n')}`;
    const tail = tightened.slice(tailStart);

    let candidate: ModelMessage[] = [...prefix, { role: 'user', content: summaryText }, ...tail];
    if (measure(candidate) <= budget) return candidate;

    // Trim the summary body if the folded digest itself pushes past budget.
    const maxSummaryChars = Math.max(header.length + 64, Math.floor(budget * 1.5));
    if (summaryText.length > maxSummaryChars) {
      summaryText = `${summaryText.slice(0, maxSummaryChars)}... [truncated]`;
      candidate = [...prefix, { role: 'user', content: summaryText }, ...tail];
      if (measure(candidate) <= budget) return candidate;
    }

    if (keepTurns === 1) {
      return candidate;
    }
  }

  return tightened;
}
