import type { CliFinalReplyCheck, CliFinalReplyVerdict } from '@neusym/contract-cli-harness';
import { sha256Hex, validateJsonValue, type JsonSchema } from '@neusym/sdk';
import type { CliRun } from './cli-run.js';
import { CLI_REPLY_FOLLOW_UP_SPAN } from './constants.js';
import { structuredOutputOf, truncateUtf8Bytes } from './parsing.js';

/** Most schema messages one follow-up lists. */
const MAX_FOLLOW_UP_MESSAGES = 10;
/** Most characters of one schema message in a follow-up. */
const MAX_FOLLOW_UP_MESSAGE_CHARS = 300;
/** Most follow-ups one run's record keeps (each further one is still sent). */
const MAX_RECORDED_FOLLOW_UPS = 16;
/** Most of one follow-up's text the run's record keeps, in UTF-8 bytes. */
const MAX_RECORDED_TEXT_BYTES = 8_192;

/** What a final reply is worth to a task with an output schema. */
export type ReplyJudgement =
  | { readonly fits: true }
  | {
      readonly fits: false;
      readonly reason: 'no_json' | 'schema_mismatch';
      /** The reply had no text at all. */
      readonly empty: boolean;
      /** The schema's messages about the value, worded without the value (see `validateJsonValue`). */
      readonly messages: readonly string[];
    };

/**
 * Judges a final reply as the run's finish will: the JSON value it ends with (`structuredOutputOf`)
 * checked against `schema` by the validator `tasks@1` uses, so a reply judged to fit is one
 * `completeTask` takes. The messages never quote the value: they go back to the agent as a prompt.
 */
export function judgeReply(schema: JsonSchema, reply: string): ReplyJudgement {
  const structured = structuredOutputOf(reply);
  if (structured === undefined) {
    return { fits: false, reason: 'no_json', empty: reply.trim().length === 0, messages: [] };
  }
  const messages = validateJsonValue(schema, structured.value, '$', { quoteValues: false });
  return messages.length === 0 ? { fits: true } : { fits: false, reason: 'schema_mismatch', empty: false, messages };
}

/**
 * The follow-up prompt for a reply that does not fit: only the executor's own words and at most
 * `MAX_FOLLOW_UP_MESSAGES` schema messages, each cut to `MAX_FOLLOW_UP_MESSAGE_CHARS`. It holds no
 * text of the task (the agent has the schema from its prompt) and none of the agent's.
 */
export function replyFollowUpPrompt(judgement: Exclude<ReplyJudgement, { readonly fits: true }>): string {
  const why =
    judgement.reason === 'schema_mismatch'
      ? 'its JSON value does not match the schema'
      : judgement.empty
        ? 'the reply was empty'
        : 'it held no JSON value';
  const lines = [
    `[follow-up from the platform] Your final reply did not end with a JSON value that fits the output schema of your task: ${why}.`,
  ];
  if (judgement.reason === 'schema_mismatch') {
    const unique = [...new Set(judgement.messages)];
    for (const message of unique.slice(0, MAX_FOLLOW_UP_MESSAGES)) {
      lines.push(
        `- ${message.length > MAX_FOLLOW_UP_MESSAGE_CHARS ? `${message.slice(0, MAX_FOLLOW_UP_MESSAGE_CHARS - 1)}…` : message}`
      );
    }
    if (unique.length > MAX_FOLLOW_UP_MESSAGES) lines.push(`- (${unique.length - MAX_FOLLOW_UP_MESSAGES} more not shown)`);
  }
  lines.push(
    'Reply again now: end your reply with one JSON value that matches the output schema in your task, ' +
      'in a ```json fenced block or as the whole reply, with nothing after it. ' +
      'The work you already did is kept; do not start it again.'
  );
  return lines.join('\n');
}

/** How the run records what it sent: as live updates are recorded. */
export interface ReplyFollowUpRecording {
  /** Whether the run's capture level keeps content: else only a digest of the text is kept. */
  readonly allowContent: boolean;
  readonly redact: (text: string) => string;
}

/**
 * The run's `finalReplyCheck` for a task with an output schema (`replyFollowUps`): a reply that does
 * not fit gets a follow-up in the same session, up to `maxFollowUps`. Each follow-up the driver sent
 * is recorded on the run's checkpoint (`executorState.replyFollowUps`), in its trajectory and as a
 * `cli.reply_follow_up` span: the agent's stream need not echo a prompt. A follow-up is one more
 * model turn, so before one is asked for `stopped` says whether the run may still go on (its budget
 * may have been spent by the turn that just ended).
 */
export function createReplyCheck(
  cliRun: CliRun,
  schema: JsonSchema,
  maxFollowUps: number,
  recording: ReplyFollowUpRecording,
  stopped: () => Promise<boolean>
): CliFinalReplyCheck {
  const { rt, ctx, step } = cliRun;
  // What the check said last: the follow-up the driver sends next is the one it wrote.
  let last: Exclude<ReplyJudgement, { readonly fits: true }> | undefined;
  return {
    maxFollowUps,
    async check(reply: string): Promise<CliFinalReplyVerdict> {
      const judgement = judgeReply(schema, reply);
      if (judgement.fits || (await stopped())) {
        last = undefined;
        return { fine: true };
      }
      last = judgement;
      return { fine: false, followUp: replyFollowUpPrompt(judgement) };
    },
    async onFollowUp({ n, prompt }) {
      const sha256 = sha256Hex(prompt);
      const reason = last?.reason ?? 'no_json';
      const errorCount = last?.reason === 'schema_mismatch' ? last.messages.length : undefined;
      if (cliRun.replyFollowUps.length < MAX_RECORDED_FOLLOW_UPS) {
        const text = recording.allowContent ? truncateUtf8Bytes(recording.redact(prompt), MAX_RECORDED_TEXT_BYTES) : undefined;
        cliRun.replyFollowUps.push({
          step,
          n,
          reason,
          ...(errorCount !== undefined ? { errorCount } : {}),
          sha256,
          ...(text !== undefined ? { text } : {}),
        });
      }
      await rt.handles.withSpan(ctx, CLI_REPLY_FOLLOW_UP_SPAN, async (span) => {
        span.setAttributes({ step, n, reason, ...(errorCount !== undefined ? { errorCount } : {}), sha256 });
      });
    },
  };
}
