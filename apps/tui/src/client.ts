/**
 * The TUI's only link to a workspace: the Bearer HTTP API of `@neusym/server`. It holds the token
 * and nothing else, never touches a kernel, and so sees exactly what the token's roles allow.
 */

export interface TaskRow {
  readonly id: string;
  readonly status: string;
  readonly prompt: string;
  readonly agentDefId?: string;
  readonly scopeId?: string;
  readonly workerRole?: string;
  readonly goalId?: string;
  readonly output?: string;
  readonly haltReason?: string;
  readonly haltCode?: string;
  readonly waitingFor?: { readonly kind: string; readonly ref: string };
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

/** `GET /approvals/:id/target-state`: the target's current state, its hash, and whether it changed. */
export interface TargetStateView {
  readonly state: unknown;
  readonly hash: string;
  readonly changed: boolean;
}

export interface ApprovalRow {
  readonly id: string;
  readonly status: string;
  readonly toolName: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly taskId?: string;
  readonly reason?: string;
  readonly targetStateHash?: string;
  readonly requiredApprovers?: number;
  readonly createdAt?: string;
}

export interface OperationRow {
  readonly opKey: string;
  readonly status: string;
  readonly toolName: string;
  readonly taskId?: string;
  readonly errorMessage?: string;
  readonly createdAt?: string;
}

export interface ReleaseRow {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly state: string;
  readonly canary?: {
    readonly currentStagePercent?: number;
    readonly stageSamples?: number;
    readonly stageFailures?: number;
  };
  readonly updatedAt?: string;
}

export interface AgentDefRow {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly instructions: string;
  readonly toolAllowlist?: readonly string[];
  readonly maxSteps?: number;
  readonly createdAt?: string;
}

export interface ActivityRow {
  readonly taskId: string;
  readonly status: string;
  readonly occurredAt: string;
}

export interface SnapshotView {
  readonly generatedAt?: string;
  readonly counts?: Readonly<Record<string, number>>;
  readonly recentActivity?: readonly ActivityRow[];
  readonly audit?: { readonly entryCount: number; readonly verified: boolean; readonly chainValid?: boolean };
}

export interface LedgerView {
  readonly scopeId: string;
  readonly limits: {
    readonly maxCostUsd?: number;
    readonly maxTokens?: number;
    readonly maxSteps?: number;
    readonly maxActions?: number;
  };
  readonly usedSteps: number;
  readonly usedActions: number;
  readonly usedTokens: number;
  readonly usedCostUsd: number;
}

export interface TaskTreeNode {
  readonly taskId: string;
  readonly parentTaskId?: string;
  readonly depth: number;
  readonly status: string;
  readonly haltCode?: string;
  readonly workerRole?: string;
  readonly agentDefId?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface TaskTreeView {
  readonly rootTaskId: string;
  /** Breadth-first from the root. */
  readonly nodes: readonly TaskTreeNode[];
  readonly truncated: boolean;
}

export interface StreamEvent {
  readonly seq: number;
  readonly id?: string;
  readonly type: string;
  readonly source?: string;
  readonly occurredAt: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly actorId?: string;
  readonly payload?: Readonly<Record<string, string | number | boolean>>;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface ClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

export interface SseFrame {
  readonly id?: string;
  readonly event?: string;
  readonly data: string;
}

/**
 * An incremental parser for `text/event-stream`: feed it decoded chunks as they arrive and it calls
 * `onFrame` once per complete frame (comment lines such as keepalives produce none).
 */
export function createSseParser(onFrame: (frame: SseFrame) => void): (chunk: string) => void {
  let buffer = '';
  return (chunk) => {
    buffer += chunk.replace(/\r\n?/g, '\n');
    let cut = buffer.indexOf('\n\n');
    while (cut >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      let id: string | undefined;
      let event: string | undefined;
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.length === 0 || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'id') id = value;
        else if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (data.length > 0 || event !== undefined) {
        onFrame({ ...(id !== undefined ? { id } : {}), ...(event !== undefined ? { event } : {}), data: data.join('\n') });
      }
      cut = buffer.indexOf('\n\n');
    }
  };
}

export class NeusymClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (err) {
      throw new ApiError(0, 'NETWORK', err instanceof Error ? err.message : String(err));
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    if (!res.ok) {
      // The server answers `{ "error": "<CODE>", "message": "..." }`; a `{ error: { code, message } }` body is read too.
      const o = (json !== null && typeof json === 'object' ? json : {}) as Record<string, unknown>;
      const nested = (o.error !== null && typeof o.error === 'object' ? o.error : {}) as Record<string, unknown>;
      const code = typeof o.error === 'string' ? o.error : typeof nested.code === 'string' ? nested.code : typeof o.code === 'string' ? o.code : `HTTP_${res.status}`;
      const message = typeof o.message === 'string' ? o.message : typeof nested.message === 'string' ? nested.message : `HTTP ${res.status}`;
      throw new ApiError(res.status, code, message);
    }
    return json as T;
  }

  async tasks(limit = 50): Promise<readonly TaskRow[]> {
    return (await this.request<{ tasks?: readonly TaskRow[] }>('GET', `/tasks?limit=${limit}`)).tasks ?? [];
  }

  async createTask(input: {
    readonly prompt: string;
    readonly agentDefId?: string;
    readonly scopeId?: string;
    readonly workerRole?: string;
    readonly procedureInput?: Readonly<Record<string, unknown>>;
    readonly run?: boolean;
  }): Promise<TaskRow> {
    return (await this.request<{ task: TaskRow }>('POST', '/tasks', input)).task;
  }

  async runTask(id: string): Promise<TaskRow> {
    return (await this.request<{ task: TaskRow }>('POST', `/tasks/${encodeURIComponent(id)}/run`, {})).task;
  }

  async cancelTask(id: string, reason?: string): Promise<void> {
    await this.request('POST', `/tasks/${encodeURIComponent(id)}/cancel`, reason !== undefined ? { reason } : {});
  }

  async taskTree(id: string): Promise<TaskTreeView | undefined> {
    try {
      return await this.request<TaskTreeView>('GET', `/workspace/tasks/${encodeURIComponent(id)}/tree`);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 503)) return undefined;
      throw err;
    }
  }

  async approvals(): Promise<readonly ApprovalRow[]> {
    return (await this.request<{ approvals?: readonly ApprovalRow[] }>('GET', '/approvals?status=pending')).approvals ?? [];
  }

  /**
   * Decides an approval. For one bound to its target's state, `currentTargetStateHash` is the hash
   * of the state the person was shown (`targetState`), never the hash stored at request time: the
   * server reads the target again and refuses a decision made on a state that is not the current one.
   */
  async decide(
    approval: ApprovalRow,
    decision: 'approved' | 'rejected',
    reason: string,
    currentTargetStateHash?: string
  ): Promise<void> {
    await this.request('POST', `/approvals/${encodeURIComponent(approval.id)}/decide`, {
      decision,
      reason,
      ...(decision === 'approved' && currentTargetStateHash !== undefined ? { currentTargetStateHash } : {}),
    });
  }

  /** The current state of what an approval's call would change, as the server reads it now. */
  async targetState(approvalId: string): Promise<TargetStateView | undefined> {
    const body = await this.request<{ targetState?: TargetStateView | null }>(
      'GET',
      `/approvals/${encodeURIComponent(approvalId)}/target-state`
    );
    return body.targetState ?? undefined;
  }

  async operations(): Promise<readonly OperationRow[]> {
    return (await this.request<{ operations?: readonly OperationRow[] }>('GET', '/operations?status=UNKNOWN')).operations ?? [];
  }

  async reconcile(opKey: string, status: 'CONFIRMED' | 'REJECTED', note: string): Promise<void> {
    await this.request('POST', `/operations/${encodeURIComponent(opKey)}/reconcile`, { status, note });
  }

  async sweepUnknown(): Promise<void> {
    await this.request('POST', '/operations/sweep-unknown', {});
  }

  async releases(): Promise<readonly ReleaseRow[]> {
    return (await this.request<{ releases?: readonly ReleaseRow[] }>('GET', '/releases')).releases ?? [];
  }

  async rollback(name: string, reason: string): Promise<void> {
    await this.request('POST', '/releases/rollback', { name, reason });
  }

  async killSwitch(): Promise<boolean> {
    return (await this.request<{ enabled?: boolean }>('GET', '/budget/kill-switch')).enabled === true;
  }

  async setKillSwitch(enabled: boolean, reason: string): Promise<void> {
    await this.request('POST', '/budget/kill-switch', { enabled, reason });
  }

  async auditVerify(): Promise<{ readonly ok: boolean; readonly count: number }> {
    const r = await this.request<{ auditChainVerified?: boolean; verification?: { count?: number } }>('GET', '/audit/verify');
    return { ok: r.auditChainVerified === true, count: r.verification?.count ?? 0 };
  }

  async snapshot(): Promise<SnapshotView> {
    return this.request<SnapshotView>('GET', '/workspace?limit=200');
  }

  async budgetScope(scopeId: string): Promise<LedgerView | undefined> {
    try {
      return (await this.request<{ ledger?: LedgerView }>('GET', `/budget/scopes/${encodeURIComponent(scopeId)}`)).ledger;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return undefined;
      throw err;
    }
  }

  async agentDefs(): Promise<{ readonly defs: readonly AgentDefRow[]; readonly active: AgentDefRow | undefined }> {
    const r = await this.request<{ agentDefs?: readonly AgentDefRow[]; active?: AgentDefRow | null }>('GET', '/agent-defs');
    return { defs: r.agentDefs ?? [], active: r.active ?? undefined };
  }

  async registerAgentDef(input: {
    readonly name: string;
    readonly instructions: string;
    readonly toolAllowlist?: readonly string[];
    readonly maxSteps?: number;
  }): Promise<AgentDefRow> {
    return (await this.request<{ agentDef: AgentDefRow }>('POST', '/agent-defs', input)).agentDef;
  }

  /**
   * Follows `GET /events/stream` from `afterSeq` (or the tail) and calls `onEvent` per event. Resolves
   * when the server ends the stream (it does so after a maximum age) and rejects if it cannot connect;
   * `signal` ends it from here.
   */
  async streamEvents(opts: {
    readonly afterSeq?: number;
    readonly signal: AbortSignal;
    readonly onOpen?: () => void;
    readonly onEvent: (event: StreamEvent) => void;
  }): Promise<void> {
    const q = opts.afterSeq !== undefined ? `?afterSeq=${opts.afterSeq}` : '';
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/events/stream${q}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.token}`, accept: 'text/event-stream' },
        signal: opts.signal,
      });
    } catch (err) {
      throw new ApiError(0, 'NETWORK', err instanceof Error ? err.message : String(err));
    }
    if (!res.ok || res.body === null) {
      await res.text().catch(() => '');
      throw new ApiError(res.status, `HTTP_${res.status}`, `Event stream refused (HTTP ${res.status}).`);
    }
    opts.onOpen?.();
    const decoder = new TextDecoder();
    const feed = createSseParser((frame) => {
      if (frame.data.length === 0) return;
      try {
        const parsed = JSON.parse(frame.data) as StreamEvent;
        if (typeof parsed.seq === 'number' && typeof parsed.type === 'string') opts.onEvent(parsed);
      } catch {
        // A frame that is not JSON is skipped; the stream goes on.
      }
    });
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        feed(decoder.decode(value, { stream: true }));
      }
    } catch (err) {
      if (opts.signal.aborted) return;
      throw new ApiError(0, 'NETWORK', err instanceof Error ? err.message : String(err));
    }
  }
}
