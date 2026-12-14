import {
  EVENT_STANDING_SEAL_CHANGED,
  type StandingSealChangedPayload,
  type StandingSealRecord,
} from '@neusym/contract-grants';
import { StoreError, type RuntimeContext } from '@neusym/sdk';
import { ACTION_GATE_KIT } from './constants.js';

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export function matchesTool(tools: readonly string[], toolName: string): boolean {
  return tools.includes('*') || tools.includes(toolName);
}

/** The `standing_seal.changed` event for `seal`: ids, label, policy and coverage, nothing else. */
export function sealChangedEvent(ctx: RuntimeContext, seal: StandingSealRecord, action: StandingSealChangedPayload['action']) {
  const payload: StandingSealChangedPayload = {
    sealId: seal.id,
    action,
    workKind: seal.workKind,
    policyVersion: seal.policyVersion,
    tools: seal.tools,
    effects: seal.effects,
  };
  return { type: EVENT_STANDING_SEAL_CHANGED, source: ACTION_GATE_KIT.id, traceId: ctx.traceId, payload };
}
