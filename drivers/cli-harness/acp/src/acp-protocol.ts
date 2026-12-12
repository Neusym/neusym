import { posix } from 'node:path';
import type { CliHarnessEvent } from '@neusym/contract-cli-harness';
import { assertSafeRelativePath } from '@neusym/contract-runner';

export type AcpPermissionPolicy = 'allow-workspace' | 'read-only' | 'deny-all';
export type AcpProtocolVersionPref = 'auto' | '2.0-preview' | '1.0';

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
}

/**
 * Tool kinds `read-only` allows. Not `fetch` (a web fetch or search): it sends a request the agent
 * writes to any host, which can carry out whatever the agent has read.
 */
const READ_ONLY_KINDS = new Set(['read', 'search', 'inspect', 'list', 'think']);
const PATH_KEYS = ['path', 'filePath', 'file', 'cwd', 'target', 'destination', 'dir', 'directory'] as const;

function collectCandidatePaths(params: Record<string, unknown>): string[] {
  const found: string[] = [];
  const toolCall =
    params.toolCall && typeof params.toolCall === 'object' && !Array.isArray(params.toolCall)
      ? (params.toolCall as Record<string, unknown>)
      : params;

  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc === 'object' && typeof (loc as { path?: unknown }).path === 'string') {
        found.push((loc as { path: string }).path);
      }
    }
  }
  const rawInput =
    toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
      ? (toolCall.rawInput as Record<string, unknown>)
      : undefined;
  if (rawInput) {
    for (const key of PATH_KEYS) {
      const val = rawInput[key];
      if (typeof val === 'string' && val.length > 0) {
        found.push(val);
      }
    }
  }
  if (typeof toolCall.path === 'string' && toolCall.path.length > 0) {
    found.push(toolCall.path);
  }
  return found;
}

function isWorkspaceSafePath(rawPath: string, workspaceRoot: string | undefined): boolean {
  let trimmed = rawPath.trim();
  // Agents name files by absolute path (Claude Code always does): one inside the session folder is
  // judged by its path below that folder, and one anywhere else escapes it.
  if (trimmed.startsWith('/')) {
    const root = workspaceRoot === undefined ? undefined : posix.normalize(workspaceRoot).replace(/\/+$/, '');
    if (root === undefined || root.length === 0 || !root.startsWith('/')) return false;
    const normalized = posix.normalize(trimmed);
    if (normalized === root || normalized === `${root}/`) return true;
    if (!normalized.startsWith(`${root}/`)) return false;
    trimmed = normalized.slice(root.length + 1);
  }
  if (trimmed === '.' || trimmed === './') return true;
  const normalized = trimmed.startsWith('./') ? trimmed.slice(2) : trimmed;
  try {
    assertSafeRelativePath(normalized);
    return true;
  } catch {
    return false;
  }
}

export interface PermissionEvaluationOutcome {
  readonly allowed: boolean;
  readonly reason: string;
  readonly response: Readonly<Record<string, unknown>>;
}

/**
 * Evaluates an incoming ACP `session/request_permission` without blocking for human stdin.
 * `workspaceRoot` is the session folder's absolute path as the agent sees it (the `cwd` the
 * session was opened with); without it every absolute path is refused.
 */
export function evaluateAcpPermission(
  policy: AcpPermissionPolicy,
  params: Record<string, unknown>,
  workspaceRoot?: string,
  runToolsPrefix?: string,
  deniedToolKinds?: ReadonlySet<string>
): PermissionEvaluationOutcome {
  const options: AcpPermissionOption[] = Array.isArray(params.options)
    ? (params.options as unknown[])
        .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
        .map((o) => ({
          optionId: typeof o.optionId === 'string' ? o.optionId : String(o.id ?? ''),
          ...(typeof o.name === 'string' ? { name: o.name } : {}),
          ...(typeof o.kind === 'string' ? { kind: o.kind } : {}),
        }))
        .filter((o) => o.optionId.length > 0)
    : [];

  const allowOption =
    options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ??
    options.find((o) => /allow|approve/i.test(o.optionId));
  const rejectOption =
    options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always') ??
    options.find((o) => /reject|deny/i.test(o.optionId));

  const rejectResponse = (reason: string): PermissionEvaluationOutcome => ({
    allowed: false,
    reason,
    response: rejectOption
      ? { outcome: { outcome: 'selected', optionId: rejectOption.optionId } }
      : { outcome: { outcome: 'cancelled' } },
  });

  const allowResponse = (reason: string): PermissionEvaluationOutcome => ({
    allowed: true,
    reason,
    response: allowOption
      ? { outcome: { outcome: 'selected', optionId: allowOption.optionId } }
      : { outcome: { outcome: 'selected', optionId: 'allow_once' } },
  });

  if (policy === 'deny-all') {
    return rejectResponse('Permission policy is deny-all.');
  }

  // A call to this run's own platform tools (the MCP server the driver serves, which Claude Code's
  // adapter names in `_meta.claudeCode.toolName`): the tool gateway governs it, not the file policy.
  if (runToolsPrefix !== undefined) {
    const toolCall =
      params.toolCall && typeof params.toolCall === 'object' && !Array.isArray(params.toolCall)
        ? (params.toolCall as Record<string, unknown>)
        : params;
    const meta = toolCall._meta as { claudeCode?: { toolName?: unknown } } | undefined;
    const toolName = meta?.claudeCode?.toolName;
    if (typeof toolName === 'string' && toolName.startsWith(runToolsPrefix)) {
      return allowResponse(`Run tool "${toolName}": governed by the tool gateway.`);
    }
  }

  // Kinds the operator refuses under every policy (`deniedToolKinds`), for example `fetch`, or
  // `execute` for an agent that must run no command.
  if (deniedToolKinds !== undefined && deniedToolKinds.size > 0) {
    const toolCall =
      params.toolCall && typeof params.toolCall === 'object' && !Array.isArray(params.toolCall)
        ? (params.toolCall as Record<string, unknown>)
        : params;
    const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase() : '';
    if (deniedToolKinds.has(kind)) {
      return rejectResponse(`Tool kind "${kind}" is denied for this agent (deniedToolKinds).`);
    }
  }

  const paths = collectCandidatePaths(params);
  for (const p of paths) {
    if (!isWorkspaceSafePath(p, workspaceRoot)) {
      return rejectResponse(`Permission denied: path "${p}" escapes workspace boundary.`);
    }
  }

  if (policy === 'read-only') {
    const toolCall =
      params.toolCall && typeof params.toolCall === 'object' && !Array.isArray(params.toolCall)
        ? (params.toolCall as Record<string, unknown>)
        : params;
    const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase() : '';
    if (!READ_ONLY_KINDS.has(kind)) {
      return rejectResponse(`Permission policy read-only denies tool kind "${kind || 'unknown'}".`);
    }
  }

  return allowResponse(`Allowed by policy "${policy}".`);
}

/** What a run's translation remembers across updates. */
export interface AcpTranslationState {
  /** The latest title (and kind) each tool call announced: a completing update often carries none. */
  readonly toolTitles: Map<string, string>;
  /** The session's running cost in USD as last reported (`usage_update.cost`, a total, not a step). */
  lastCostUsd: number;
}

export function createAcpTranslationState(): AcpTranslationState {
  return { toolTitles: new Map(), lastCostUsd: 0 };
}

const MAX_REMEMBERED_TOOL_CALLS = 4096;

export interface TranslatedUpdate {
  readonly events: readonly CliHarnessEvent[];
  readonly assistantTextDelta?: string;
}

/**
 * Translates an ACP `session/update` notification payload into ordered `CliHarnessEvent`s.
 */
export function translateAcpSessionUpdate(
  params: Record<string, unknown>,
  nextSeq: () => number,
  state: AcpTranslationState = createAcpTranslationState()
): TranslatedUpdate {
  const update =
    params.update && typeof params.update === 'object' && !Array.isArray(params.update)
      ? (params.update as Record<string, unknown>)
      : params;
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : typeof update.kind === 'string' ? update.kind : '';
  const events: CliHarnessEvent[] = [];
  let assistantTextDelta: string | undefined;

  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
    const content = update.content;
    let text = '';
    if (typeof content === 'string') {
      text = content;
    } else if (content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
      text = (content as { text: string }).text;
    } else if (typeof update.text === 'string') {
      text = update.text;
    }
    if (text.length > 0) {
      if (kind === 'agent_message_chunk') {
        assistantTextDelta = text;
        events.push({ kind: 'message', seq: nextSeq(), role: 'assistant', text });
      } else {
        events.push({ kind: 'message', seq: nextSeq(), role: 'system', text });
      }
    }
  } else if (kind === 'tool_call' || kind === 'tool_call_update') {
    const status = typeof update.status === 'string' ? update.status.toLowerCase() : '';
    const callId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
    const title =
      typeof update.title === 'string' && update.title.length > 0
        ? update.title
        : typeof update.toolName === 'string' && update.toolName.length > 0
          ? update.toolName
          : undefined;
    // A call is announced with a title and later completed by an update that often has none.
    if (callId !== undefined && title !== undefined) {
      if (!state.toolTitles.has(callId) && state.toolTitles.size >= MAX_REMEMBERED_TOOL_CALLS) {
        const oldest = state.toolTitles.keys().next();
        if (!oldest.done) state.toolTitles.delete(oldest.value);
      }
      state.toolTitles.set(callId, title);
    }
    if (status === 'completed' || status === 'failed' || status === 'error') {
      const toolName = title ?? (callId !== undefined ? state.toolTitles.get(callId) : undefined) ?? callId ?? 'acp.tool';
      if (callId !== undefined) state.toolTitles.delete(callId);
      const exitCode =
        typeof update.exitCode === 'number'
          ? update.exitCode
          : status === 'completed'
            ? 0
            : 1;
      const durationMs = typeof update.durationMs === 'number' ? update.durationMs : undefined;
      const summary =
        typeof update.summary === 'string'
          ? update.summary
          : typeof update.content === 'string'
            ? update.content.slice(0, 500)
            : undefined;
      events.push({
        kind: 'tool_call',
        seq: nextSeq(),
        toolName,
        exitCode,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
    }
  } else if (kind === 'plan' || kind === 'subagent_session' || kind === 'compaction') {
    events.push({
      kind: 'message',
      seq: nextSeq(),
      role: 'system',
      text: JSON.stringify({ acpUpdate: kind, payload: update }),
    });
  } else if (kind === 'usage_update') {
    const usage =
      update.usage && typeof update.usage === 'object' && !Array.isArray(update.usage)
        ? (update.usage as Record<string, unknown>)
        : update;
    // ACP v1 reports the session's running cost (`cost: { amount, currency }`); usage events are
    // charged one by one, so only the rise since the last report is passed on.
    const cost =
      update.cost && typeof update.cost === 'object' && !Array.isArray(update.cost)
        ? (update.cost as { amount?: unknown; currency?: unknown })
        : undefined;
    let costRiseUsd: number | undefined;
    if (
      cost !== undefined &&
      typeof cost.amount === 'number' &&
      Number.isFinite(cost.amount) &&
      typeof cost.currency === 'string' &&
      cost.currency.toUpperCase() === 'USD'
    ) {
      if (cost.amount > state.lastCostUsd) costRiseUsd = cost.amount - state.lastCostUsd;
      state.lastCostUsd = Math.max(state.lastCostUsd, cost.amount);
    }
    const observed = {
      ...(typeof usage.modelId === 'string' ? { modelId: usage.modelId } : {}),
      ...(typeof usage.inputTokens === 'number' ? { inputTokens: usage.inputTokens } : {}),
      ...(typeof usage.outputTokens === 'number' ? { outputTokens: usage.outputTokens } : {}),
      ...(typeof usage.costUsd === 'number' ? { costUsd: usage.costUsd } : costRiseUsd !== undefined ? { costUsd: costRiseUsd } : {}),
    };
    // A report of context size alone (`used`, `size`) is not a model call: nothing to charge.
    if (Object.keys(observed).length > 0) {
      events.push({ kind: 'usage_observation', seq: nextSeq(), ...observed });
    }
  }

  return {
    events,
    ...(assistantTextDelta !== undefined ? { assistantTextDelta } : {}),
  };
}
