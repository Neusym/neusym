import assert from 'node:assert/strict';
import type {
  A2aAgentCard,
  A2aMessage,
  A2aTask,
  A2aTaskState,
} from '@neusym/contract-a2a-transport';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const A2A_PORT = 'a2a@1' as const;

export const A2A_CONTRACT: PortContract = {
  port: A2A_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_A2A_TASK_DISPATCHED = 'a2a.task_dispatched' as const;
export const EVENT_A2A_TASK_SETTLED = 'a2a.task_settled' as const;

export const A2A_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export const A2A_DELEGATE_TOOL = 'a2a.delegate' as const;

export const CODE_A2A_INBOUND_DISABLED = 'A2A_INBOUND_DISABLED' as const;
export const CODE_A2A_INVALID_REQUEST = 'A2A_INVALID_REQUEST' as const;
export const CODE_A2A_EXCHANGE_NOT_FOUND = 'A2A_EXCHANGE_NOT_FOUND' as const;
export const CODE_A2A_BUDGET_BLOCKED = 'A2A_BUDGET_BLOCKED' as const;
/**
 * An earlier outbound dispatch under the same idempotency key was recorded but its outcome never
 * came back (the send timed out or the process stopped), and the peer does not report the task.
 * The bridge refuses to send it again; use a new idempotency key to send deliberately.
 */
export const CODE_A2A_DISPATCH_UNKNOWN = 'A2A_DISPATCH_UNKNOWN' as const;
/**
 * `delegateOutboundTask` refused: delegating sends work and data to another system, an `execute`
 * action, so it runs only as the bridge's own `a2a.delegate` tool through tools@1, and that tool is
 * not the bridge's (no tools@1, or another kit registered the name).
 */
export const CODE_A2A_DELEGATION_UNGUARDED = 'A2A_DELEGATION_UNGUARDED' as const;

export type A2aExchangeDirection = 'inbound' | 'outbound';

export interface A2aExchangeRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly direction: A2aExchangeDirection;
  readonly peerId: string;
  readonly externalTaskId: string;
  readonly contextId?: string;
  readonly localTaskId?: string;
  readonly state: A2aTaskState;
  readonly cardSha256?: string;
  readonly remoteTask?: A2aTask;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AdmitInboundA2aTaskInput {
  readonly externalTaskId: string;
  readonly contextId?: string;
  readonly peerId?: string;
  readonly message: A2aMessage;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DelegateOutboundA2aInput {
  readonly peerId: string;
  readonly idempotencyKey?: string;
  readonly contextId?: string;
  readonly prompt: string;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
}

export interface DelegateOutboundA2aResult {
  readonly exchange: A2aExchangeRecord;
  readonly remoteTask: A2aTask;
  readonly cardSha256: string;
  readonly untrusted: true;
}

export interface A2aTaskEventPayload {
  readonly exchangeId: string;
  readonly direction: A2aExchangeDirection;
  readonly peerId: string;
  readonly externalTaskId: string;
  readonly localTaskId?: string;
  readonly state: A2aTaskState;
}

export interface A2aPort {
  getAgentCard(ctx: RuntimeContext): Promise<A2aAgentCard>;
  admitInboundTask(ctx: RuntimeContext, input: AdmitInboundA2aTaskInput): Promise<A2aTask>;
  getInboundTaskStatus(ctx: RuntimeContext, externalTaskId: string): Promise<A2aTask | undefined>;
  cancelInboundTask(ctx: RuntimeContext, externalTaskId: string): Promise<A2aTask | undefined>;
  /**
   * Delegates a task to an allowlisted peer. It is an `execute` action, so it always runs as the
   * provider's `a2a.delegate` tool through tools@1 (level ceiling, `action.authorize` guards,
   * approvals, `action.execute` intercepts), never around them: a refusal there rejects with its
   * code (and `status`, `decidedBy`, `wait`), and without that tool it rejects with
   * `A2A_DELEGATION_UNGUARDED`.
   */
  delegateOutboundTask(ctx: RuntimeContext, input: DelegateOutboundA2aInput): Promise<DelegateOutboundA2aResult>;
  listExchanges(ctx: RuntimeContext, direction?: A2aExchangeDirection): Promise<readonly A2aExchangeRecord[]>;
}

export interface A2aContractFixture {
  readonly a2a: A2aPort;
  readonly ctx: RuntimeContext;
  readonly otherTenantCtx: RuntimeContext;
  readonly peerId: string;
  cleanup?: () => Promise<void> | void;
}

export interface A2aContractCase {
  readonly name: string;
  run(): Promise<void>;
}

export function buildA2aContractCases(
  createFixture: () => Promise<A2aContractFixture> | A2aContractFixture
): readonly A2aContractCase[] {
  return [
    {
      name: 'serves a sanitized A2A v1.0 Agent Card',
      run: async () => {
        const f = await createFixture();
        try {
          const card = await f.a2a.getAgentCard(f.ctx);
          assert.equal(card.protocolVersion, '1.0');
          assert.ok(card.name.length > 0);
          assert.ok(Array.isArray(card.skills));
        } finally {
          await f.cleanup?.();
        }
      },
    },
    {
      name: 'admits inbound A2A tasks idempotently with tenant isolation and supports status/cancel',
      run: async () => {
        const f = await createFixture();
        try {
          const first = await f.a2a.admitInboundTask(f.ctx, {
            externalTaskId: 'ext-in-1',
            contextId: 'ctx-1',
            message: { role: 'user', parts: [{ kind: 'text', text: 'Analyze payload' }] },
          });
          const dup = await f.a2a.admitInboundTask(f.ctx, {
            externalTaskId: 'ext-in-1',
            contextId: 'ctx-1',
            message: { role: 'user', parts: [{ kind: 'text', text: 'Analyze payload' }] },
          });
          assert.equal(first.id, 'ext-in-1');
          assert.equal(dup.id, first.id);

          assert.equal(await f.a2a.getInboundTaskStatus(f.otherTenantCtx, 'ext-in-1'), undefined);
          const status = await f.a2a.getInboundTaskStatus(f.ctx, 'ext-in-1');
          assert.ok(status);
          assert.equal(status.id, 'ext-in-1');

          const canceled = await f.a2a.cancelInboundTask(f.ctx, 'ext-in-1');
          assert.ok(canceled);
          assert.equal(canceled.status.state, 'canceled');
        } finally {
          await f.cleanup?.();
        }
      },
    },
    {
      name: 'delegates outbound tasks to pinned allowlisted peer and marks response untrusted',
      run: async () => {
        const f = await createFixture();
        try {
          const out = await f.a2a.delegateOutboundTask(f.ctx, {
            peerId: f.peerId,
            idempotencyKey: 'out-1',
            prompt: 'Inspect status',
          });
          assert.equal(out.untrusted, true);
          assert.equal(out.exchange.direction, 'outbound');
          assert.equal(out.exchange.peerId, f.peerId);
          assert.ok(out.remoteTask.id.length > 0);
        } finally {
          await f.cleanup?.();
        }
      },
    },
  ];
}
