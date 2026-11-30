import assert from 'node:assert/strict';
import { sha256Hex, stableJson, type PortContract, type TenantBinding } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const A2A_TRANSPORT_PORT = 'a2a-transport@1' as const;

export const CODE_A2A_PEER_UNKNOWN = 'A2A_PEER_UNKNOWN' as const;
export const CODE_A2A_CARD_HASH_MISMATCH = 'A2A_CARD_HASH_MISMATCH' as const;
export const CODE_A2A_TASK_NOT_FOUND = 'A2A_TASK_NOT_FOUND' as const;
export const CODE_A2A_TRANSPORT_ERROR = 'A2A_TRANSPORT_ERROR' as const;
export const CODE_A2A_INSECURE_URL = 'A2A_INSECURE_URL' as const;
export const CODE_A2A_TIMEOUT = 'A2A_TIMEOUT' as const;
export const CODE_A2A_RESPONSE_TOO_LARGE = 'A2A_RESPONSE_TOO_LARGE' as const;
export const CODE_A2A_SECRET_MISSING = 'A2A_SECRET_MISSING' as const;

export const A2A_TRANSPORT_CONTRACT: PortContract = {
  port: A2A_TRANSPORT_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as Readonly<Record<string, TenantBinding>>,
  description: contractJson.description,
};

export type A2aTaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'rejected';

export type A2aPart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'data'; readonly data: Readonly<Record<string, unknown>> };

export interface A2aMessage {
  readonly messageId?: string;
  readonly role: 'user' | 'agent';
  readonly parts: readonly A2aPart[];
}

export interface A2aArtifact {
  readonly artifactId?: string;
  readonly name?: string;
  readonly description?: string;
  readonly parts: readonly A2aPart[];
}

export interface A2aTaskStatus {
  readonly state: A2aTaskState;
  readonly timestamp?: string;
  readonly message?: A2aMessage;
}

export interface A2aTask {
  readonly id: string;
  readonly contextId?: string;
  readonly status: A2aTaskStatus;
  readonly artifacts?: readonly A2aArtifact[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface A2aAgentSkill {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly tags?: readonly string[];
}

export interface A2aAgentCard {
  readonly protocolVersion: string;
  readonly name: string;
  readonly description?: string;
  readonly url: string;
  readonly version: string;
  readonly capabilities?: {
    readonly streaming?: boolean;
    readonly pushNotifications?: boolean;
    readonly stateTransitionHistory?: boolean;
  };
  readonly defaultInputModes?: readonly string[];
  readonly defaultOutputModes?: readonly string[];
  readonly skills: readonly A2aAgentSkill[];
}

export interface A2aAgentCardResult {
  readonly card: A2aAgentCard;
  readonly cardSha256: string;
}

export function computeAgentCardSha256(card: A2aAgentCard): string {
  return sha256Hex(stableJson(card));
}

export interface A2aFetchCardRequest {
  readonly tenantId?: string;
  readonly peer: string;
  readonly signal?: AbortSignal;
}

export interface A2aSendTaskRequest {
  readonly tenantId?: string;
  readonly peer: string;
  readonly taskId?: string;
  readonly contextId?: string;
  readonly message: A2aMessage;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface A2aGetTaskRequest {
  readonly tenantId?: string;
  readonly peer: string;
  readonly taskId: string;
  readonly signal?: AbortSignal;
}

export interface A2aCancelTaskRequest {
  readonly tenantId?: string;
  readonly peer: string;
  readonly taskId: string;
  readonly signal?: AbortSignal;
}

export interface A2aTransportDriver {
  fetchAgentCard(request: A2aFetchCardRequest): Promise<A2aAgentCardResult>;
  sendTask(request: A2aSendTaskRequest): Promise<A2aTask>;
  getTask(request: A2aGetTaskRequest): Promise<A2aTask>;
  cancelTask(request: A2aCancelTaskRequest): Promise<A2aTask>;
}

export interface A2aTransportContractFixture {
  readonly transport: A2aTransportDriver;
  readonly tenantId: string;
  readonly peer: string;
  readonly cleanup?: () => Promise<void> | void;
}

export interface A2aTransportContractCase {
  readonly name: string;
  run(): Promise<void>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

export function buildA2aTransportContractCases(
  createFixture: () => Promise<A2aTransportContractFixture> | A2aTransportContractFixture
): readonly A2aTransportContractCase[] {
  const withFixture = async (fn: (f: A2aTransportContractFixture) => Promise<void>): Promise<void> => {
    const f = await createFixture();
    try {
      await fn(f);
    } finally {
      await f.cleanup?.();
    }
  };

  return [
    {
      name: 'fetches Agent Card with canonical 64-hex cardSha256 digest',
      run: () =>
        withFixture(async (f) => {
          const res = await f.transport.fetchAgentCard({ tenantId: f.tenantId, peer: f.peer });
          assert.ok(res.card.name.length > 0);
          assert.match(res.cardSha256, SHA256_RE);
          assert.equal(res.cardSha256, computeAgentCardSha256(res.card));
        }),
    },
    {
      name: 'sends, queries, and cancels an A2A task on a configured peer',
      run: () =>
        withFixture(async (f) => {
          const sent = await f.transport.sendTask({
            tenantId: f.tenantId,
            peer: f.peer,
            taskId: 'ext-task-1',
            message: { role: 'user', parts: [{ kind: 'text', text: 'Summarize status' }] },
          });
          assert.equal(sent.id, 'ext-task-1');
          assert.ok(sent.status.state.length > 0);

          const fetched = await f.transport.getTask({
            tenantId: f.tenantId,
            peer: f.peer,
            taskId: sent.id,
          });
          assert.equal(fetched.id, sent.id);

          const canceled = await f.transport.cancelTask({
            tenantId: f.tenantId,
            peer: f.peer,
            taskId: sent.id,
          });
          assert.equal(canceled.id, sent.id);
        }),
    },
    {
      name: 'rejects unconfigured peers with A2A_PEER_UNKNOWN',
      run: () =>
        withFixture(async (f) => {
          await assert.rejects(
            () => f.transport.fetchAgentCard({ tenantId: f.tenantId, peer: 'unconfigured-peer' }),
            (err: unknown) => (err as { code?: string })?.code === CODE_A2A_PEER_UNKNOWN
          );
          await assert.rejects(
            () =>
              f.transport.sendTask({
                tenantId: f.tenantId,
                peer: 'unconfigured-peer',
                message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] },
              }),
            (err: unknown) => (err as { code?: string })?.code === CODE_A2A_PEER_UNKNOWN
          );
        }),
    },
  ];
}
