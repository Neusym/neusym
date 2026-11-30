import type { ModelEngine, ModelRequest } from '@neusym/contract-model';
import type { RuntimeContext } from '@neusym/sdk';

/**
 * ASCII characters counted as one input token. Tokenizers average about 4 characters a token on
 * English text and 3 to 3.5 on JSON and code, so 3 over-counts both: a budget that reserves the
 * estimate reserves at least what a typical call reads (§7 #13). Dense strings (ids, hashes,
 * base64) can run below 3; the harness corrects for that with what earlier calls actually read.
 */
export const ESTIMATE_ASCII_CHARS_PER_TOKEN = 3;
/** Tokens a chat format adds around each message (role markers, separators). */
const MESSAGE_OVERHEAD_TOKENS = 4;
/** Tokens a provider adds around each tool spec it renders into the prompt. */
const TOOL_OVERHEAD_TOKENS = 8;
/** Tokens that open the reply. */
const REPLY_PRIMING_TOKENS = 3;

/**
 * Tokens for `text`: ASCII at `ESTIMATE_ASCII_CHARS_PER_TOKEN` characters each, and every other
 * UTF-16 unit as a whole token, since CJK and other scripts run close to a token a character.
 */
function textTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 0x80) ascii++;
    else other++;
  }
  return Math.ceil(ascii / ESTIMATE_ASCII_CHARS_PER_TOKEN) + other;
}

/**
 * A conservative count of the input tokens a model request reads: its messages (with their tool
 * calls), its tool specs and its response schema. Deterministic, so the same request always gets
 * the same estimate.
 */
export function estimateInputTokens(request: Pick<ModelRequest, 'messages' | 'tools' | 'responseSchema'>): number {
  let tokens = REPLY_PRIMING_TOKENS;
  for (const m of request.messages) {
    tokens += MESSAGE_OVERHEAD_TOKENS + textTokens(m.role) + textTokens(m.content ?? '');
    if (m.name !== undefined) tokens += textTokens(m.name);
    if (m.toolCallId !== undefined) tokens += textTokens(m.toolCallId);
    for (const part of m.parts ?? []) {
      if (part.type === 'text') {
        // Avoid double-counting when a single text part duplicates `m.content`.
        if (part.text !== m.content) tokens += textTokens(part.text);
      } else if (part.type === 'blob') {
        const bytes = typeof part.sizeBytes === 'number' && part.sizeBytes > 0 ? part.sizeBytes : 4096;
        tokens += Math.max(256, Math.ceil(bytes / 1024) * 64);
      } else if (part.type === 'file') {
        const bytes =
          typeof part.data === 'string' ? Math.ceil((part.data.length * 3) / 4) : part.data.byteLength;
        tokens += Math.max(256, Math.ceil(bytes / 1024) * 64);
      }
    }
    for (const tc of m.toolCalls ?? []) {
      tokens += textTokens(tc.id) + textTokens(tc.toolName) + textTokens(JSON.stringify(tc.args ?? {}));
    }
  }
  for (const t of request.tools ?? []) {
    tokens += TOOL_OVERHEAD_TOKENS + textTokens(t.name) + textTokens(t.description) + textTokens(JSON.stringify(t.inputSchema ?? {}));
  }
  if (request.responseSchema !== undefined) tokens += textTokens(JSON.stringify(request.responseSchema));
  return tokens;
}

/**
 * Resolves input token count via `model.countTokens(request, ctx)` when supported by the engine,
 * falling back to deterministic `estimateInputTokens(request)`.
 */
export async function resolveInputTokenEstimate(
  model: ModelEngine,
  ctx: RuntimeContext,
  request: Pick<ModelRequest, 'model' | 'messages' | 'tools' | 'responseSchema'>
): Promise<number> {
  if (typeof model.countTokens === 'function') {
    try {
      const exact = await model.countTokens(request, ctx);
      if (typeof exact === 'number' && Number.isFinite(exact) && exact > 0) {
        return Math.ceil(exact);
      }
    } catch {
      // Fall back to deterministic local estimator when tokenizer hook fails.
    }
  }
  return estimateInputTokens(request);
}
