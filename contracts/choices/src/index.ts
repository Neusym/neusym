import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const CHOICES_PORT = 'choices@1' as const;

export const CHOICES_CONTRACT: PortContract = {
  port: CHOICES_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  /** An answer is an actor's, made through the host: no kit answers a question, not even its own. */
  hostMembers: contractJson.hostMembers,
  description: contractJson.description,
};

export const EVENT_CHOICE_REQUESTED = 'choice.requested' as const;
export const EVENT_CHOICE_ANSWERED = 'choice.answered' as const;
export const EVENT_CHOICE_EXPIRED = 'choice.expired' as const;
export const CHOICES_EVENTS: readonly EventContract[] = (contractJson.events ?? []) as readonly EventContract[];

/**
 * The `signal.resolved` kind a choices@1 provider publishes when a request settles (outcome
 * `answered`, `expired` or `cancelled`); its `ref` is the request id. A task parked on
 * `{ kind: CHOICE_SIGNAL_KIND, ref }` wakes then. It is not under `external.`, so no outside caller
 * can resolve it through the server's signal route.
 */
export const CHOICE_SIGNAL_KIND = 'choice' as const;

/**
 * The tool (registered by the provider when `tools@1` is bound) that opens a request and parks its
 * caller until it settles. Its settled result is closed: the request id, status, chosen option id,
 * whether the default was taken and who answered; never a label, a description or free text.
 */
export const CHOICE_REQUEST_TOOL = 'choice.request' as const;

export const CODE_INVALID_CHOICE_REQUEST = 'INVALID_CHOICE_REQUEST' as const;
export const CODE_CHOICE_NOT_FOUND = 'CHOICE_NOT_FOUND' as const;
/** The request is no longer pending: answered, expired or cancelled. */
export const CODE_CHOICE_NOT_PENDING = 'CHOICE_NOT_PENDING' as const;
/** The answer names an option the request does not have. */
export const CODE_CHOICE_OPTION_UNKNOWN = 'CHOICE_OPTION_UNKNOWN' as const;
/** The actor that asked tried to answer its own question (or the answer came from no actor). */
export const CODE_CHOICE_SELF_ANSWER_FORBIDDEN = 'CHOICE_SELF_ANSWER_FORBIDDEN' as const;
/** The answering actor holds none of the roles the request allows. */
export const CODE_CHOICE_ROLE_FORBIDDEN = 'CHOICE_ROLE_FORBIDDEN' as const;
/** A tool call a model may have chosen named who may answer, a default or a wait (trusted code only). */
export const CODE_CHOICE_INPUT_FORBIDDEN = 'CHOICE_INPUT_FORBIDDEN' as const;

export const MIN_CHOICE_OPTIONS = 2;
export const MAX_CHOICE_OPTIONS = 8;
export const MAX_CHOICE_QUESTION_CHARS = 2_000;
export const MAX_CHOICE_LABEL_CHARS = 200;
export const MAX_CHOICE_DESCRIPTION_CHARS = 1_000;
export const MAX_CHOICE_NOTE_CHARS = 2_000;
/** An option id: what a clean caller acts on, so a short token of a strict character set. */
export const CHOICE_OPTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type ChoiceStatus = 'pending' | 'answered' | 'expired' | 'cancelled';

export interface ChoiceOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface ChoiceRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly question: string;
  readonly options: readonly ChoiceOption[];
  readonly recommendedOptionId: string;
  /** Taken when the wait passes unanswered; without one the request expires then. */
  readonly defaultOptionId?: string;
  /** When the wait passes (epoch ms): the default is taken, or the request expires. */
  readonly deadlineAtMs?: number;
  /** Only an actor with one of these roles may answer; absent: any actor but the asker. */
  readonly allowedRoles?: readonly string[];
  readonly status: ChoiceStatus;
  /**
   * Who wrote the question: `system` for a port caller or a `choice.request` call no model chose
   * (`modelFree`) made from clean context; `agent` for any other tool call. A screen can mark a
   * question an agent wrote.
   */
  readonly authorKind: 'system' | 'agent';
  readonly requestedBy?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly goalId?: string;
  /** The tool call that opened it, so a woken caller finds it again instead of asking twice. */
  readonly callId?: string;
  /** Set once answered: the option id taken. */
  readonly chosenOptionId?: string;
  /** Who answered (the answering context's own actor); absent when the default was taken. */
  readonly answeredBy?: string;
  /** True when the default was taken because nobody answered within the wait. */
  readonly usedDefault?: boolean;
  /** Free text the answering actor added. Untrusted: never returned by the tool. */
  readonly answerNote?: string;
  readonly cancelReason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly settledAt?: string;
}

export interface RequestChoiceInput {
  readonly question: string;
  readonly options: readonly ChoiceOption[];
  readonly recommendedOptionId: string;
  readonly defaultOptionId?: string;
  /** How long to wait for an answer (ms) before the default is taken, or the request expires. */
  readonly waitMs?: number;
  readonly allowedRoles?: readonly string[];
  /** Defaults to `system`: a port caller is trusted code. The tool sets it from the call. */
  readonly authorKind?: 'system' | 'agent';
  readonly taskId?: string;
  readonly runId?: string;
  readonly goalId?: string;
  readonly callId?: string;
}

export interface AnswerChoiceInput {
  readonly optionId: string;
  /** Free text kept with the answer as untrusted. */
  readonly note?: string;
}

export interface CancelChoiceInput {
  readonly reason?: string;
}

export interface ListChoicesFilter {
  readonly status?: ChoiceStatus;
  readonly taskId?: string;
  readonly goalId?: string;
}

export interface ChoiceRequestedPayload {
  readonly choiceId: string;
  readonly optionCount: number;
  readonly authorKind: 'system' | 'agent';
  readonly taskId?: string;
  readonly runId?: string;
  readonly goalId?: string;
}

export interface ChoiceAnsweredPayload {
  readonly choiceId: string;
  readonly optionId: string;
  readonly usedDefault: boolean;
  readonly answeredBy?: string;
  readonly taskId?: string;
  readonly goalId?: string;
}

export interface ChoiceExpiredPayload {
  readonly choiceId: string;
  readonly taskId?: string;
  readonly goalId?: string;
}

export interface ChoicesPort {
  /** Opens a pending request; the asker is the context's actor. */
  requestChoice(ctx: RuntimeContext, input: RequestChoiceInput): Promise<ChoiceRecord>;
  /**
   * Records the context's own actor's answer (never an actor named in the input). Host only
   * (`hostMembers`). Refused for an unknown option (`CHOICE_OPTION_UNKNOWN`), a request no longer
   * pending (`CHOICE_NOT_PENDING`), the actor that asked (`CHOICE_SELF_ANSWER_FORBIDDEN`, unless the
   * provider allows it) and an actor without an allowed role (`CHOICE_ROLE_FORBIDDEN`).
   */
  answerChoice(ctx: RuntimeContext, choiceId: string, input: AnswerChoiceInput): Promise<ChoiceRecord>;
  getChoice(ctx: RuntimeContext, choiceId: string): Promise<ChoiceRecord | undefined>;
  listChoices(ctx: RuntimeContext, filter?: ListChoicesFilter): Promise<readonly ChoiceRecord[]>;
  /** Withdraws a pending request; a task waiting on it wakes with outcome `cancelled`. */
  cancelChoice(ctx: RuntimeContext, choiceId: string, input?: CancelChoiceInput): Promise<ChoiceRecord>;
}

export interface ChoicesContractFixture {
  readonly choices: ChoicesPort;
  /** The actor that asks. */
  readonly askerCtx: RuntimeContext;
  /** Another actor of the same tenant, who may answer. */
  readonly answererCtx: RuntimeContext;
  readonly otherTenantCtx: RuntimeContext;
  readonly cleanup?: () => Promise<void> | void;
}

export interface ChoicesContractCase {
  readonly name: string;
  run(): Promise<void>;
}

const codeIs = (code: string) => (err: unknown) => (err as { code?: unknown }).code === code;

const SAMPLE: RequestChoiceInput = {
  question: 'Which store should this use?',
  options: [
    { id: 'pg', label: 'PostgreSQL' },
    { id: 'sqlite', label: 'SQLite', description: 'One file, one writer.' },
    { id: 'none', label: 'No store' },
  ],
  recommendedOptionId: 'pg',
};

export function buildChoicesContractCases(
  createFixture: () => Promise<ChoicesContractFixture> | ChoicesContractFixture
): readonly ChoicesContractCase[] {
  const withFixture = async (body: (f: ChoicesContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };
  return [
    {
      name: 'opens a pending request, takes one answer from another actor, and isolates tenants',
      run: () =>
        withFixture(async ({ choices, askerCtx, answererCtx, otherTenantCtx }) => {
          const req = await choices.requestChoice(askerCtx, SAMPLE);
          assert.equal(req.status, 'pending');
          assert.equal(req.recommendedOptionId, 'pg');
          assert.equal(req.requestedBy, askerCtx.actorId);
          assert.equal(await choices.getChoice(otherTenantCtx, req.id), undefined);
          assert.deepEqual(await choices.listChoices(otherTenantCtx), []);

          await assert.rejects(() => choices.answerChoice(askerCtx, req.id, { optionId: 'pg' }), codeIs(CODE_CHOICE_SELF_ANSWER_FORBIDDEN));
          await assert.rejects(() => choices.answerChoice(answererCtx, req.id, { optionId: 'mongo' }), codeIs(CODE_CHOICE_OPTION_UNKNOWN));
          const answered = await choices.answerChoice(answererCtx, req.id, { optionId: 'sqlite', note: 'small data' });
          assert.equal(answered.status, 'answered');
          assert.equal(answered.chosenOptionId, 'sqlite');
          assert.equal(answered.answeredBy, answererCtx.actorId);
          assert.equal(answered.usedDefault, false);
          await assert.rejects(() => choices.answerChoice(answererCtx, req.id, { optionId: 'pg' }), codeIs(CODE_CHOICE_NOT_PENDING));
          assert.equal((await choices.getChoice(askerCtx, req.id))?.chosenOptionId, 'sqlite');
        }),
    },
    {
      name: 'refuses malformed requests: option count, ids, and a recommended or default option it does not have',
      run: () =>
        withFixture(async ({ choices, askerCtx }) => {
          const bad: RequestChoiceInput[] = [
            { ...SAMPLE, options: [{ id: 'only', label: 'Only' }], recommendedOptionId: 'only' },
            { ...SAMPLE, options: Array.from({ length: 9 }, (_, i) => ({ id: `o${i}`, label: `O${i}` })), recommendedOptionId: 'o0' },
            { ...SAMPLE, options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'Again' }], recommendedOptionId: 'a' },
            { ...SAMPLE, options: [{ id: 'has space', label: 'A' }, { id: 'b', label: 'B' }], recommendedOptionId: 'b' },
            { ...SAMPLE, recommendedOptionId: 'mongo' },
            { ...SAMPLE, defaultOptionId: 'mongo', waitMs: 1000 },
            { ...SAMPLE, question: '  ' },
          ];
          for (const input of bad) {
            await assert.rejects(() => choices.requestChoice(askerCtx, input), codeIs(CODE_INVALID_CHOICE_REQUEST), JSON.stringify(input));
          }
        }),
    },
    {
      name: 'cancels a pending request, which then takes no answer',
      run: () =>
        withFixture(async ({ choices, askerCtx, answererCtx }) => {
          const req = await choices.requestChoice(askerCtx, SAMPLE);
          const cancelled = await choices.cancelChoice(askerCtx, req.id, { reason: 'no longer needed' });
          assert.equal(cancelled.status, 'cancelled');
          await assert.rejects(() => choices.answerChoice(answererCtx, req.id, { optionId: 'pg' }), codeIs(CODE_CHOICE_NOT_PENDING));
          assert.deepEqual((await choices.listChoices(askerCtx, { status: 'cancelled' })).map((c) => c.id), [req.id]);
        }),
    },
  ];
}
