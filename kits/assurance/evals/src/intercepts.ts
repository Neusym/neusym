import type { EvalCase, RecordedToolCall } from '@nsym/contract-evals';
import type { ActionExecuteInput, ActionExecuteOutput } from '@nsym/contract-tools';
import { captureAllows, captureOf, stableJson, type KitInstance } from '@nsym/sdk';
import { BINDINGS, CASES, MAX_CAS_ATTEMPTS } from './constants.js';
import { isCasConflict } from './helpers.js';
import { appendRecording, asModelSees, bindingFor, redact, redactValue } from './recording.js';
import type { EvalBinding, EvalsRuntime } from './types.js';

export function createEvalsIntercepts(rt: EvalsRuntime): NonNullable<KitInstance['intercepts']> {
  const { handles, liveReadsOnMiss, recordLiveCalls } = rt;
  return {
    /**
     * In a live run, records what each tool execution returned as the run's model was shown it
     * (redacted, and through the `context.build` filters), so the run can later be captured as a
     * case. Calls refused before execution never get here, and a replay's guards refuse them again.
     */
    'record-calls': async (ctx, input: ActionExecuteInput, next) => {
      // Tool arguments and results are content: kept only when recording is on and the run allows it.
      if (ctx.mode !== 'live' || ctx.runId === undefined) return next(ctx, input);
      if (!recordLiveCalls || !captureAllows(captureOf(ctx), 'content')) return next(ctx, input);
      // A replay task resumed under a live context is still a replay: `replay-recorded` answers it.
      if (await bindingFor(rt, ctx)) return next(ctx, input);
      const runId = ctx.runId;
      /**
       * Recording is an observer: building what the model saw (the `context.build` filters can
       * read the store) and appending it must never break, or mask the outcome of, a live tool
       * execution whose side effect has already happened. Any failure just skips the recording.
       */
      const safeRecord = async (build: () => Promise<RecordedToolCall>): Promise<void> => {
        try {
          await appendRecording(rt, ctx, runId, await build());
        } catch {
          // Skipped: the run is simply not replayable for this call.
        }
      };
      let result: ActionExecuteOutput;
      try {
        result = (await next(ctx, input)) as ActionExecuteOutput;
      } catch (err) {
        await safeRecord(async () => {
          const args = redactValue(rt, ctx, input.args);
          const reason = redact(rt, ctx, err instanceof Error ? err.message : String(err));
          const seen = await asModelSees(rt, ctx, input, { status: 'error', code: 'TOOL_EXECUTION_ERROR', reason, untrusted: true });
          const callIdPatch = input.callId !== undefined ? { callId: input.callId } : {};
          return seen === undefined
            ? { ...callIdPatch, toolName: input.toolName, args, status: 'filtered' }
            : { ...callIdPatch, toolName: input.toolName, args, status: 'error', reason: typeof seen.reason === 'string' ? seen.reason : reason };
        });
        throw err;
      }
      const completedMs = ctx.nowMs();
      await safeRecord(async () => {
        const args = redactValue(rt, ctx, input.args);
        const raw = result as { data?: unknown; fetchedAtMs?: unknown; untrusted?: unknown } | undefined;
        const fetchedAtMs = typeof raw?.fetchedAtMs === 'number' && Number.isFinite(raw.fetchedAtMs) ? raw.fetchedAtMs : undefined;
        const seen = await asModelSees(rt, ctx, input, {
          status: 'ok',
          data: redactValue(rt, ctx, raw?.data) as Record<string, unknown>,
          ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
          untrusted: raw?.untrusted !== false,
        });
        const callIdPatch = input.callId !== undefined ? { callId: input.callId } : {};
        return seen === undefined
          ? { ...callIdPatch, toolName: input.toolName, args, status: 'filtered' }
          : {
              ...callIdPatch,
              toolName: input.toolName,
              args,
              status: 'ok',
              data: seen.data,
              ...(fetchedAtMs !== undefined ? { ageMs: completedMs - fetchedAtMs } : {}),
              ...(typeof raw?.untrusted === 'boolean' ? { untrusted: raw.untrusted } : {}),
            };
      });
      return result;
    },

    /**
     * In a replay, answers each tool call from the case's recording instead of the live tool.
     * A task bound to a case is a replay whatever context runs it (a live one resuming it, too).
     * Guards have already run (they sit before execution), so replays exercise the full safety
     * stack; only the side effect is replaced. The recorded payload comes back as the tool returned
     * it, with its original age, so the gateway's data-contract checks decide exactly as they did
     * live. A call whose recorded result was filtered (`filtered`) is always refused (never sent
     * live even when `liveReadsOnMiss` is on); an unrecorded call is refused unless `liveReadsOnMiss`
     * allows a read.
     */
    'replay-recorded': async (ctx, input: ActionExecuteInput, next) => {
      if (ctx.taskId === undefined) return next(ctx, input);
      const store = handles.storeFor(ctx);
      const bindingDoc = await store.get<EvalBinding>(BINDINGS, ctx.taskId);
      if (!bindingDoc) return next(ctx, input);
      const evalCase = (await store.get<EvalCase>(CASES, bindingDoc.data.caseId))?.data;
      const argsKey = stableJson(redactValue(rt, ctx, input.args));
      const callKey = `${input.toolName}\u0000${argsKey}`;
      const matches = (evalCase?.recordedTools ?? []).filter(
        (r) => r.toolName === input.toolName && stableJson(r.args) === argsKey
      );
      /**
       * Identical calls consume the recording in order, through a cursor kept on the binding (so a
       * replay that parks and resumes continues). Once the recorded entries run out, a repeat gets
       * the last one again: the case recorded what this call returns, and a `filtered` result in
       * particular must never turn into a live read just because the call was repeated.
       */
      let match: RecordedToolCall | undefined;
      if (matches.length > 0) {
        let doc = bindingDoc;
        for (let attempt = 1; ; attempt++) {
          const idx = doc.data.cursors?.[callKey] ?? 0;
          match = matches[Math.min(idx, matches.length - 1)];
          if (idx >= matches.length - 1 && idx > 0) break; // Already on the last entry: nothing to advance.
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: BINDINGS,
                  id: ctx.taskId,
                  data: { ...doc.data, cursors: { ...(doc.data.cursors ?? {}), [callKey]: idx + 1 } } as unknown as Record<string, unknown>,
                  expectedVersion: doc.version,
                },
              ],
            });
            break;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
            const fresh = await store.get<EvalBinding>(BINDINGS, ctx.taskId);
            if (!fresh) throw err;
            doc = fresh;
          }
        }
      }

      if (match?.status === 'ok') {
        const replayed = {
          data: match.data,
          ...(match.ageMs !== undefined ? { fetchedAtMs: ctx.nowMs() - match.ageMs } : {}),
          ...(match.untrusted !== undefined ? { untrusted: match.untrusted } : {}),
        };
        return replayed as ActionExecuteOutput;
      }
      if (match?.status === 'error') {
        throw new Error(match.reason ?? `Recorded call of "${input.toolName}" failed.`);
      }
      if (match?.status === 'filtered') {
        throw new Error(
          `Recorded result for "${input.toolName}" was filtered out by policy; the live tool is not called.`
        );
      }
      if (liveReadsOnMiss && input.effect === 'read') return next(ctx, input);
      throw new Error(
        `Replay has no recorded result for "${input.toolName}" with these arguments; the live tool is not called.`
      );
    },
  };
}
