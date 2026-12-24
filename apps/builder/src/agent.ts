import { openWorkspace, type OpenWorkspaceOptions, type WorkspaceSession } from '@neusym/cli';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import { TASKS_PORT, type TaskAcceptanceCriterion, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { LEVEL_MEANING, LEVELS } from './catalog.js';
import { draftKitIds } from './draft.js';
import type { DraftSession } from './session.js';
import { BUILDER_TOOLS, PLAN_TOOL, READ_TOOLS, WRITE_TOOLS, builderTools, type ToolNote } from './tools.js';

const LEVELS_TEXT = `Levels, lowest first (each keeps everything below it):
${LEVELS.map((l) => `- ${l}: the agent may ${LEVEL_MEANING[l]}.`).join('\n')}`;

const COMMON = `You work on one Neusym environment: a folder that becomes its own repository. It holds workspace.yaml (an authority level, a profile, the kits it loads, grants, kit settings and the model binding), a domain pack under packs/<id>/ (terms, playbooks, the environment agent's instructions, trial cases), a README and a package.json. Kits are parts; each adds one rule or capability. \`neusym plan\` checks the whole folder and names what is wrong, and its verdict is final.

${LEVELS_TEXT}

Executors run the tasks; an environment that runs agents needs exactly one: harness (a model loop), cli-executor (an external coding agent CLI in a session) or procedure-executor (fixed steps, no model).
Profiles: test keeps state in memory; local keeps it in SQLite and files under .neusym/. Kits marked ee are Enterprise Edition.`;

export const BUILDER_INSTRUCTIONS = `${COMMON}

You build the environment the person describes, complete enough that someone can clone the folder and run it. Work in this order:
1. Pick the lowest level that lets the job happen. Call level_baseline for it with the executor that fits, add only the kits the job needs (find them with kits_list and kit_describe), and write the list with draft_write.
2. Write the domain pack with pack_write: the terms of the domain (with aliases people use), playbooks for the main kinds of work (short numbered steps, with trigger words), the instructions of the environment's own agent (who it serves, what it may and may not do, how it answers, what it says when it cannot help), and two to five trial cases whose prompts a real user would send and whose expected words a correct answer must contain. Then add the kits the pack needs (pack_write names them).
3. Bind the model with model_bind. Use subscription with claude-opus-5-5 unless the person asks for another source; use profile local when the environment should keep its state between runs.
4. Change kit settings with kit_configure only where the defaults do not fit the job, and only settings kit_describe lists.
5. Write the README notes with readme_write: a title, the purpose in two or three plain sentences, one reason for every kit, and what the person still has to do.
6. After each write, read the plan in its result and fix every error. When it passes, call draft_plan to confirm. A turn cannot finish until draft_plan passes after your last write; draft_plan alone also confirms an environment you did not change.

Rules:
- Never invent a setting, a tool, a file format or a command. If the job needs something these tools cannot make (a connector to the person's systems, documents loaded into ingestion through its port, an MCP server, a secret), put it in the README's to-do list in plain words, and say what kind of thing it is.
- Keep kits, pack content and settings the person already has unless the request or the plan says otherwise. On a follow-up, change only what it asks for, then update the README notes.
- Use ee kits only when asked. Grants are set for you when a kit needs one.

Reply in a few short plain lines: the level and why, what you added beyond the baseline, the model, and what the person still has to do.`;

export const ADVISOR_INSTRUCTIONS = `${COMMON}

Answer the person's question about kits, levels or the current environment. You can read the catalog, the environment and its plan, but you cannot change anything; if they want a change, say what you would change and that they can ask for it without the leading "?". Reply in a few short plain lines.`;

/** A build task closes only after the plan passed following the builder's last write. */
export const PLAN_PASSES: TaskAcceptanceCriterion = {
  id: 'plan-passes',
  description: 'neusym plan passes on the environment after the last change (call draft_plan after your last write).',
  requiredToolObservations: [{ toolName: PLAN_TOOL, afterLastMutatingTool: true, mutatingToolNames: [...WRITE_TOOLS] }],
};

export interface Exchange {
  readonly ask: string;
  readonly answer: string;
}

export interface TurnResult {
  readonly taskId: string;
  readonly status: string;
  readonly output?: string;
  /** What the agent answered when the task did not take it as its result (`TaskRecord.refusedAnswer`). */
  readonly refusedAnswer?: string;
  readonly haltCode?: string;
  readonly haltReason?: string;
}

export interface BuilderAgentOptions {
  /** The builder's own environment (a folder with its workspace file). */
  readonly envDir: string;
  readonly session: DraftSession;
  readonly fallbackRoot?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Driver injections, for example a scripted model's `turns` in tests. */
  readonly runtimeOverrides?: OpenWorkspaceOptions['runtimeOverrides'];
  readonly onNote?: (note: ToolNote) => void;
  /** Text the model streams while it answers (when the model driver streams). */
  readonly onText?: (delta: string) => void;
}

/** Holds a message to at most `max` characters, keeping its start. */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * The builder agent: the builder environment booted once, its tools registered on `tools@1`, and
 * two agent definitions, one that builds (all tools, the plan-passes criterion on every task) and
 * one that only answers (read tools, no criterion). Each message is one task; the conversation so
 * far and the draft's state go into its prompt.
 */
export class BuilderAgent {
  private readonly ws: WorkspaceSession;
  private readonly session: DraftSession;
  private readonly builderDefId: string;
  private readonly advisorDefId: string;
  private readonly scopeId: string;
  private readonly unsubscribe: () => void;
  private readonly history: Exchange[] = [];
  private running: string | undefined;

  private constructor(ws: WorkspaceSession, session: DraftSession, ids: { builder: string; advisor: string }, unsubscribe: () => void) {
    this.ws = ws;
    this.session = session;
    this.builderDefId = ids.builder;
    this.advisorDefId = ids.advisor;
    this.unsubscribe = unsubscribe;
    this.scopeId = `build-${ws.newContext().nextId('scope')}`;
  }

  static async open(o: BuilderAgentOptions): Promise<BuilderAgent> {
    const ws = await openWorkspace(o.envDir, {
      ...(o.fallbackRoot !== undefined ? { fallbackRoot: o.fallbackRoot } : {}),
      ...(o.env !== undefined ? { env: o.env } : {}),
      ...(o.runtimeOverrides !== undefined ? { runtimeOverrides: o.runtimeOverrides } : {}),
    });
    try {
      const tools = ws.port<ToolsPort>(TOOLS_PORT);
      const executor = ws.port<ExecutorPort>(EXECUTOR_PORT);
      if (!tools || !executor?.registerAgentDef) {
        throw new Error(`The builder environment needs ${TOOLS_PORT} and an ${EXECUTOR_PORT} provider with agent definitions.`);
      }
      for (const tool of builderTools(o.session, o.onNote)) tools.registerTool(tool);
      const ctx = ws.newContext();
      const builder = await executor.registerAgentDef(ctx, { name: 'env-builder', instructions: BUILDER_INSTRUCTIONS, toolAllowlist: BUILDER_TOOLS, maxSteps: 60 });
      const advisor = await executor.registerAgentDef(ctx, { name: 'env-advisor', instructions: ADVISOR_INSTRUCTIONS, toolAllowlist: READ_TOOLS, maxSteps: 12 });
      const onText = o.onText;
      const unsubscribe =
        onText && executor.subscribeStream
          ? executor.subscribeStream((e) => {
              if (e.chunk.type === 'text_delta') onText(e.chunk.delta);
            })
          : () => undefined;
      return new BuilderAgent(ws, o.session, { builder: builder.id, advisor: advisor.id }, unsubscribe);
    } catch (err) {
      await ws.close();
      throw err;
    }
  }

  get busy(): boolean {
    return this.running !== undefined;
  }

  /** The task prompt: the conversation so far, the draft as it is now, and the new message. */
  compose(message: string): string {
    const d = this.session.draft;
    const plan = this.session.plan;
    const kits = draftKitIds(d, this.session.catalog);
    const planLine = plan === undefined ? 'not planned yet' : plan.ok ? 'passes' : `fails:\n${plan.errors.map((e) => `  ${e}`).join('\n')}`;
    const parts: string[] = [];
    if (this.history.length > 0) {
      parts.push('Conversation so far:');
      for (const h of this.history.slice(-6)) parts.push(`Person: ${clip(h.ask, 1500)}`, `You: ${clip(h.answer, 1500)}`);
      parts.push('');
    }
    parts.push(
      `The draft (${d.file}): level ${d.level}, profile ${d.profile}, ${kits.length === 0 ? 'no kits' : `kits ${kits.join(', ')}`}. Plan: ${planLine}`,
      '',
      message
    );
    return parts.join('\n');
  }

  /**
   * Sends one message. A message that starts with `?` is a question: it goes to the advisor, which
   * cannot write. Anything else is a build request.
   */
  async send(message: string): Promise<TurnResult> {
    if (this.running !== undefined) throw new Error('The builder is still working on the last message.');
    const ask = message.trim();
    const question = ask.startsWith('?');
    const text = question ? ask.slice(1).trim() : ask;
    const tasks = this.ws.port<TasksPort>(TASKS_PORT)!;
    const ctx = this.ws.newContext();
    const task = await tasks.createTask(ctx, {
      prompt: this.compose(text),
      agentDefId: question ? this.advisorDefId : this.builderDefId,
      scopeId: this.scopeId,
      ...(question ? {} : { acceptanceCriteria: [PLAN_PASSES] }),
    });
    this.running = task.id;
    let error: string | undefined;
    try {
      await tasks.runTask(ctx, task.id);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      this.running = undefined;
    }
    await this.ws.flushEvents().catch(() => undefined);
    const done = (await tasks.getTask(ctx, task.id)) ?? task;
    const refused = done.refusedAnswer?.output;
    const result: TurnResult = {
      taskId: task.id,
      status: done.status,
      ...(done.output !== undefined ? { output: done.output } : {}),
      ...(done.output === undefined && refused !== undefined ? { refusedAnswer: refused } : {}),
      ...(done.haltCode !== undefined ? { haltCode: done.haltCode } : {}),
      ...(done.haltReason !== undefined || error !== undefined ? { haltReason: done.haltReason ?? error } : {}),
    };
    const ended = `(${result.status}${result.haltCode ? `: ${result.haltCode}` : ''})`;
    this.history.push({ ask, answer: result.output ?? (refused !== undefined ? `${ended} ${refused}` : ended) });
    return result;
  }

  /** What this builder session has used of its budget scope (the API list price of its calls). */
  async usage(): Promise<{ readonly usedUsd: number; readonly limitUsd?: number } | undefined> {
    const budget = this.ws.port<BudgetPort>(BUDGET_PORT);
    const ledger = await budget?.getScopeBudget(this.ws.newContext(), this.scopeId);
    if (!ledger) return undefined;
    return { usedUsd: ledger.usedCostUsd, ...(ledger.limits.maxCostUsd !== undefined ? { limitUsd: ledger.limits.maxCostUsd } : {}) };
  }

  /** Stops the message being worked on (the task halts with `TASK_CANCELLED` at its next step). */
  async cancel(): Promise<void> {
    const id = this.running;
    if (id === undefined) return;
    const tasks = this.ws.port<TasksPort>(TASKS_PORT)!;
    const ctx = this.ws.newContext();
    const task = await tasks.getTask(ctx, id);
    if (task && (task.status === 'running' || task.status === 'queued')) {
      await tasks.transitionTask(ctx, id, 'halted', { haltCode: 'TASK_CANCELLED', haltReason: 'Stopped from the builder.' });
    }
  }

  async close(): Promise<void> {
    this.unsubscribe();
    await this.ws.close();
  }
}
