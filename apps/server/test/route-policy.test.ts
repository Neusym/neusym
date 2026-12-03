import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalRecord, type ApprovalsPort } from '@neusym/contract-approvals';
import { OPERATIONS_PORT, type OperationRecord, type OperationsPort } from '@neusym/contract-operations';
import type { Kernel } from '@neusym/kernel';
import type { DeliveryFailureRecord, RuntimeContext } from '@neusym/sdk';
import {
  collectWaitingSnapshot,
  deriveRoutePermission,
  EVENT_STREAM_FIELDS,
  matchRoutePolicy,
  SERVER_ERROR_CODES,
  SERVER_ROUTES,
  mapDomainError,
} from '../src/index.js';

const serverSrcDir = resolve(import.meta.dirname, '../../src');
const contractsRootDir = resolve(import.meta.dirname, '../../../../contracts');

describe('@neusym/server closed-table route & error-code policy', () => {
  it('routes every declared policy entry unambiguously and rejects unknown paths/methods', () => {
    const seenKeys = new Set<string>();
    for (const route of SERVER_ROUTES) {
      const key = `${route.method} /${route.segments.join('/')}`;
      assert.ok(!seenKeys.has(key), `Duplicate route in SERVER_ROUTES: ${key}`);
      seenKeys.add(key);

      const sampleSegments = route.segments.map((s) => (s.startsWith(':') ? 'sample-id' : s));
      const matched = matchRoutePolicy(route.method, sampleSegments);
      assert.ok(matched, `Route failed to match itself: ${key}`);
      assert.equal(matched.policy.id, route.id);
    }

    assert.equal(matchRoutePolicy('GET', ['unknown']), undefined);
    assert.equal(matchRoutePolicy('DELETE', ['tasks', 't1']), undefined);
    assert.equal(matchRoutePolicy('POST', ['health']), undefined);

    // Every write endpoint must require either bearer auth or HMAC webhook signing (never public).
    // Every bearer route except actor-scoped client routes must declare explicit privileged roles.
    const clientCallableRoutes = new Set([
      'tasks.list',
      'tasks.create',
      'tasks.get',
      'tasks.run',
      'tasks.cancel',
      'workspace.task_tree',
      'diagnostics.feedback.create',
    ]);
    for (const route of SERVER_ROUTES) {
      if (route.access === 'write') {
        assert.notEqual(route.auth, 'public', `Write route ${route.id} cannot be public`);
      }
      if (route.auth === 'bearer' && !clientCallableRoutes.has(route.id)) {
        assert.ok(
          route.roles && route.roles.length > 0 && !route.roles.includes('client'),
          `Route ${route.id} must declare privileged roles (operator/approver) and exclude client`
        );
      }
    }
  });

  it('never lets a read permission reach a write route', () => {
    for (const route of SERVER_ROUTES) {
      if (route.access !== 'write') continue;
      const required = route.requiredPermissions ?? [deriveRoutePermission(route)];
      for (const perm of required) {
        assert.ok(!perm.endsWith(':read'), `Write route ${route.id} is reachable with ${perm}`);
      }
    }
    // Setting a plan's status changes it: a token that may only read plans cannot.
    assert.equal(deriveRoutePermission({ id: 'plans.status', access: 'write' }), 'plans:status');
    assert.equal(deriveRoutePermission({ id: 'plans.get', access: 'read' }), 'plans:read');
    assert.equal(deriveRoutePermission({ id: 'releases.active', access: 'read' }), 'releases:read');
  });

  it('registers every HttpError and mapped domain error code across apps/server/src in SERVER_ERROR_CODES', () => {
    const emitted = new Set<string>();
    // Every module under src/, the route modules in src/routes/ included.
    const tsFiles = readdirSync(serverSrcDir, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'));

    for (const file of tsFiles) {
      const source = readFileSync(join(serverSrcDir, file), 'utf8');
      for (const m of source.matchAll(/new HttpError\(\s*\d+\s*,\s*(?:[^',)]+\?\?\s*)?'([A-Z0-9_]+)'/g)) {
        emitted.add(m[1]!);
      }
      for (const m of source.matchAll(/case '([A-Z0-9_]+)':/g)) {
        emitted.add(m[1]!);
      }
      for (const m of source.matchAll(/:\s*'([A-Z0-9_]+)'/g)) {
        if (m[1] === 'INTERNAL_ERROR') emitted.add(m[1]!);
      }
    }

    const missing = [...emitted].filter((code) => !SERVER_ERROR_CODES.has(code));
    assert.deepEqual(missing, [], `Unregistered server error code(s): ${missing.join(', ')}`);

    const unused = [...SERVER_ERROR_CODES].filter((code) => !emitted.has(code));
    assert.deepEqual(unused, [], `Unused SERVER_ERROR_CODES entries: ${unused.join(', ')}`);
  });

  it('declares every EVENT_STREAM_FIELDS key as a real event type in contracts/*/contract.json', () => {
    const declaredEvents = new Set<string>();
    for (const entry of readdirSync(contractsRootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const contractFile = join(contractsRootDir, entry.name, 'contract.json');
      try {
        const parsed = JSON.parse(readFileSync(contractFile, 'utf8')) as {
          events?: readonly { type: string }[];
        };
        for (const ev of parsed.events ?? []) {
          declaredEvents.add(ev.type);
        }
      } catch {
        // Ignore directories without contract.json
      }
    }
    const keys = Object.keys(EVENT_STREAM_FIELDS);
    assert.ok(keys.length > 0, 'EVENT_STREAM_FIELDS must not be empty');
    const unknown = keys.filter((k) => !declaredEvents.has(k));
    assert.deepEqual(unknown, [], `EVENT_STREAM_FIELDS contains undeclared event type(s): ${unknown.join(', ')}`);
  });

  it('collectWaitingSnapshot aggregates pending approvals, unresolved operations, and delivery failures', async () => {
    const approvals: ApprovalRecord[] = [
      {
        id: 'apr_1',
        tenantId: 't1',
        status: 'pending',
        toolName: 'wire.send',
        args: { amount: 100 },
        paramsHash: 'p1',
        bindingHash: 'b1',
        policyVersion: 'v1',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const opsUnknown: OperationRecord[] = [
      {
        id: 'op_rec_1',
        opKey: 'op_1',
        tenantId: 't1',
        toolName: 'ticket.create',
        effect: 'execute',
        paramsHash: 'h1',
        status: 'UNKNOWN',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const failures: DeliveryFailureRecord[] = [
      {
        tenantId: 't1',
        consumerId: 'evals',
        seq: 7,
        eventId: 'ev_7',
        eventType: 'feedback.recorded',
        attempts: 3,
        status: 'dead_lettered',
        message: 'boom',
        firstFailedAt: '2026-01-01T00:00:00.000Z',
        lastFailedAt: '2026-01-01T00:00:01.000Z',
      },
    ];

    const approvalsPort: Partial<ApprovalsPort> = {
      async listApprovals(_ctx, filter) {
        return filter?.status === 'pending' ? approvals : [];
      },
    };
    const operationsPort: Partial<OperationsPort> = {
      async listOperations(_ctx, filter) {
        return filter?.status === 'UNKNOWN' ? opsUnknown : [];
      },
    };
    const fakeKernel = {
      getPort(port: string) {
        if (port === APPROVALS_PORT) return approvalsPort;
        if (port === OPERATIONS_PORT) return operationsPort;
        return undefined;
      },
      async listDeliveryFailures() {
        return failures;
      },
    } as unknown as Kernel;

    const ctx: RuntimeContext = {
      tenantId: 't1',
      traceId: 'tr-1',
      mode: 'live',
      level: 'commit',
      nowMs: () => 1_767_225_600_000,
      nowIso: () => '2026-01-01T00:00:00.000Z',
      nextId: (p = 'id') => `${p}_1`,
    };

    const snap = await collectWaitingSnapshot(fakeKernel, ctx);
    assert.deepEqual(snap.counts, { approvals: 1, operations: 1, deliveryFailures: 1, total: 3 });
    assert.equal(snap.approvals[0]!.id, 'apr_1');
    assert.equal(snap.operations[0]!.opKey, 'op_1');
    assert.equal(snap.deliveryFailures[0]!.consumerId, 'evals');
  });

  it('review #26: unknown error codes become a generic 500 that never echoes the message', () => {
    const fsError = Object.assign(new Error("ENOENT: no such file or directory, open '/srv/neusym/tenants/t1/state.db'"), {
      code: 'ENOENT',
    });
    const mapped = mapDomainError(fsError);
    assert.deepEqual([mapped.status, mapped.code], [500, 'INTERNAL_ERROR']);
    assert.ok(!mapped.message.includes('/srv/neusym'), 'path leaked to the client');
    const sqlite = mapDomainError(Object.assign(new Error('SQLITE_ERROR: no such table: docs'), { code: 'ERR_SQLITE_ERROR' }));
    assert.deepEqual([sqlite.status, sqlite.message], [500, 'Internal server error.']);
    // Known domain codes keep their status and message.
    const stale = mapDomainError(Object.assign(new Error('Approval "apr_1" is stale.'), { code: 'APPROVAL_STALE' }));
    assert.deepEqual([stale.status, stale.code, stale.message], [409, 'APPROVAL_STALE', 'Approval "apr_1" is stale.']);
    // OIDC/JWKS provider outages map to 503 without echoing internal URLs.
    const oidcDown = mapDomainError(
      Object.assign(new Error('GET https://sso.internal/.well-known/openid-configuration failed'), {
        code: 'IDENTITY_PROVIDER_UNAVAILABLE',
      })
    );
    assert.equal(oidcDown.status, 503);
    assert.equal(oidcDown.code, 'IDENTITY_PROVIDER_UNAVAILABLE');
    assert.ok(!oidcDown.message.includes('sso.internal'), 'provider URL leaked to client');
  });
});
