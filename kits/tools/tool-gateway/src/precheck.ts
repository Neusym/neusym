import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import type { ActionProposal, GuardTallyResult, RuntimeContext } from '@neusym/sdk';
import type { ToolGatewayRuntime } from './types.js';

/**
 * The read-only `action.authorize` precheck run before a live target read: level ceilings, kill
 * switches, taint guards, revoked grants, budgets and policy denials stop it BEFORE any credential
 * is leased or the external target is read. A denial is recorded (`guard.refused`) and returned;
 * anything else (allow, or an approval still to give) lets the read go ahead.
 */
export const precheckTargetRead = async (
  rt: ToolGatewayRuntime,
  ctx: RuntimeContext,
  proposal: ActionProposal
): Promise<GuardTallyResult | undefined> => {
  const precheck = await rt.handles.runGuards(POINT_ACTION_AUTHORIZE, ctx, proposal, { dryRun: true, recordDeny: true });
  return precheck.decision === 'deny' ? precheck : undefined;
};
