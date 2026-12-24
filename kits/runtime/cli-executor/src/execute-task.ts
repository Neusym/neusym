import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import {
  BLACKBOARD_PORT,
  CODE_RESOURCE_LOCK_CONFLICT,
  parseLeaseTarget,
  type BlackboardPort,
} from '@neusym/contract-blackboard';
import { BUDGET_PORT, budgetScopeFor, type BudgetPort } from '@neusym/contract-budget';
import {
  CLI_HARNESS_CAPABILITY_REPLY_FOLLOW_UPS,
  CLI_HARNESS_PORT,
  CODE_CLI_HARNESS_FAILED,
  CODE_CLI_HARNESS_TIMEOUT,
  CODE_CLI_PROVIDER_LIMIT,
  CODE_CLI_SESSION_SOURCE_MISSING,
  type CliHarnessDriver,
  type CliHarnessRunResult,
} from '@neusym/contract-cli-harness';
import { HALT_LEASE_LOST } from '@neusym/contract-executor';
import {
  CODE_SESSION_NOT_FOUND,
  RUNNER_PORT,
  type RunnerDriver,
  type RunnerOpenSessionRequest,
  type RunnerSessionHandle,
} from '@neusym/contract-runner';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { RELEASES_PORT, type ReleasesPort } from '@neusym/contract-releases';
import {
  CODE_COMPLETION_DENIED,
  CODE_OUTPUT_SCHEMA_INVALID,
  TASKS_PORT,
  TERMINAL_TASK_STATUSES,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
  type ToolObservation,
} from '@neusym/contract-tasks';
import {
  CODE_FENCE_STALE,
  composeAgentInstructions,
  getRunManifest,
  isFenceStale,
  mergeHarnessArtifactRefs,
  pinAgentDefForRun,
} from '@neusym/lib-kit-helpers';
import { captureAllows, sha256Hex, type KitDriverPort, type RuntimeContext } from '@neusym/sdk';
import { loadPreApplyArchives } from './archives.js';
import { snapshot, type CliRun } from './cli-run.js';
import {
  ARCHIVE_CONTENT_TYPE,
  CLI_EXECUTOR_KIT,
  CLI_OBSERVATION_TOOL,
  CLI_RUN_SPAN,
  CODE_CLI_LEASE_INVALID,
  CODE_CLI_LEASE_REQUIRED,
  CODE_CLI_LEASE_SCOPE_VIOLATION,
  CODE_CLI_SESSION_IMAGE_NOT_ALLOWED,
  CODE_CLI_SESSION_MOUNTS_NOT_ALLOWED,
  CODE_INVALID_ARCHIVE_ARTIFACT,
  MAX_FAILURE_DETAIL_BYTES,
  RAW_STREAM_CONTENT_TYPE,
} from './constants.js';
import { createEventHandler } from './events.js';
import { acquireRunLease } from './lease.js';
import { leaseScopeViolations } from './lease-scope.js';
import {
  deterministicSessionRefusal,
  errorCodeOf,
  parseLeaseSpec,
  parseSessionSource,
  readState,
  sessionSourceNamesImage,
  sessionSourceNamesMounts,
  structuredOutputOf,
  truncateUtf8Bytes,
} from './parsing.js';
import { buildCliPrompt } from './prompt.js';
import { createReplyCheck } from './reply-check.js';
import { activeProviderLimit, holdForReplyTextLimit, recordProviderLimit, requeueForProviderLimit } from './provider-limit.js';
import { pinRunManifest } from './run-manifest.js';
import { buildRunTools } from './run-tools.js';
import { createLiveUpdates } from './live-updates.js';
import { checkStep } from './step-guard.js';
import { createWatchdog } from './watchdog.js';
import type { CliExecutorRuntime, SessionRefusal, SessionSourceSpec } from './types.js';

export const executeTask = async (rt: CliExecutorRuntime, ctx: RuntimeContext, task: TaskRecord, run: RunRecord): Promise<TaskRecord> => {
  const { handles, adapter, configuredImage, timeoutMs, watchdogIntervalMs, sessionTtlMs, defaultSession, externalProxyBilling, relaySocketPath, maxRawStreamBytes, requireBlackboardLease, enforceLeasePaths, leaseTtlMs } = rt;
  const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
  const runner = handles.requirePort<KitDriverPort<RunnerDriver>>(RUNNER_PORT);
  const cliHarness = handles.requirePort<KitDriverPort<CliHarnessDriver>>(CLI_HARNESS_PORT);
  // A runner cuts every command at its own maxTimeoutMs: plan the run within it, and say so,
  // instead of letting a longer configured timeoutMs end in an unexplained kill.
  const runnerMaxTimeoutMs = (await runner.limits?.(ctx))?.maxTimeoutMs;
  const runTimeoutMs =
    runnerMaxTimeoutMs !== undefined && runnerMaxTimeoutMs < timeoutMs ? runnerMaxTimeoutMs : timeoutMs;
  const cappedNote =
    runTimeoutMs < timeoutMs
      ? ` (the runner caps a command at ${runTimeoutMs}ms; cli-executor timeoutMs is ${timeoutMs}ms: raise the runner's maxTimeoutMs to allow longer runs)`
      : '';
  const artifacts = handles.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
  const budget = handles.getPort<BudgetPort>(BUDGET_PORT);
  const blackboard = handles.getPort<BlackboardPort>(BLACKBOARD_PORT);
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);

  // 1. State format check
  const resumed = readState(run.checkpoint);
  if (!resumed) {
    return tasks.transitionTask(ctx, task.id, 'failed', {
      haltCode: 'EXECUTOR_STATE_UNRECOGNIZED',
      haltReason: `Run "${run.id}" was checkpointed in a format "${CLI_EXECUTOR_KIT.id}" does not recognise.`,
    });
  }

  // 1b. Only kit config chooses the session image (see `sessionSourceNamesImage`).
  if (sessionSourceNamesImage(task.procedureInput?.session)) {
    return tasks.transitionTask(ctx, task.id, 'failed', {
      haltCode: CODE_CLI_SESSION_IMAGE_NOT_ALLOWED,
      haltReason: `Task "${task.id}" sets procedureInput.session.image; "${CLI_EXECUTOR_KIT.id}" takes the session image from its kit config only.`,
    });
  }

  // 1b'. Only kit config mounts host folders (see `sessionSourceNamesMounts`).
  if (sessionSourceNamesMounts(task.procedureInput?.session)) {
    return tasks.transitionTask(ctx, task.id, 'failed', {
      haltCode: CODE_CLI_SESSION_MOUNTS_NOT_ALLOWED,
      haltReason: `Task "${task.id}" sets procedureInput.session.mounts; "${CLI_EXECUTOR_KIT.id}" takes session mounts from its sessionMounts config only.`,
    });
  }

  // 1c. Parse and validate optional (or required) blackboard path lease spec.
  const parsedLease = parseLeaseSpec(task.procedureInput?.lease);
  if (parsedLease.error !== undefined) {
    return tasks.transitionTask(ctx, task.id, 'failed', {
      haltCode: CODE_CLI_LEASE_INVALID,
      haltReason: parsedLease.error,
    });
  }
  if (requireBlackboardLease && parsedLease.spec === undefined) {
    return tasks.transitionTask(ctx, task.id, 'failed', {
      haltCode: CODE_CLI_LEASE_REQUIRED,
      haltReason: `Task "${task.id}" omits procedureInput.lease while cli-executor has requireBlackboardLease enabled.`,
    });
  }
  const leaseSpec = parsedLease.spec;
  if (leaseSpec?.ttlMs !== undefined && leaseSpec.ttlMs < 2 * watchdogIntervalMs) {
    return tasks.transitionTask(ctx, task.id, 'failed', {
      haltCode: CODE_CLI_LEASE_INVALID,
      haltReason: `procedureInput.lease.ttlMs (${leaseSpec.ttlMs}) must be at least twice the watchdog interval (${watchdogIntervalMs} ms).`,
    });
  }

  // 2. Pin agent definition and run manifest. As in the harness, a run that started keeps the
  //    agent definition and release its manifest pinned; else the task's own, the active one, or
  //    the candidate of an agent canary whose stage takes the task.
  const pinned = await pinAgentDefForRun(handles.storeFor(ctx), ctx, {
    task,
    runId: run.id,
    pinned: await getRunManifest(handles.storeFor(ctx), run.id),
    releases: handles.getPort<ReleasesPort>(RELEASES_PORT),
  });
  if (!pinned.ok) {
    return tasks.transitionTask(ctx, task.id, 'failed', { haltCode: 'AGENT_DEF_NOT_FOUND', haltReason: pinned.reason });
  }
  const { agentDef: pinnedAgentDef, releaseId: pinnedReleaseId } = pinned;

  const instructions = composeAgentInstructions(pinnedAgentDef);
  const instructionsSha256 = sha256Hex(instructions);
  const parsedTaskSession = parseSessionSource(task.procedureInput?.session);
  if (parsedTaskSession.error !== undefined) {
    return tasks.transitionTask(ctx, task.id, 'failed', {
      haltCode: CODE_INVALID_ARCHIVE_ARTIFACT,
      haltReason: parsedTaskSession.error,
    });
  }
  // Allow a task to supply only `applyArchiveArtifactId(s)` while inheriting defaultSession's workspace/baseDir.
  const taskSession = parsedTaskSession.spec;
  const sessionSource: SessionSourceSpec | undefined =
    taskSession !== undefined
      ? taskSession.workspace === undefined && taskSession.baseDir === undefined && defaultSession !== undefined
        ? { ...defaultSession, ...taskSession }
        : taskSession
      : defaultSession;
  const manifestId = await pinRunManifest(rt, ctx, task, run, pinnedAgentDef, pinnedReleaseId);

  const step = run.checkpoint.step;
  const cliRun: CliRun = {
    rt,
    ctx,
    task,
    run,
    tasks,
    budget,
    blackboard,
    pinnedAgentDef,
    pinnedReleaseId,
    manifestId,
    step,
    traceId: resumed.traceId ?? ctx.traceId,
    observations: [...(run.checkpoint.observations ?? [])],
    baseDigestSha256: resumed.baseDigestSha256,
    activeHarnessRefs: mergeHarnessArtifactRefs(
      resumed.activeHarnessRefs ?? [],
      pinnedAgentDef !== undefined
        ? [{ kind: 'agent_def', id: pinnedAgentDef.id, version: pinnedAgentDef.version, step, untrusted: false }]
        : []
    ),
    cliToolCalls: [...(resumed.cliToolCalls ?? [])],
    liveUpdates: [...(resumed.liveUpdates ?? [])],
    replyFollowUps: [...(resumed.replyFollowUps ?? [])],
    streamBlobSha256: resumed.streamBlobSha256,
    tokenRequeues: resumed.tokenRequeues,
    leaseRequeues: resumed.leaseRequeues,
    limitRequeues: resumed.limitRequeues,
    totalInputTokens: run.checkpoint.usage?.inputTokens ?? 0,
    totalOutputTokens: run.checkpoint.usage?.outputTokens ?? 0,
    totalCostUsd: run.checkpoint.usage?.costUsd ?? 0,
    totalModelCalls: run.checkpoint.usage?.modelCalls ?? 0,
    seenModelIds: new Set<string>(run.checkpoint.usage?.modelIds ?? []),
    seenUsageKeys: new Set<string>(),
    heldLease: undefined,
    watchdogAbort: undefined,
  };

  await tasks.saveCheckpoint(ctx, run.id, snapshot(cliRun));

  // 3.5. A provider limit another run met for this adapter still holds: wait it out without a
  //      session, a lease or a reservation (a limit costs one failed turn, not one per task).
  const knownLimit = await activeProviderLimit(cliRun);
  if (knownLimit !== undefined) {
    return requeueForProviderLimit(
      cliRun,
      knownLimit.untilMs,
      `Adapter "${adapter}" met a provider limit (run "${knownLimit.runId}"); runs for it wait until ${new Date(knownLimit.untilMs).toISOString()}.`
    );
  }

  // 4. Guards (`harness.step`). Unless an external proxy bills the run's model calls (and reserves
  //    each one itself), the guard reserves what the scope has left for this run, as for a harness
  //    step's model call; the run's first usage report settles it, and the `finally` below frees it.
  const refused = await checkStep(cliRun);
  if (refused) return refused;

  const claimEpoch = run.claimEpoch ?? 1;
  const budgetScopeId = budgetScopeFor({ goalId: task.goalId, scopeId: task.scopeId, taskId: task.id }) ?? task.id;
  let session: RunnerSessionHandle | undefined;
  try {
    // 5. Open runner session (validate config & pre-applied archives before acquiring blackboard lease)
    if (!sessionSource || (sessionSource.workspace === undefined && sessionSource.baseDir === undefined)) {
      return tasks.transitionTask(ctx, task.id, 'failed', {
        haltCode: CODE_CLI_SESSION_SOURCE_MISSING,
        haltReason: `Task "${task.id}" has no procedureInput.session and cli-executor has no defaultSession configured.`,
      });
    }
    if (!runner.openSession || !runner.exportSessionArchive || !runner.closeSession) {
      return tasks.transitionTask(ctx, task.id, 'failed', {
        haltCode: 'RUNNER_SESSIONS_UNSUPPORTED',
        haltReason: 'Bound runner@1 driver does not support persistent sessions.',
      });
    }

    const loadedArchives = await loadPreApplyArchives(cliRun, artifacts, sessionSource);
    if ('refused' in loadedArchives) return loadedArchives.refused;
    const { preApplyArchives, preAppliedEntries, preAppliedMayBeAbsent } = loadedArchives;

    // 4.5. Acquire blackboard path lease (when configured or supplied in procedureInput.lease)
    const effectiveLeaseTtlMs = leaseSpec !== undefined ? (leaseSpec.ttlMs ?? leaseTtlMs) : undefined;
    const leaseRefused = await acquireRunLease(cliRun, leaseSpec, effectiveLeaseTtlMs);
    if (leaseRefused) return leaseRefused;

    // 4.6. Context build, after the lease: `blackboard-live-sync` adds peers' frozen contracts and
    //      notes only on scopes the run already leases, so a prompt built before it would carry none.
    //      The CLI agent gets no other context during the run.
    const builtPrompt = await buildCliPrompt(handles, ctx, task, step);
    const fullPrompt = builtPrompt.prompt;
    if (builtPrompt.activeHarnessRefs.length > 0) {
      cliRun.activeHarnessRefs = mergeHarnessArtifactRefs(cliRun.activeHarnessRefs, builtPrompt.activeHarnessRefs);
    }

    const openReq: RunnerOpenSessionRequest = {
      sessionKey: run.id,
      claimEpoch,
      runId: run.id,
      taskId: task.id,
      budgetScopeId,
      traceId: ctx.traceId,
      ...(sessionSource.workspace !== undefined ? { workspace: sessionSource.workspace } : {}),
      ...(sessionSource.baseDir !== undefined ? { baseDir: sessionSource.baseDir } : {}),
      ...(sessionSource.excludeDirs !== undefined ? { excludeDirs: sessionSource.excludeDirs } : {}),
      ...(sessionSource.replaceDefaultExcludes !== undefined
        ? { replaceDefaultExcludes: sessionSource.replaceDefaultExcludes }
        : {}),
      ...(sessionSource.excludePatterns !== undefined ? { excludePatterns: sessionSource.excludePatterns } : {}),
      ...(sessionSource.exportIgnoreDirs !== undefined ? { exportIgnoreDirs: sessionSource.exportIgnoreDirs } : {}),
      ...(preApplyArchives.length === 1
        ? { applyArchive: preApplyArchives[0] }
        : preApplyArchives.length > 1
          ? { applyArchives: preApplyArchives }
          : {}),
      ...(sessionSource.archiveConflictStrategy !== undefined
        ? { archiveConflictStrategy: sessionSource.archiveConflictStrategy }
        : {}),
      ...(configuredImage !== undefined ? { image: configuredImage } : {}),
      ...(rt.sessionMounts.length > 0 ? { mounts: rt.sessionMounts } : {}),
      onTakeover: 'reset',
      ...(cliRun.baseDigestSha256 !== undefined ? { expectedBaseDigestSha256: cliRun.baseDigestSha256 } : {}),
      ...(relaySocketPath !== undefined ? { relaySocketPath } : {}),
      ttlMs: sessionTtlMs,
    };

    const allowContent = captureAllows(ctx.capture, 'content');
    const redact = (text: string): string => (secrets ? secrets.redactText(ctx, text) : text);

    const isClaimStillOurs = async (): Promise<boolean> => {
      if (run.claimEpoch === undefined) return true;
      const liveRun = await tasks.getRun(ctx, run.id);
      return liveRun !== undefined && liveRun.status === 'running' && liveRun.claimEpoch === run.claimEpoch;
    };

    /**
     * Ends the task `failed` for a refusal a retry would repeat (see `DETERMINISTIC_SESSION_CODES`).
     * The transition is fenced on our claim, so a run another worker took over throws `LEASE_LOST`.
     */
    const failForRefusal = async (refusal: SessionRefusal, phase: string): Promise<TaskRecord> => {
      try {
        return await tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: refusal.code,
          haltReason: redact(`${phase}: ${refusal.message}`),
        });
      } catch (err) {
        if (isFenceStale(err)) {
          throw Object.assign(new Error('Run claim superseded while failing the task.'), { code: HALT_LEASE_LOST });
        }
        throw err;
      }
    };

    try {
      session = await runner.openSession(ctx, openReq);
    } catch (err) {
      if (isFenceStale(err)) {
        throw Object.assign(new Error('Run claim superseded while opening session.'), { code: HALT_LEASE_LOST });
      }
      const refusal = deterministicSessionRefusal(err);
      if (refusal) return failForRefusal(refusal, 'The runner refused to open the session');
      throw err;
    }

    if (cliRun.baseDigestSha256 === undefined) {
      cliRun.baseDigestSha256 = session.baseDigestSha256;
      await tasks.saveCheckpoint(ctx, run.id, snapshot(cliRun));
    }

    if (
      preApplyArchives.length > 1 &&
      (sessionSource.archiveConflictStrategy === 'text-merge-3way' ||
        sessionSource.archiveConflictStrategy === 'ast-merge-3way') &&
      cliRun.heldLease !== undefined &&
      enforceLeasePaths
    ) {
      // Snapshot the post-merge starting tree so lease checks judge only this run's own mutations.
      const preRunArchive = await runner.exportSessionArchive(ctx, {
        sessionId: session.sessionId,
        claimEpoch,
      });
      preAppliedEntries.clear();
      preAppliedMayBeAbsent.clear();
      for (const entry of preRunArchive.entries) {
        preAppliedEntries.set(entry.path, entry);
      }
    }

    let preRunSymbolLeaseFiles: Readonly<Record<string, string>> = {};
    if (
      cliRun.heldLease !== undefined &&
      cliRun.heldLease.mode === 'symbol-write' &&
      enforceLeasePaths &&
      runner.readSessionFiles
    ) {
      const leasedFilePaths = [...new Set(cliRun.heldLease.paths.map((t) => parseLeaseTarget(t).path).filter(Boolean))];
      if (leasedFilePaths.length > 0) {
        preRunSymbolLeaseFiles = await runner.readSessionFiles(ctx, {
          sessionId: session.sessionId,
          claimEpoch,
          paths: leasedFilePaths,
        });
      }
    }

    // 6 & 7. Run CLI harness with periodic watchdog + event handling
    const watchdog = createWatchdog(cliRun, budgetScopeId, effectiveLeaseTtlMs, isClaimStillOurs);

    const handleEvent = createEventHandler(cliRun, { budgetScopeId, claimEpoch, allowContent, redact });

    const watchdogTimer = setInterval(() => {
      void watchdog.check();
    }, watchdogIntervalMs);
    // Platform tools for the agent while it runs, bound to this run (stopped with the watchdog's signal).
    const runTools = buildRunTools(cliRun, watchdog.signal);
    // New context (a peer's contract or note) sent into the running turn, when configured.
    const liveUpdates =
      rt.liveUpdateIntervalMs > 0
        ? createLiveUpdates(cliRun, builtPrompt.contextItemIds, rt.liveUpdateIntervalMs, { allowContent, redact })
        : undefined;
    // A final reply with no JSON value that fits the task's outputSchema is asked for again in the
    // same session (`replyFollowUps`), by a driver that can; the turns are one run, so the archive
    // below is exported after the last one and the lease check sees every turn's files.
    const harnessCapabilities = handles.deployment.drivers.find((d) => d.port === CLI_HARNESS_PORT)?.capabilities ?? [];
    const finalReplyCheck =
      task.outputSchema !== undefined && rt.replyFollowUps > 0 && harnessCapabilities.includes(CLI_HARNESS_CAPABILITY_REPLY_FOLLOW_UPS)
        ? createReplyCheck(cliRun, task.outputSchema, rt.replyFollowUps, { allowContent, redact }, watchdog.checkNow)
        : undefined;

    let runResult: CliHarnessRunResult;
    try {
      runResult = await handles.withSpan(
        ctx,
        CLI_RUN_SPAN,
        async (span) => {
          const res = await cliHarness.run(ctx, {
            adapter,
            sessionId: session!.sessionId,
            claimEpoch,
            runId: run.id,
            taskId: task.id,
            budgetScopeId,
            traceId: ctx.traceId,
            prompt: fullPrompt,
            instructions,
            instructionsSha256,
            ...(pinnedAgentDef?.model !== undefined ? { model: pinnedAgentDef.model } : {}),
            ...(pinnedAgentDef?.effort !== undefined ? { effort: pinnedAgentDef.effort } : {}),
            timeoutMs: runTimeoutMs,
            ...(maxRawStreamBytes > 0 ? { maxOutputBytes: maxRawStreamBytes } : {}),
            signal: watchdog.signal,
            onEvent: handleEvent,
            ...(runTools !== undefined ? { runTools } : {}),
            ...(liveUpdates !== undefined ? { onSteerReady: liveUpdates.onSteerReady } : {}),
            ...(finalReplyCheck !== undefined ? { finalReplyCheck } : {}),
          });
          span.setAttributes({
            adapter: res.adapter,
            adapterVersion: res.adapterVersion,
            status: res.status,
            streamStatus: res.streamStatus,
            eventCount: res.eventCount,
            ...(res.followUps !== undefined ? { followUps: res.followUps } : {}),
          });
          if (res.status !== 'ok') span.setError(res.errorCode ?? res.status);
          return res;
        },
        { adapter, step }
      );
    } catch (err) {
      if (isFenceStale(err)) {
        throw Object.assign(new Error('Run claim superseded during CLI execution.'), { code: HALT_LEASE_LOST });
      }
      const refusal = deterministicSessionRefusal(err);
      if (refusal) return failForRefusal(refusal, 'The CLI harness refused the run');
      throw err;
    } finally {
      liveUpdates?.stop();
      watchdog.stop();
      clearInterval(watchdogTimer);
    }

    // Re-check claim before writing artifacts/checkpoints/task status
    if (cliRun.watchdogAbort?.kind === 'lease_lost' || !(await isClaimStillOurs())) {
      throw Object.assign(
        new Error(cliRun.watchdogAbort?.reason ?? `Run "${run.id}" lease lost before completion.`),
        { code: HALT_LEASE_LOST }
      );
    }

    // A provider limit is not the run's fault: its unfinished files are dropped (no archive), its
    // usage was charged as it came, and the task waits in the queue until the limit resets.
    const providerLimit =
      cliRun.watchdogAbort === undefined &&
      runResult.status === 'failed' &&
      runResult.errorCode === CODE_CLI_PROVIDER_LIMIT
        ? (runResult.providerLimit ?? { signal: 'unspecified' })
        : undefined;

    // 8. Export session archive and save artifacts (untrusted). A refusal a retry would repeat
    //    (e.g. `SESSION_ARCHIVE_TOO_LARGE`) does not throw: the run's outcome is still recorded, and
    //    a run that would otherwise complete fails with the refusal's code, because the archive is
    //    the only record of what the agent changed.
    let archiveRefusal: SessionRefusal | undefined;
    let leaseViolations: string[] = [];
    if (providerLimit === undefined) {
      try {
        const archive = await runner.exportSessionArchive(ctx, {
          sessionId: session.sessionId,
          claimEpoch,
        });
        if (cliRun.heldLease !== undefined && enforceLeasePaths) {
          leaseViolations = leaseScopeViolations(
            cliRun.heldLease,
            archive,
            preAppliedEntries,
            preAppliedMayBeAbsent,
            preRunSymbolLeaseFiles
          );
        }
        await artifacts.saveArtifact(ctx, {
          key: `session/${run.id}`,
          kind: 'evidence',
          content: JSON.stringify(archive),
          contentType: ARCHIVE_CONTENT_TYPE,
          taskId: task.id,
          runId: run.id,
          ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
          metadata: {
            format: archive.format,
            baseDigestSha256: archive.baseDigestSha256,
            resultDigestSha256: archive.resultDigestSha256,
            adapter: runResult.adapter,
            adapterVersion: runResult.adapterVersion,
            instructionsSha256,
            streamStatus: runResult.streamStatus,
            ...(leaseViolations.length > 0 ? { leaseViolationPaths: leaseViolations.slice(0, 20) } : {}),
          },
        });
      } catch (err) {
        if (isFenceStale(err)) {
          throw Object.assign(new Error('Run claim superseded while exporting session archive.'), {
            code: HALT_LEASE_LOST,
          });
        }
        archiveRefusal = deterministicSessionRefusal(err);
        if (!archiveRefusal) throw err;
      }
    }
    const archiveNote =
      archiveRefusal !== undefined ? ` The session archive was not saved (${archiveRefusal.code}).` : '';

    if (allowContent && runResult.rawStreamLog !== undefined && maxRawStreamBytes > 0) {
      const safeLog = truncateUtf8Bytes(redact(runResult.rawStreamLog), maxRawStreamBytes);
      const streamArtifact = await artifacts.saveArtifact(ctx, {
        key: `stream/${run.id}`,
        kind: 'data',
        content: safeLog,
        contentType: RAW_STREAM_CONTENT_TYPE,
        taskId: task.id,
        runId: run.id,
        ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
        metadata: {
          adapter: runResult.adapter,
          adapterVersion: runResult.adapterVersion,
          streamStatus: runResult.streamStatus,
          eventCount: runResult.eventCount,
        },
      });
      cliRun.streamBlobSha256 = streamArtifact.artifact.sha256;
    }

    if (providerLimit !== undefined && providerLimit.fromReplyText === true) {
      // The agent's own reply said so: only this task waits (see `holdForReplyTextLimit`).
      const untilMs = await holdForReplyTextLimit(cliRun, providerLimit);
      return requeueForProviderLimit(
        cliRun,
        untilMs,
        `CLI harness adapter "${runResult.adapter}" ended its turn with a limit notice (${providerLimit.signal}); this run waits until ${new Date(untilMs).toISOString()}.`
      );
    }
    if (providerLimit !== undefined) {
      const untilMs = await recordProviderLimit(cliRun, providerLimit);
      return requeueForProviderLimit(
        cliRun,
        untilMs,
        `CLI harness adapter "${runResult.adapter}" was refused for a provider limit (${providerLimit.signal}); the run waits until ${new Date(untilMs).toISOString()}.`
      );
    }

    // 8.5. The run had exclusive use of its leased paths only if it still holds the lease now: it
    //      may have lapsed between watchdog ticks, during openSession or export, or been taken.
    if (cliRun.watchdogAbort === undefined && cliRun.heldLease !== undefined && blackboard !== undefined) {
      const stillHeld = await blackboard.renewLease(ctx, cliRun.heldLease.id, effectiveLeaseTtlMs);
      // Held means the same acquisition: a provider that reused the id would show a new token.
      if (stillHeld === undefined || stillHeld.fencingToken !== cliRun.heldLease.fencingToken) {
        cliRun.watchdogAbort = {
          kind: 'blackboard_lease',
          code: CODE_RESOURCE_LOCK_CONFLICT,
          reason: `Blackboard lease "${cliRun.heldLease.id}" on scope "${cliRun.heldLease.resourceScope}" was no longer held (token ${cliRun.heldLease.fencingToken}) when the run finished.`,
        };
      } else {
        cliRun.heldLease = stillHeld;
      }
    }

    // 9. Save observation checkpoint BEFORE completeTask
    const obsId = `cli:${run.id}`;
    const failureCode =
      cliRun.watchdogAbort?.code ??
      (leaseViolations.length > 0
        ? CODE_CLI_LEASE_SCOPE_VIOLATION
        : runResult.status === 'ok'
          ? archiveRefusal?.code
          : (runResult.errorCode ?? runResult.status));
    const cliObservation: ToolObservation = {
      id: obsId,
      toolName: CLI_OBSERVATION_TOOL,
      status: failureCode === undefined ? 'ok' : 'error',
      ...(failureCode !== undefined ? { code: failureCode } : {}),
      untrusted: true,
      step,
    };
    const finalCheckpoint = snapshot(cliRun, step + 1, [cliObservation]);
    try {
      await tasks.saveCheckpoint(ctx, run.id, finalCheckpoint);
    } catch (err) {
      if (isFenceStale(err)) {
        throw Object.assign(new Error('Run claim superseded while saving final checkpoint.'), {
          code: HALT_LEASE_LOST,
        });
      }
      throw err;
    }

    // 10. Finish
    if (cliRun.watchdogAbort !== undefined) {
      return tasks.transitionTask(ctx, task.id, 'halted', {
        haltCode: cliRun.watchdogAbort.code,
        haltReason: `${cliRun.watchdogAbort.reason}${archiveNote}`,
      });
    }

    if (runResult.status === 'ok' && archiveRefusal !== undefined) {
      return failForRefusal(archiveRefusal, 'The runner refused to export the session archive');
    }

    if (leaseViolations.length > 0) {
      return tasks.transitionTask(ctx, task.id, 'failed', {
        haltCode: CODE_CLI_LEASE_SCOPE_VIOLATION,
        haltReason: redact(
          `Session modified ${leaseViolations.length} path(s) outside leased paths [${cliRun.heldLease!.paths.join(', ')}]: ${leaseViolations.slice(0, 5).join(', ')}`
        ),
      });
    }

    if (runResult.status === 'ok') {
      // A schema task completes only with the JSON value the agent's (last) reply ends with;
      // tasks@1 checks it against the schema.
      const structured = task.outputSchema !== undefined ? structuredOutputOf(runResult.output) : undefined;
      const askedAgain =
        runResult.followUps !== undefined ? ` The agent was asked again ${runResult.followUps} time(s) in the same session.` : '';
      if (task.outputSchema !== undefined && structured === undefined) {
        return tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: CODE_OUTPUT_SCHEMA_INVALID,
          haltReason: `The agent's final reply held no JSON value for the task outputSchema.${askedAgain}`,
        });
      }
      const completion = await tasks.completeTask(ctx, task.id, {
        output: runResult.output,
        ...(structured !== undefined ? { structuredOutput: structured.value } : {}),
        evidenceIds: [obsId],
        finalCheckpoint,
      });
      if (
        completion.completed ||
        TERMINAL_TASK_STATUSES.has(completion.task.status) ||
        completion.task.status === 'reconciling'
      ) {
        return completion.task;
      }
      return tasks.transitionTask(ctx, task.id, 'failed', {
        haltCode: completion.code ?? CODE_COMPLETION_DENIED,
        haltReason: `${completion.reason ?? 'Completion was refused.'}${completion.code === CODE_OUTPUT_SCHEMA_INVALID ? askedAgain : ''}`,
      });
    }

    if (runResult.status === 'timed_out') {
      return tasks.transitionTask(ctx, task.id, 'failed', {
        haltCode: CODE_CLI_HARNESS_TIMEOUT,
        haltReason: `CLI harness adapter "${runResult.adapter}" timed out after ${runTimeoutMs}ms${cappedNote}.${archiveNote}`,
      });
    }

    // What the CLI said about its failure ("Not logged in", a crash, a refused tool), redacted and
    // bounded: without it the halt reason says nothing a person can act on.
    const failureDetail =
      runResult.output !== undefined && runResult.output.trim().length > 0
        ? `: ${truncateUtf8Bytes(redact(runResult.output.trim()), MAX_FAILURE_DETAIL_BYTES)}`
        : '';
    return tasks.transitionTask(ctx, task.id, 'failed', {
      haltCode: runResult.errorCode ?? CODE_CLI_HARNESS_FAILED,
      haltReason: `CLI harness adapter "${runResult.adapter}" ended with status "${runResult.status}"${failureDetail}.${archiveNote}`,
    });
  } finally {
    // 11. Always release held blackboard lease and close session, ignoring FENCE_STALE and SESSION_NOT_FOUND
    // The lease is keyed by run id, so a worker that took this run over holds the same lease id:
    // release it only while the claim is still ours, never out from under the new holder.
    // (The run may already have ended, so only the claim epoch decides, not the run's status.)
    let ours: boolean | undefined;
    const claimIsOurs = async (): Promise<boolean> =>
      (ours ??= await tasks
        .getRun(ctx, run.id)
        .then((live) => run.claimEpoch === undefined || live?.claimEpoch === run.claimEpoch)
        .catch(() => false));
    if (cliRun.heldLease !== undefined && blackboard !== undefined) {
      if (await claimIsOurs()) await blackboard.releaseLease(ctx, cliRun.heldLease.id).catch(() => undefined);
    }
    // What the step guard reserved for the run is settled by its first usage report. A run that
    // reported none (it failed, was refused, or its CLI reports no usage) frees it here, so runs
    // sharing the scope need not wait for it to lapse. It is keyed by run id too: only while the
    // claim is ours.
    if (budget !== undefined && !externalProxyBilling && (await claimIsOurs())) {
      await budget.releaseTokenReservation(ctx, budgetScopeId).catch(() => undefined);
    }
    if (session !== undefined) {
      try {
        await runner.closeSession?.(ctx, { sessionId: session.sessionId, claimEpoch });
      } catch (err) {
        const code = errorCodeOf(err);
        if (code !== CODE_FENCE_STALE && code !== CODE_SESSION_NOT_FOUND) {
          // Best-effort cleanup on exit; never mask primary outcome.
        }
      }
    }
  }
};
