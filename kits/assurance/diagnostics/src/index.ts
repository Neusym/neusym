import { BUDGET_EVENTS } from '@neusym/contract-budget';
import { CONVERGENCE_EVENTS, HALT_SAME_SAW_REPEATED } from '@neusym/contract-convergence';
import {
  DIAGNOSTICS_CONTRACT,
  DIAGNOSTICS_EVENTS,
  DIAGNOSTICS_PORT,
  type AutoDefectRulesConfig,
} from '@neusym/contract-diagnostics';
import { PLATFORM_EVENTS } from '@neusym/contract-events';
import { EXECUTOR_EVENTS, HALT_LOOP_DETECTED } from '@neusym/contract-executor';
import { INTAKE_EVENTS } from '@neusym/contract-intake';
import { PLANNER_EVENTS } from '@neusym/contract-planner';
import { REVIEW_EVENTS } from '@neusym/contract-review';
import { SAGA_EVENTS } from '@neusym/contract-saga';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_EVENTS } from '@neusym/contract-tasks';
import { TOOLS_EVENTS } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { DIAGNOSTICS_KIT } from './constants.js';
import { createDiagnosticsEvents } from './events.js';
import { createDiagnosticsPort } from './port.js';
import {
  buildRunReceipt,
  DEFAULT_RUN_BUDGET_USD,
  formatRunReceiptLine,
  type BuildRunReceiptOptions,
  type RunReceipt,
} from './receipt.js';
import type { AutoDefectRulesRuntime, DiagnosticsRuntime } from './types.js';

export { classifyRun } from './classification.js';
export { DIAGNOSTICS_KIT } from './constants.js';

export {
  buildRunReceipt,
  DEFAULT_RUN_BUDGET_USD,
  formatRunReceiptLine,
  type BuildRunReceiptOptions,
  type RunReceipt,
};

export const diagnosticsKit: KitDefinition = {
  manifest: DIAGNOSTICS_KIT,
  contracts: {
    ports: [DIAGNOSTICS_CONTRACT, REDACTOR_CONTRACT],
    events: [
      ...TASKS_EVENTS,
      ...EXECUTOR_EVENTS,
      ...TOOLS_EVENTS,
      ...INTAKE_EVENTS,
      ...PLATFORM_EVENTS,
      ...DIAGNOSTICS_EVENTS,
      ...BUDGET_EVENTS,
      ...CONVERGENCE_EVENTS,
      ...PLANNER_EVENTS,
      ...REVIEW_EVENTS,
      ...SAGA_EVENTS,
    ],
  },
  create(handles, config) {
    const maxListedRuns = config.maxListedRuns as number;
    const maxListedSessions = config.maxListedSessions as number;
    const rawAutoRules = config.autoDefectRules as AutoDefectRulesConfig | undefined;
    const autoDefectRules: AutoDefectRulesRuntime = {
      enabled: rawAutoRules !== undefined && rawAutoRules.enabled !== false,
      haltCodes: new Set(
        rawAutoRules?.haltCodes ?? [HALT_SAME_SAW_REPEATED, HALT_LOOP_DETECTED]
      ),
      guardRefusalThreshold: Math.max(1, rawAutoRules?.guardRefusalThreshold ?? 3),
      toolFailureThreshold: Math.max(1, rawAutoRules?.toolFailureThreshold ?? 2),
      modelErrorThreshold: Math.max(1, rawAutoRules?.modelErrorThreshold ?? 2),
      onMcpSchemaDrift: rawAutoRules?.onMcpSchemaDrift !== false,
      onPlanStepFailed: rawAutoRules?.onPlanStepFailed !== false,
      onBudgetExceeded: rawAutoRules?.onBudgetExceeded !== false,
      onReviewRejected: rawAutoRules?.onReviewRejected !== false,
      onSagaCompensationFailed: rawAutoRules?.onSagaCompensationFailed !== false,
      emitRecoveredRuns: rawAutoRules?.emitRecoveredRuns === true,
    };

    const rt: DiagnosticsRuntime = {
      handles,
      maxListedRuns,
      maxListedSessions,
      autoDefectRules,
    };
    const port = createDiagnosticsPort(rt);

    return {
      ports: { [DIAGNOSTICS_PORT]: port },
      events: createDiagnosticsEvents(rt),
    };
  },
};

export function createDiagnosticsKit(): KitDefinition {
  return diagnosticsKit;
}

export default diagnosticsKit;
