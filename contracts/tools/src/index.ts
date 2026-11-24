import assert from 'node:assert/strict';
import {
  isEffectAllowedAtLevel,
  type ActionEffectKind,
  type ActionProposal,
  type AuthorityLevel,
  type EventContract,
  type ExtensionPointContract,
  type PortContract,
  type RuntimeContext,
} from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const TOOLS_PORT = 'tools@1' as const;

export const TOOLS_CONTRACT: PortContract = {
  port: TOOLS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

/** Two-phase authorization guards before any tool runs; run by the `tools@1` provider. */
export const POINT_ACTION_AUTHORIZE = 'action.authorize' as const;
/** Ordered intercepts wrapping an authorized tool's execution; run by the `tools@1` provider. */
export const POINT_ACTION_EXECUTE = 'action.execute' as const;

/**
 * The `outcome` an `action.execute` stage sets on the error it throws when it refused the call
 * before anything after it (and so the tool) ran, such as an open circuit breaker. Stages before it,
 * like a write-ahead operation journal, may then forget the attempt instead of recording its
 * outcome as unknown: nothing happened.
 */
export const ACTION_OUTCOME_NOT_STARTED = 'not_started' as const;

/** Whether an error thrown through `action.execute` says the call never started (`ACTION_OUTCOME_NOT_STARTED`). */
export function isActionNotStarted(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { outcome?: unknown }).outcome === ACTION_OUTCOME_NOT_STARTED
  );
}
export const EVENT_ACTION_COMPLETED = 'action.completed' as const;

/** The extension points this contract owns. */
export const TOOLS_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];
/** The events this contract owns. */
export const TOOLS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export type ActionAuthorizeInput = ActionProposal;
export type ActionExecuteInput = ActionProposal;

export interface ToolFieldSchema {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';
  enum?: readonly (string | number | boolean)[];
  minLength?: number;
  minimum?: number;
  maximum?: number;
}

export interface ToolInputSchema {
  type: 'object';
  required?: readonly string[];
  properties: Record<string, ToolFieldSchema>;
  additionalProperties?: boolean;
}

export interface ToolDataContract {
  /** Maximum allowed age of payload `fetchedAtMs` relative to `ctx.nowMs()`. */
  maxAgeMs?: number;
  /** Top-level fields that MUST be present (non-undefined) in connector payload `data`. */
  requiredFields?: readonly string[];
  /** Opt-in scalar result fields a verifier may read from the successful, policy-visible run observation. */
  evidenceFields?: readonly string[];
}

export interface ToolRawResult {
  data: Record<string, unknown>;
  /** When the payload was fetched. Required whenever the tool declares `dataContract.maxAgeMs`. */
  fetchedAtMs?: number;
  /**
   * Whether the payload came from an untrusted external source (marks the run's context tainted).
   * Fails safe: a payload is treated as untrusted unless the connector states `untrusted: false`.
   */
  untrusted?: boolean;
  /**
   * Optional signal the caller should wait on before continuing (e.g. a delegated child task or
   * asynchronous callback). The tool gateway forwards this only in `live` mode.
   */
  wait?: ToolInvocationWait;
}

/** What an `action.execute` intercept returns: the tool's raw result, before the gateway checks it. */
export type ActionExecuteOutput = ToolRawResult;

export interface ToolInvokeEnv {
  readonly ctx: RuntimeContext;
  /** Short-lived secret value leased by `secrets@1` when the tool declares `credentialTarget`. */
  readonly secretValue?: string;
  /** Model's tool call id when the invocation came from a model turn, for correlation (e.g. wait signals). */
  readonly callId?: string;
  /** Idempotency / operation key supplied for this invocation, for forwarding to remotely idempotent APIs. */
  readonly opKey?: string;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly effect: ActionEffectKind;
  readonly inputSchema: ToolInputSchema;
  readonly dataContract?: ToolDataContract;
  readonly credentialTarget?: string;
  /**
   * Set to `true` ONLY when `execute()` forwards `env.opKey` to a remotely idempotent endpoint
   * (e.g. an external API's `Idempotency-Key` header) so retrying after a timeout cannot duplicate
   * the side effect. Non-read tools default to `false` (fail-safe: never auto-retried on ambiguous failure).
   */
  readonly idempotentByOpKey?: boolean;
  /**
   * Opt-in marker for `read`-effect tools that have no side effects, never return `wait`, and are
   * safe to run concurrently alongside other `parallelSafe` read tools in a single harness turn.
   */
  readonly parallelSafe?: true;
  execute(args: Record<string, unknown>, env: ToolInvokeEnv): Promise<ToolRawResult> | ToolRawResult;
  /**
   * Reads, without changing anything, the current state of what a call with `args` would change
   * (the invoice it would pay, the record it would overwrite). Commit tools that can read it should:
   * the gateway binds the approval it opens to that state's digest and reads it again before the
   * approved call runs, so a call whose target changed after a person approved it asks again
   * instead of acting on what nobody saw. Only called in live work.
   */
  readTargetState?(args: Record<string, unknown>, env: ToolInvokeEnv): unknown;
}

/** A tool's target state as read now, and its digest (`ActionProposal.targetStateHash`). */
export interface TargetStateReading {
  /** The state, with leased secret values redacted for display. */
  readonly state: unknown;
  readonly hash: string;
}

/**
 * What callers may see of a registered tool: everything except `execute`. Execution only goes
 * through `invoke`, so argument checks, the level ceiling, `action.authorize`, `action.execute`
 * intercepts, data-contract checks and secret redaction can never be skipped.
 */
export type ToolDescriptor = Readonly<Omit<ToolDefinition, 'execute' | 'readTargetState'>> & {
  /** The tool can read its target's state (`readTargetState`), and its approvals are bound to it. */
  readonly bindsTargetState?: boolean;
};

export interface ToolInvocationRequest {
  toolName: string;
  args: Record<string, unknown>;
  opKey?: string;
  goalId?: string;
  goalRevision?: number;
  scopeId?: string;
  tainted?: boolean;
  /** The model's tool call id, carried onto the `action.completed` event to link outcome and call. */
  callId?: string;
}

export type ToolInvocationStatus =
  | 'ok'
  | 'invalid_args'
  | 'denied'
  | 'require_approval'
  | 'quarantined'
  | 'error';

export interface ToolInvocationResult {
  status: ToolInvocationStatus;
  code?: string;
  reason?: string;
  data?: Record<string, unknown>;
  /** When the connector fetched `data`, if it said (`ToolRawResult.fetchedAtMs`). */
  fetchedAtMs?: number;
  /** True when the result carries connector-controlled content that was not declared trusted. */
  untrusted?: boolean;
  /** For `denied` and `require_approval`: the deciding guard stage (`kit:stage`), authority kit or `kernel`. */
  decidedBy?: string;
  /**
   * For `require_approval` or `ok`: what to wait for before continuing (`kind` and `ref` of the
   * resolving `signal.resolved` event). An executor parks its task on it; the resolution wakes
   * the task, and calling the same tool with the same arguments and `callId` again gets the
   * decided outcome. Absent when nothing was opened (no provider to ask, not live work, or the
   * request could not be opened): the result is then final.
   */
  wait?: ToolInvocationWait;
}

/** What a tool call waits for: the `kind` and `ref` of the `signal.resolved` that ends the wait. */
export interface ToolInvocationWait {
  readonly kind: string;
  readonly ref: string;
}

/** One tool invocation's outcome. Published on every exit, so refusals and failures are never silent. */
export interface ActionCompletedPayload {
  readonly toolName: string;
  /** The tool's declared effect; absent when the tool is unknown. */
  readonly effect?: ActionEffectKind;
  readonly status: ToolInvocationStatus;
  /** Why it did not end `ok` (for example `UNKNOWN_TOOL`, `TAINTED_WRITE_BLOCKED`, `STALE_CONNECTOR_PAYLOAD`). */
  readonly code?: string;
  /** For `denied` and `require_approval`: the deciding guard stage (`kit:stage`), authority kit or `kernel`. */
  readonly decidedBy?: string;
  /** The model's tool call id, when the call came from a model turn. */
  readonly callId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly durationMs?: number;
}

export interface ToolsPort {
  /**
   * Throws on a malformed definition (unknown `effect`, bad schema) and on a name already registered.
   *
   * @hostSetup Tools are platform-wide: the host registers them while it wires the workspace.
   */
  registerTool(tool: ToolDefinition): void;
  /**
   * Frozen descriptors without `execute`; run a tool with `invoke`.
   *
   * @platformScope Reads the platform-wide tool registry, which holds no tenant data.
   */
  listTools(): readonly ToolDescriptor[];
  /** @platformScope Reads the platform-wide tool registry, which holds no tenant data. */
  getTool(name: string): ToolDescriptor | undefined;
  invoke(ctx: RuntimeContext, request: ToolInvocationRequest): Promise<ToolInvocationResult>;
  /**
   * The current state of what a commit tool's call with `args` would change, so the person deciding
   * its approval can see it and present its `hash` (`currentTargetStateHash`). Undefined when the
   * tool cannot read its target. Optional, so providers without target reads keep compiling.
   */
  readTargetState?(ctx: RuntimeContext, toolName: string, args: Record<string, unknown>): Promise<TargetStateReading | undefined>;
}

export interface ToolsContractFixture {
  tools: ToolsPort;
  ctx: RuntimeContext;
  /**
   * The level the fixture's workspace runs at. It must leave at least one effect above its ceiling
   * (`review`, `draft` or `execute`), so the suite can check that the ceiling refuses those effects.
   */
  level: AuthorityLevel;
  /**
   * A tool name an `action.authorize` guard of the fixture's workspace denies (whatever its effect),
   * with the refusal code and the deciding stage (`kit:stage`) the guard reports. Other names pass.
   */
  deniedAtAuthorize: { toolName: string; code: string; decidedBy: string };
  cleanup?: () => Promise<void> | void;
}

export type ToolsContractFixtureBuilder = () => Promise<ToolsContractFixture> | ToolsContractFixture;

export interface ToolsContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildToolsContractCases(
  createFixture: ToolsContractFixtureBuilder
): readonly ToolsContractCase[] {
  const withFixture = async (body: (f: ToolsContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'rejects malformed or duplicate tool registrations and validates args before execution',
      run: () =>
        withFixture(async ({ tools, ctx }) => {
          assert.throws(() =>
            tools.registerTool({
              name: 'bad',
              description: 'bad',
              effect: 'write' as ActionEffectKind,
              inputSchema: { type: 'object', properties: {} },
              execute: () => ({ data: {} }),
            })
          );

          let calls = 0;
          const def: ToolDefinition = {
            name: 'read_item',
            description: 'Reads an item.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              required: ['id'],
              properties: { id: { type: 'string', minLength: 1 } },
              additionalProperties: false,
            },
            execute: (args) => {
              calls++;
              return { data: { id: args.id }, untrusted: false };
            },
          };
          tools.registerTool(def);
          assert.throws(() => tools.registerTool(def));
          assert.equal(tools.getTool('read_item')?.name, 'read_item');

          // Discovery never hands out the implementation: execution only goes through invoke().
          const described = tools.getTool('read_item')!;
          assert.equal('execute' in described, false);
          assert.ok(Object.isFrozen(described));
          assert.ok(tools.listTools().every((t) => !('execute' in t)));

          const badArgs = await tools.invoke(ctx, { toolName: 'read_item', args: { id: 42 } });
          assert.equal(badArgs.status, 'invalid_args');
          assert.equal(calls, 0);

          const ok = await tools.invoke(ctx, { toolName: 'read_item', args: { id: 'a' } });
          assert.equal(ok.status, 'ok');
          assert.equal(ok.untrusted, false);
          assert.deepEqual(ok.data, { id: 'a' });
          assert.equal(calls, 1);
        }),
    },
    {
      name: 'quarantines stale or contract-breaking payloads and fails safe on untrusted default',
      run: () =>
        withFixture(async ({ tools, ctx }) => {
          tools.registerTool({
            name: 'unlabelled',
            description: 'No untrusted flag.',
            effect: 'read',
            inputSchema: { type: 'object', properties: {} },
            execute: () => ({ data: { ok: true } }),
          });
          const res = await tools.invoke(ctx, { toolName: 'unlabelled', args: {} });
          assert.equal(res.status, 'ok');
          assert.equal(res.untrusted, true);

          tools.registerTool({
            name: 'fresh_check',
            description: 'Requires timestamp & field.',
            effect: 'read',
            inputSchema: { type: 'object', properties: {} },
            dataContract: { maxAgeMs: 1000, requiredFields: ['status'] },
            execute: () => ({ data: { status: 'ok' } }),
          });
          const missingTs = await tools.invoke(ctx, { toolName: 'fresh_check', args: {} });
          assert.equal(missingTs.status, 'quarantined');
          assert.equal(missingTs.code, 'MISSING_FETCH_TIMESTAMP');

          // contract review #25: an old payload and one missing a required field are quarantined too,
          // while a fresh, complete one passes (so both refusals are down to what they check).
          const contracted = (name: string, result: () => Record<string, unknown>) =>
            tools.registerTool({
              name,
              description: 'Data contract check.',
              effect: 'read',
              inputSchema: { type: 'object', properties: {} },
              dataContract: { maxAgeMs: 1000, requiredFields: ['status'] },
              execute: () => result() as never,
            });
          contracted('fresh_ok', () => ({ data: { status: 'ok' }, fetchedAtMs: ctx.nowMs() }));
          contracted('too_old', () => ({ data: { status: 'ok' }, fetchedAtMs: ctx.nowMs() - 60_000 }));
          contracted('no_status', () => ({ data: { other: 1 }, fetchedAtMs: ctx.nowMs() }));
          assert.equal((await tools.invoke(ctx, { toolName: 'fresh_ok', args: {} })).status, 'ok');
          const old = await tools.invoke(ctx, { toolName: 'too_old', args: {} });
          assert.equal(old.status, 'quarantined');
          assert.equal(old.code, 'STALE_CONNECTOR_PAYLOAD');
          const incomplete = await tools.invoke(ctx, { toolName: 'no_status', args: {} });
          assert.equal(incomplete.status, 'quarantined');
          assert.equal(incomplete.code, 'CONTRACT_BREAKING_PAYLOAD');
        }),
    },
    {
      name: 'review #15: a call refused at action.authorize never runs the tool and reports who refused it',
      run: () =>
        withFixture(async ({ tools, ctx, deniedAtAuthorize }) => {
          // A read is within every level's ceiling, so the refusal can only come from the guards.
          let calls = 0;
          tools.registerTool({
            name: deniedAtAuthorize.toolName,
            description: 'A read the workspace refuses at action.authorize.',
            effect: 'read',
            inputSchema: { type: 'object', properties: {} },
            execute: () => {
              calls++;
              return { data: { ran: true }, untrusted: false };
            },
          });
          const res = await tools.invoke(ctx, { toolName: deniedAtAuthorize.toolName, args: {} });
          assert.equal(res.status, 'denied');
          assert.equal(res.code, deniedAtAuthorize.code);
          assert.equal(res.decidedBy, deniedAtAuthorize.decidedBy);
          assert.equal(res.data, undefined);
          assert.equal(calls, 0);
        }),
    },
    {
      name: 'review #15: the level ceiling refuses every tool whose declared effect is above it, before it runs',
      run: () =>
        withFixture(async ({ tools, ctx, level }) => {
          const effects: readonly ActionEffectKind[] = ['read', 'draft', 'execute', 'commit'];
          const aboveCeiling = effects.filter((effect) => !isEffectAllowedAtLevel(level, effect));
          assert.ok(aboveCeiling.length > 0, `level "${level}" leaves no effect above its ceiling to check`);

          const ran = new Set<ActionEffectKind>();
          for (const effect of effects) {
            tools.registerTool({
              name: `ceiling_${effect}`,
              description: `A tool with effect ${effect}.`,
              effect,
              inputSchema: { type: 'object', properties: {} },
              execute: () => {
                ran.add(effect);
                return { data: { ran: true }, untrusted: false };
              },
            });
          }
          for (const effect of effects) {
            const res = await tools.invoke(ctx, { toolName: `ceiling_${effect}`, args: {} });
            if (aboveCeiling.includes(effect)) {
              assert.deepEqual([res.status, res.code, res.decidedBy], ['denied', 'LEVEL_CEILING_DENIED', 'kernel'], effect);
              assert.equal(ran.has(effect), false, `the ${effect} tool ran above the "${level}" ceiling`);
            } else {
              assert.notEqual(res.code, 'LEVEL_CEILING_DENIED', effect);
            }
          }
          // Not a blanket refusal: a read is within every level's ceiling and runs.
          assert.equal(ran.has('read'), true);
        }),
    },
  ];
}
