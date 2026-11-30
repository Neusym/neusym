import {
  A2A_TRANSPORT_CONTRACT,
  CODE_A2A_PEER_UNKNOWN,
  CODE_A2A_TASK_NOT_FOUND,
  computeAgentCardSha256,
  type A2aAgentCard,
  type A2aAgentCardResult,
  type A2aCancelTaskRequest,
  type A2aFetchCardRequest,
  type A2aGetTaskRequest,
  type A2aSendTaskRequest,
  type A2aTask,
  type A2aTransportEngine,
} from '@neusym/contract-a2a-transport';
import type { EngineDefinition, EngineManifest } from '@neusym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const SCRIPTED_A2A_TRANSPORT_MANIFEST: EngineManifest = engineJson as EngineManifest;

export interface ScriptedA2aPeerSpec {
  readonly card: A2aAgentCard;
  /** Optional override for cardSha256 drift tests. */
  readonly cardSha256?: string;
  readonly onSendTask?: (request: A2aSendTaskRequest) => A2aTask | Promise<A2aTask>;
  readonly onGetTask?: (request: A2aGetTaskRequest) => A2aTask | Promise<A2aTask>;
  readonly onCancelTask?: (request: A2aCancelTaskRequest) => A2aTask | Promise<A2aTask>;
}

export interface ScriptedA2aTransportOptions {
  readonly peers?: Readonly<Record<string, ScriptedA2aPeerSpec>>;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function createScriptedA2aTransportEngine(
  options: ScriptedA2aTransportOptions = {}
): A2aTransportEngine {
  const peers = options.peers ?? {};
  const tasksByPeer = new Map<string, Map<string, A2aTask>>();
  let seq = 0;

  const peerSpec = (peer: string): ScriptedA2aPeerSpec => {
    if (!Object.hasOwn(peers, peer)) {
      throw codedError(CODE_A2A_PEER_UNKNOWN, `Unknown A2A peer "${peer}".`);
    }
    return peers[peer]!;
  };

  const taskMap = (peer: string): Map<string, A2aTask> => {
    let m = tasksByPeer.get(peer);
    if (!m) {
      m = new Map();
      tasksByPeer.set(peer, m);
    }
    return m;
  };

  return {
    async fetchAgentCard(request: A2aFetchCardRequest): Promise<A2aAgentCardResult> {
      const spec = peerSpec(request.peer);
      const card = structuredClone(spec.card);
      return {
        card,
        cardSha256: spec.cardSha256 ?? computeAgentCardSha256(card),
      };
    },

    async sendTask(request: A2aSendTaskRequest): Promise<A2aTask> {
      const spec = peerSpec(request.peer);
      if (spec.onSendTask) {
        const res = await spec.onSendTask(request);
        taskMap(request.peer).set(res.id, structuredClone(res));
        return res;
      }
      const id = request.taskId ?? `a2a_task_${++seq}`;
      const textParts = request.message.parts
        .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
        .map((p) => p.text)
        .join('\n');
      const task: A2aTask = {
        id,
        ...(request.contextId !== undefined ? { contextId: request.contextId } : {}),
        status: {
          state: 'completed',
          message: {
            role: 'agent',
            parts: [{ kind: 'text', text: `scripted:${request.peer}:${textParts}` }],
          },
        },
        artifacts: [
          {
            artifactId: `art_${id}`,
            name: 'result',
            parts: [{ kind: 'text', text: `scripted:${request.peer}:${textParts}` }],
          },
        ],
      };
      taskMap(request.peer).set(id, task);
      return structuredClone(task);
    },

    async getTask(request: A2aGetTaskRequest): Promise<A2aTask> {
      const spec = peerSpec(request.peer);
      if (spec.onGetTask) return spec.onGetTask(request);
      const existing = taskMap(request.peer).get(request.taskId);
      if (!existing) {
        throw codedError(
          CODE_A2A_TASK_NOT_FOUND,
          `A2A task "${request.taskId}" not found on peer "${request.peer}".`
        );
      }
      return structuredClone(existing);
    },

    async cancelTask(request: A2aCancelTaskRequest): Promise<A2aTask> {
      const spec = peerSpec(request.peer);
      if (spec.onCancelTask) return spec.onCancelTask(request);
      const existing = taskMap(request.peer).get(request.taskId);
      if (!existing) {
        throw codedError(
          CODE_A2A_TASK_NOT_FOUND,
          `A2A task "${request.taskId}" not found on peer "${request.peer}".`
        );
      }
      const canceled: A2aTask = {
        ...existing,
        status: { state: 'canceled' },
      };
      taskMap(request.peer).set(request.taskId, canceled);
      return structuredClone(canceled);
    },
  };
}

export const scriptedA2aTransportEngine: EngineDefinition<A2aTransportEngine> = {
  manifest: SCRIPTED_A2A_TRANSPORT_MANIFEST,
  contract: A2A_TRANSPORT_CONTRACT,
  create(env) {
    const peers =
      env.runtime?.peers && typeof env.runtime.peers === 'object' && !Array.isArray(env.runtime.peers)
        ? (env.runtime.peers as Readonly<Record<string, ScriptedA2aPeerSpec>>)
        : undefined;
    return createScriptedA2aTransportEngine({
      ...(peers !== undefined ? { peers } : {}),
    });
  },
};

export default scriptedA2aTransportEngine;
