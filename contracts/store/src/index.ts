import assert from 'node:assert/strict';
import type {
  Clock,
  CollectionSpec,
  CompositionDiagnostic,
  CompositionRule,
  IdGenerator,
  PortContract,
  StoreError,
  StoredEvent,
  StoreSlot,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export type {
  AdvanceCursorOptions,
  CollectionIndexSpec,
  CollectionSpec,
  CommitRequest,
  CommitResult,
  ConsumerStartAt,
  DedupeOption,
  DeleteWriteOp,
  DeliveryFailureInput,
  DeliveryFailureRecord,
  DeliveryFailureStatus,
  EventInput,
  EventTenantScan,
  FenceCheck,
  IndexScalar,
  ListDeliveryFailuresOptions,
  PruneEventsOptions,
  PruneEventsResult,
  PutWriteOp,
  QueryByIndex,
  ReadEventsOptions,
  ReadOnlyTenantStoreView,
  RecordDeliveryFailureOptions,
  RecoveryMode,
  StoreCapability,
  StoredDoc,
  StoredEvent,
  StoreErrorCode,
  StoreSlot,
  SystemStoreView,
  TenantCommitRequest,
  TenantStoreView,
  WriteOp,
} from '@neusym/sdk';
export { StoreError } from '@neusym/sdk';
export {
  hasPostgresDialect,
  postgresDialectOf,
  type PostgresDialect,
  type PostgresDialectStore,
  type PostgresQueryable,
  type PostgresResult,
  type PostgresTransactionOptions,
} from './postgres-dialect.js';

export const STORE_PORT = 'store@1' as const;
export type StoreEngine = StoreSlot;

/**
 * Z9 — Store contract rule (owned by `contracts/store`):
 * 1. Any kit declaring `needs.capabilities['store@1']` requires the bound `store@1` engine to advertise them.
 * 2. Every declared collection index must list at least one field.
 */
export const Z9_STORE_RULE: CompositionRule = {
  id: 'Z9',
  description: 'Bound store@1 engine must satisfy kit store capabilities and valid collection index definitions.',
  check(plan) {
    const diags: CompositionDiagnostic[] = [];
    const storeEngine = plan.engines.get('store');
    const caps = new Set(storeEngine?.manifest.capabilities ?? []);

    for (const kit of plan.kits) {
      for (const reqCap of kit.needs.capabilities?.[STORE_PORT] ?? []) {
        if (!caps.has(reqCap)) {
          diags.push({
            rule: 'Z9',
            severity: 'error',
            subject: kit.id,
            message: `Kit "${kit.id}" requires store capability "${reqCap}", but bound store "${storeEngine?.manifest.id ?? 'none'}" only provides [${[...caps].join(', ')}].`,
          });
        }
      }
    }

    for (const [colName, { ownerKitId, spec }] of plan.collections) {
      for (const idx of spec.indexes) {
        if (idx.fields.length === 0) {
          diags.push({
            rule: 'Z9',
            severity: 'error',
            subject: `${ownerKitId}:${colName}.${idx.name}`,
            message: `Collection "${colName}" index "${idx.name}" must declare at least one indexed field.`,
          });
        }
      }
    }

    return diags;
  },
};

export const STORE_CAPABILITIES: readonly string[] = contractJson.capabilities;

/** The rules this contract declares in `contract.json` (`rules`), for loaders that read them by package. */
export const CONTRACT_RULES: readonly CompositionRule[] = [Z9_STORE_RULE];

export const STORE_CONTRACT: PortContract = {
  port: STORE_PORT,
  kind: 'engine',
  capabilities: STORE_CAPABILITIES,
  rules: CONTRACT_RULES,
  description: contractJson.description,
};

export interface StoreContractFixture {
  store: StoreEngine;
  clock: Clock & { advance(ms: number): void };
  ids: IdGenerator;
  cleanup?: () => Promise<void> | void;
}

export type StoreContractFixtureBuilder = () => Promise<StoreContractFixture> | StoreContractFixture;

export interface ContractCase {
  name: string;
  run(): Promise<void>;
}

const TEST_COLLECTIONS: readonly CollectionSpec[] = [
  {
    name: 'items',
    indexes: [
      { name: 'by_status', fields: ['status'] },
      { name: 'by_owner_status', fields: ['owner', 'status'] },
    ],
  },
];

async function expectStoreError(fn: () => Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await fn();
    assert.fail(`Expected StoreError(${expectedCode}) to be thrown`);
  } catch (err) {
    const storeErr = err as StoreError;
    assert.equal(storeErr.code, expectedCode, `Expected error code ${expectedCode}, got ${storeErr.code}: ${storeErr.message}`);
  }
}

/**
 * Reusable engine-agnostic contract suite for every `engines/store/*` driver.
 */
export function buildStoreContractCases(createFixture: StoreContractFixtureBuilder): readonly ContractCase[] {
  const withFixture = async (body: (f: StoreContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    fixture.store.registerCollections(TEST_COLLECTIONS);
    try {
      await body(fixture);
    } finally {
      await fixture.store.close?.();
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'CRUD, CAS expectedVersion, and version monotonicity',
      run: () =>
        withFixture(async ({ store }) => {
          const r1 = await store.commit({
            tenantId: 't1',
            writes: [{ kind: 'put', collection: 'items', id: 'a', data: { status: 'open', owner: 'u1' }, expectedVersion: 0 }],
          });
          assert.equal(r1.ok, true);
          assert.equal(r1.deduplicated, false);

          const doc1 = await store.get('t1', 'items', 'a');
          assert.equal(doc1?.version, 1);
          assert.deepEqual(doc1?.data, { status: 'open', owner: 'u1' });

          await expectStoreError(
            () =>
              store.commit({
                tenantId: 't1',
                writes: [{ kind: 'put', collection: 'items', id: 'a', data: { status: 'dup' }, expectedVersion: 0 }],
              }),
            'CAS_CONFLICT'
          );

          await store.commit({
            tenantId: 't1',
            writes: [{ kind: 'put', collection: 'items', id: 'a', data: { status: 'done', owner: 'u1' }, expectedVersion: 1 }],
          });
          const doc2 = await store.get('t1', 'items', 'a');
          assert.equal(doc2?.version, 2);
          assert.equal(doc2?.data.status, 'done');

          await store.commit({
            tenantId: 't1',
            writes: [{ kind: 'delete', collection: 'items', id: 'a', expectedVersion: 2 }],
          });
          assert.equal(await store.get('t1', 'items', 'a'), undefined);
        }),
    },
    {
      name: 'a deleted and recreated document never reuses a version (review #32)',
      run: () =>
        withFixture(async ({ store }) => {
          const put = (expectedVersion: number, status: string) =>
            store.commit({
              tenantId: 't1',
              writes: [{ kind: 'put', collection: 'items', id: 'a', data: { status, owner: 'u1' }, expectedVersion }],
            });
          await put(0, 'open');
          await put(1, 'done');
          // A writer read version 2, then the document was deleted and created again.
          await store.commit({ tenantId: 't1', writes: [{ kind: 'delete', collection: 'items', id: 'a', expectedVersion: 2 }] });
          assert.equal(await store.get('t1', 'items', 'a'), undefined);
          await put(0, 'reopened');
          const recreated = await store.get('t1', 'items', 'a');
          assert.equal(recreated?.version, 3, 'the recreated document continues after the deleted one');
          await expectStoreError(() => put(2, 'stale'), 'CAS_CONFLICT');
          await expectStoreError(() => put(1, 'stale'), 'CAS_CONFLICT');
          // A delete and a put in one commit continue the same count.
          await store.commit({
            tenantId: 't1',
            writes: [
              { kind: 'delete', collection: 'items', id: 'a', expectedVersion: 3 },
              { kind: 'put', collection: 'items', id: 'a', data: { status: 'again', owner: 'u1' }, expectedVersion: 0 },
            ],
          });
          assert.equal((await store.get('t1', 'items', 'a'))?.version, 4);
          // Only within the tenant: another tenant's document of the same id starts at 1.
          await store.commit({
            tenantId: 't2',
            writes: [{ kind: 'put', collection: 'items', id: 'a', data: { status: 'open', owner: 'u2' }, expectedVersion: 0 }],
          });
          assert.equal((await store.get('t2', 'items', 'a'))?.version, 1);
        }),
    },
    {
      name: 'declared composite index queries, index updates, and undeclared checks',
      run: () =>
        withFixture(async ({ store }) => {
          await store.commit({
            tenantId: 't1',
            writes: [
              { kind: 'put', collection: 'items', id: '1', data: { status: 'open', owner: 'alice' } },
              { kind: 'put', collection: 'items', id: '2', data: { status: 'open', owner: 'bob' } },
              { kind: 'put', collection: 'items', id: '3', data: { status: 'closed', owner: 'alice' } },
            ],
          });

          const open = await store.query('t1', 'items', { index: 'by_status', values: ['open'] });
          assert.deepEqual(
            open.map((d) => d.id).sort(),
            ['1', '2']
          );

          const aliceOpen = await store.query('t1', 'items', {
            index: 'by_owner_status',
            values: ['alice', 'open'],
          });
          assert.deepEqual(
            aliceOpen.map((d) => d.id),
            ['1']
          );

          // Update status removes old index entry and inserts new one
          await store.commit({
            tenantId: 't1',
            writes: [{ kind: 'put', collection: 'items', id: '1', data: { status: 'closed', owner: 'alice' }, expectedVersion: 1 }],
          });
          const openAfter = await store.query('t1', 'items', { index: 'by_status', values: ['open'] });
          assert.deepEqual(
            openAfter.map((d) => d.id),
            ['2']
          );

          // Ordering (asc/desc) and keyset cursor pagination (afterId + limit)
          await store.commit({
            tenantId: 't1',
            writes: [
              { kind: 'put', collection: 'items', id: '4', data: { status: 'closed', owner: 'alice' } },
              { kind: 'put', collection: 'items', id: '5', data: { status: 'closed', owner: 'alice' } },
            ],
          });
          const closedDescPage1 = await store.query('t1', 'items', {
            index: 'by_status',
            values: ['closed'],
            order: 'desc',
            limit: 2,
          });
          assert.deepEqual(
            closedDescPage1.map((d) => d.id),
            ['5', '4']
          );
          const closedDescPage2 = await store.query('t1', 'items', {
            index: 'by_status',
            values: ['closed'],
            order: 'desc',
            afterId: closedDescPage1[1]!.id,
            limit: 2,
          });
          assert.deepEqual(
            closedDescPage2.map((d) => d.id),
            ['3', '1']
          );
          const closedAscAfter = await store.query('t1', 'items', {
            index: 'by_status',
            values: ['closed'],
            order: 'asc',
            afterId: '3',
          });
          assert.deepEqual(
            closedAscAfter.map((d) => d.id),
            ['4', '5']
          );

          await expectStoreError(
            () => store.query('t1', 'items', { index: 'nonexistent', values: ['open'] }),
            'INDEX_NOT_DECLARED'
          );
          await expectStoreError(
            () => store.commit({ tenantId: 't1', writes: [{ kind: 'put', collection: 'unknown', id: 'x', data: {} }] }),
            'COLLECTION_NOT_DECLARED'
          );
        }),
    },
    {
      name: 'strict tenant isolation across documents, queries, and fences',
      run: () =>
        withFixture(async ({ store }) => {
          await store.commit({
            tenantId: 'tenant-a',
            writes: [{ kind: 'put', collection: 'items', id: 'shared-id', data: { status: 'open', owner: 'a' } }],
          });
          assert.equal(await store.get('tenant-b', 'items', 'shared-id'), undefined);
          assert.deepEqual(await store.query('tenant-b', 'items', { index: 'by_status', values: ['open'] }), []);

          const epochA1 = await store.acquireFence('tenant-a', 'worker:1');
          const epochA2 = await store.acquireFence('tenant-a', 'worker:1');
          const epochB1 = await store.acquireFence('tenant-b', 'worker:1');
          assert.equal(epochA1, 1);
          assert.equal(epochA2, 2);
          assert.equal(epochB1, 1);
        }),
    },
    {
      name: 'atomic rollback on CAS conflict rolls back prior writes and events',
      run: () =>
        withFixture(async ({ store }) => {
          await store.commit({
            tenantId: 't1',
            writes: [{ kind: 'put', collection: 'items', id: 'existing', data: { status: 'open' } }],
          });

          await expectStoreError(
            () =>
              store.commit({
                tenantId: 't1',
                writes: [
                  { kind: 'put', collection: 'items', id: 'new-doc', data: { status: 'open' } },
                  { kind: 'put', collection: 'items', id: 'existing', data: { status: 'stale' }, expectedVersion: 99 },
                ],
                events: [{ type: 'item.updated', source: 'test', traceId: 'tr-1', payload: { ok: false } }],
              }),
            'CAS_CONFLICT'
          );

          assert.equal(await store.get('t1', 'items', 'new-doc'), undefined);
          const events = await store.readEvents({ tenantId: 't1' });
          assert.equal(events.length, 0);
        }),
    },
    {
      name: 'tenant-scoped fencing rejects stale epoch on create and update',
      run: () =>
        withFixture(async ({ store }) => {
          const e1 = await store.acquireFence('t1', 'job:42');
          const e2 = await store.acquireFence('t1', 'job:42');
          assert.equal(e2, e1 + 1);

          await expectStoreError(
            () =>
              store.commit({
                tenantId: 't1',
                fence: { scope: 'job:42', epoch: e1 },
                writes: [{ kind: 'put', collection: 'items', id: 'x', data: { status: 'open' } }],
              }),
            'FENCE_STALE'
          );

          await store.commit({
            tenantId: 't1',
            fence: { scope: 'job:42', epoch: e2 },
            writes: [{ kind: 'put', collection: 'items', id: 'x', data: { status: 'open' } }],
          });
          assert.equal((await store.get('t1', 'items', 'x'))?.version, 1);

          await expectStoreError(
            () =>
              store.commit({
                tenantId: 't1',
                fence: { scope: 'job:42', epoch: e1 },
                writes: [{ kind: 'put', collection: 'items', id: 'x', data: { status: 'stale' }, expectedVersion: 1 }],
              }),
            'FENCE_STALE'
          );
        }),
    },
    {
      name: 'dedupeKey deduplicates commits within TTL and expires via Clock',
      run: () =>
        withFixture(async ({ store, clock }) => {
          const first = await store.commit({
            tenantId: 't1',
            dedupeKey: { key: 'op-1', ttlMs: 10_000 },
            writes: [{ kind: 'put', collection: 'items', id: 'd1', data: { status: 'open' } }],
            events: [{ type: 'item.created', source: 'test', traceId: 'tr-1', payload: { id: 'd1' } }],
          });
          assert.equal(first.deduplicated, false);

          const second = await store.commit({
            tenantId: 't1',
            dedupeKey: { key: 'op-1', ttlMs: 10_000 },
            writes: [{ kind: 'put', collection: 'items', id: 'd1', data: { status: 'changed' } }],
            events: [{ type: 'item.created', source: 'test', traceId: 'tr-2', payload: { id: 'd1' } }],
          });
          assert.equal(second.deduplicated, true);
          assert.equal((await store.get('t1', 'items', 'd1'))?.data.status, 'open');
          assert.equal((await store.readEvents({ tenantId: 't1' })).length, 1);

          clock.advance(10_001);
          const third = await store.commit({
            tenantId: 't1',
            dedupeKey: { key: 'op-1', ttlMs: 10_000 },
            writes: [{ kind: 'put', collection: 'items', id: 'd1', data: { status: 'changed' } }],
          });
          assert.equal(third.deduplicated, false);
          assert.equal((await store.get('t1', 'items', 'd1'))?.data.status, 'changed');
        }),
    },
    {
      name: 'append-only events and independent per-subscriber event_cursors',
      run: () =>
        withFixture(async ({ store }) => {
          const c1 = await store.commit({
            tenantId: 't1',
            events: [
              { type: 'a.happened', source: 'p1', traceId: 'tr-1', payload: { n: 1 } },
              { type: 'b.happened', source: 'p1', traceId: 'tr-1', payload: { n: 2 } },
            ],
          });
          assert.equal(c1.events.length, 2);
          assert.ok(c1.events[0]!.seq < c1.events[1]!.seq);

          assert.equal(await store.getCursor('t1', 'consumer-a'), 0);
          await store.advanceCursor('t1', 'consumer-a', c1.events[0]!.seq);
          assert.equal(await store.getCursor('t1', 'consumer-a'), c1.events[0]!.seq);
          assert.equal(await store.getCursor('t1', 'consumer-b'), 0);

          const remainingForA = await store.readEvents({
            tenantId: 't1',
            afterSeq: await store.getCursor('t1', 'consumer-a'),
          });
          assert.equal(remainingForA.length, 1);
          assert.equal(remainingForA[0]!.type, 'b.happened');
        }),
    },
    {
      name: 'index queries return matches ordered by document id and apply limit after ordering',
      run: () =>
        withFixture(async ({ store }) => {
          for (const id of ['b', 'c', 'a']) {
            await store.commit({
              tenantId: 't1',
              writes: [{ kind: 'put', collection: 'items', id, data: { status: 'open' } }],
            });
          }
          const all = await store.query('t1', 'items', { index: 'by_status', values: ['open'] });
          assert.deepEqual(
            all.map((d) => d.id),
            ['a', 'b', 'c']
          );
          const firstTwo = await store.query('t1', 'items', { index: 'by_status', values: ['open'], limit: 2 });
          assert.deepEqual(
            firstTwo.map((d) => d.id),
            ['a', 'b']
          );
        }),
    },
    {
      name: 'commitSeq increases strictly with every applied commit, with or without events',
      run: () =>
        withFixture(async ({ store }) => {
          const seqs: number[] = [];
          seqs.push(
            (
              await store.commit({
                tenantId: 't1',
                writes: [{ kind: 'put', collection: 'items', id: 's1', data: { status: 'open' } }],
              })
            ).commitSeq
          );
          seqs.push(
            (
              await store.commit({
                tenantId: 't1',
                events: [
                  { type: 'a.happened', source: 'p1', traceId: 'tr-1', payload: {} },
                  { type: 'b.happened', source: 'p1', traceId: 'tr-1', payload: {} },
                ],
              })
            ).commitSeq
          );
          seqs.push(
            (
              await store.commit({
                tenantId: 't2',
                writes: [{ kind: 'put', collection: 'items', id: 's2', data: { status: 'open' } }],
              })
            ).commitSeq
          );
          assert.ok(seqs[0]! < seqs[1]! && seqs[1]! < seqs[2]!, `expected strictly increasing commitSeq, got ${seqs.join(', ')}`);
        }),
    },
    {
      name: 'event ids are unique store-wide and a repeat rolls the whole commit back',
      run: () =>
        withFixture(async ({ store }) => {
          await store.commit({
            tenantId: 't1',
            events: [{ id: 'evt-fixed', type: 'a.happened', source: 'p1', traceId: 'tr-1', payload: {} }],
          });

          await expectStoreError(
            () =>
              store.commit({
                tenantId: 't2',
                writes: [{ kind: 'put', collection: 'items', id: 'not-written', data: { status: 'open' } }],
                events: [{ id: 'evt-fixed', type: 'a.happened', source: 'p1', traceId: 'tr-2', payload: {} }],
              }),
            'DUPLICATE_EVENT_ID'
          );

          assert.equal(await store.get('t2', 'items', 'not-written'), undefined);
          assert.equal((await store.readEvents()).length, 1);
        }),
    },
    {
      name: 'documents and event payloads are stored as JSON (undefined fields dropped)',
      run: () =>
        withFixture(async ({ store }) => {
          const res = await store.commit({
            tenantId: 't1',
            writes: [
              { kind: 'put', collection: 'items', id: 'j1', data: { status: 'open', owner: undefined, nested: { keep: 1, drop: undefined } } },
            ],
            events: [{ type: 'a.happened', source: 'p1', traceId: 'tr-1', payload: { keep: true, drop: undefined } }],
          });
          const doc = await store.get('t1', 'items', 'j1');
          assert.deepStrictEqual(doc?.data, { status: 'open', nested: { keep: 1 } });
          assert.deepStrictEqual(res.events[0]!.payload, { keep: true });
          assert.deepStrictEqual((await store.readEvents({ tenantId: 't1' }))[0]!.payload, { keep: true });
        }),
    },
    {
      name: 'events keep their run context (run, task, span, mode) and events without one stay without',
      run: () =>
        withFixture(async ({ store }) => {
          const res = await store.commit({
            tenantId: 't1',
            events: [
              {
                type: 'a.happened',
                source: 'p1',
                traceId: 'tr-1',
                runId: 'run-1',
                taskId: 'task-1',
                spanId: 'span-1',
                mode: 'shadow',
                payload: {},
              },
              { type: 'a.happened', source: 'p1', traceId: 'tr-1', payload: {} },
            ],
          });
          const expected = { runId: 'run-1', taskId: 'task-1', spanId: 'span-1', mode: 'shadow' };
          const pick = (e: StoredEvent) => ({ runId: e.runId, taskId: e.taskId, spanId: e.spanId, mode: e.mode });
          assert.deepStrictEqual(pick(res.events[0]!), expected);
          const [withContext, without] = await store.readEvents({ tenantId: 't1' });
          assert.deepStrictEqual(pick(withContext!), expected);
          assert.deepStrictEqual(pick(without!), { runId: undefined, taskId: undefined, spanId: undefined, mode: undefined });
        }),
    },
    {
      name: 'events keep their actor, cause and depth, and reads filter by type, run, task, trace and cause',
      run: () =>
        withFixture(async ({ store }) => {
          const root = await store.commit({
            tenantId: 't1',
            events: [
              { type: 'a.happened', source: 'p1', traceId: 'tr-1', runId: 'run-1', taskId: 'task-1', actorId: 'u1', depth: 0, payload: {} },
            ],
          });
          const cause = root.events[0]!;
          assert.deepStrictEqual([cause.actorId, cause.causationId, cause.depth], ['u1', undefined, 0]);
          await store.commit({
            tenantId: 't1',
            events: [
              { type: 'b.happened', source: 'p2', traceId: 'tr-1', runId: 'run-1', actorId: 'u1', causationId: cause.id, depth: 1, payload: {} },
              { type: 'a.happened', source: 'p1', traceId: 'tr-2', taskId: 'task-2', payload: {} },
            ],
          });
          await store.commit({ tenantId: 't2', events: [{ type: 'a.happened', source: 'p1', traceId: 'tr-1', runId: 'run-1', payload: {} }] });

          const types = (evs: readonly StoredEvent[]) => evs.map((e) => e.type);
          const caused = await store.readEvents({ tenantId: 't1', causationId: cause.id });
          assert.deepStrictEqual(types(caused), ['b.happened']);
          assert.deepStrictEqual([caused[0]!.actorId, caused[0]!.causationId, caused[0]!.depth], ['u1', cause.id, 1]);
          assert.deepStrictEqual(types(await store.readEvents({ tenantId: 't1', runId: 'run-1' })), ['a.happened', 'b.happened']);
          assert.equal((await store.readEvents({ tenantId: 't1', taskId: 'task-2' }))[0]?.traceId, 'tr-2');
          assert.deepStrictEqual(types(await store.readEvents({ tenantId: 't1', traceId: 'tr-1' })), ['a.happened', 'b.happened']);
          assert.equal((await store.readEvents({ tenantId: 't1', types: ['a.happened'] })).length, 2);
          assert.equal((await store.readEvents({ tenantId: 't1', types: ['a.happened'], limit: 1 }))[0]?.traceId, 'tr-1');
          assert.deepStrictEqual(await store.readEvents({ tenantId: 't1', types: [] }), []);
          // Filters combine, and never cross tenants
          assert.deepStrictEqual(types(await store.readEvents({ tenantId: 't1', runId: 'run-1', types: ['b.happened'] })), ['b.happened']);
          assert.equal((await store.readEvents({ runId: 'run-1' })).length, 3);
        }),
    },
    {
      name: 'events keep their session and capture level, and reads filter by session',
      run: () =>
        withFixture(async ({ store }) => {
          const res = await store.commit({
            tenantId: 't1',
            events: [
              { type: 'a.happened', source: 'p1', traceId: 'tr-1', sessionId: 'ses-1', payload: {} },
              { type: 'b.happened', source: 'p1', traceId: 'tr-2', sessionId: 'ses-1', capture: 'metadata', payload: {} },
              { type: 'c.happened', source: 'p1', traceId: 'tr-3', sessionId: 'ses-2', capture: 'none', payload: {} },
              { type: 'd.happened', source: 'p1', traceId: 'tr-4', payload: {} },
            ],
          });
          const pick = (e: StoredEvent) => [e.type, e.sessionId, e.capture];
          const expected = [
            ['a.happened', 'ses-1', undefined],
            ['b.happened', 'ses-1', 'metadata'],
            ['c.happened', 'ses-2', 'none'],
            ['d.happened', undefined, undefined],
          ];
          assert.deepStrictEqual(res.events.map(pick), expected);
          assert.deepStrictEqual((await store.readEvents({ tenantId: 't1' })).map(pick), expected);
          assert.deepStrictEqual((await store.readEvents({ tenantId: 't1', sessionId: 'ses-1' })).map(pick), expected.slice(0, 2));
          await store.commit({ tenantId: 't2', events: [{ type: 'a.happened', source: 'p1', traceId: 'tr-1', sessionId: 'ses-1', payload: {} }] });
          assert.equal((await store.readEvents({ tenantId: 't1', sessionId: 'ses-1' })).length, 2);
          assert.equal((await store.readEvents({ sessionId: 'ses-1' })).length, 3);
        }),
    },
    {
      name: 'scanEventTenants names the tenants with events after a seq, with the log head',
      run: () =>
        withFixture(async ({ store }) => {
          assert.deepStrictEqual(await store.scanEventTenants(0), { tenantIds: [], headSeq: 0 });
          const a = await store.commit({ tenantId: 't-a', events: [{ type: 'x', source: 'p', traceId: 'tr', payload: {} }] });
          await store.commit({ tenantId: 't-b', events: [{ type: 'x', source: 'p', traceId: 'tr', payload: {} }] });
          const c = await store.commit({ tenantId: 't-a', events: [{ type: 'x', source: 'p', traceId: 'tr', payload: {} }] });
          const all = await store.scanEventTenants(0);
          assert.deepStrictEqual(all, { tenantIds: ['t-a', 't-b'], headSeq: c.events[0]!.seq });
          const later = await store.scanEventTenants(a.events[0]!.seq + 1);
          assert.deepStrictEqual(later.tenantIds, ['t-a']);
          assert.deepStrictEqual((await store.scanEventTenants(c.events[0]!.seq)).tenantIds, []);
        }),
    },
    {
      name: 'registerConsumer fixes where a consumer starts, once: 0, the head for latest, 0 if it has a cursor',
      run: () =>
        withFixture(async ({ store }) => {
          const first = await store.commit({ tenantId: 't1', events: [{ type: 'x', source: 'p', traceId: 'tr', payload: {} }] });
          const head = first.events[0]!.seq;
          assert.equal(await store.registerConsumer('from-start', 'beginning'), 0);
          assert.equal(await store.registerConsumer('new-reactor', 'latest'), head);
          // The recorded position stands, whatever later calls ask for
          await store.commit({ tenantId: 't1', events: [{ type: 'x', source: 'p', traceId: 'tr', payload: {} }] });
          assert.equal(await store.registerConsumer('new-reactor', 'latest'), head);
          assert.equal(await store.registerConsumer('from-start', 'latest'), 0);
          // A consumer that already keeps a cursor does not skip what it has not read yet
          await store.advanceCursor('t1', 'old-consumer', head);
          assert.equal(await store.registerConsumer('old-consumer', 'latest'), 0);
        }),
    },
    {
      name: 'delivery failures count attempts, dead-letter together with the cursor, and clear once the cursor passes',
      run: () =>
        withFixture(async ({ store }) => {
          const res = await store.commit({
            tenantId: 't1',
            events: [
              { type: 'x', source: 'p', traceId: 'tr', payload: {} },
              { type: 'y', source: 'p', traceId: 'tr', payload: {} },
            ],
          });
          const [x, y] = res.events as [StoredEvent, StoredEvent];
          const failure = (ev: StoredEvent, message: string) => ({
            tenantId: 't1',
            consumerId: 'c1',
            seq: ev.seq,
            eventId: ev.id,
            eventType: ev.type,
            message,
          });

          const once = await store.recordDeliveryFailure(failure(x, 'boom 1'));
          assert.deepStrictEqual([once.attempts, once.status, once.message], [1, 'retrying', 'boom 1']);
          const twice = await store.recordDeliveryFailure(failure(x, 'boom 2'), { deadLetterAfter: 3 });
          assert.deepStrictEqual([twice.attempts, twice.status, twice.message], [2, 'retrying', 'boom 2']);
          assert.equal(await store.getCursor('t1', 'c1'), 0);
          const dead = await store.recordDeliveryFailure(failure(x, 'boom 3'), { deadLetterAfter: 3 });
          assert.deepStrictEqual([dead.attempts, dead.status], [3, 'dead_lettered']);
          assert.equal(await store.getCursor('t1', 'c1'), x.seq);

          await store.recordDeliveryFailure(failure(y, 'later'));
          assert.deepStrictEqual(
            (await store.listDeliveryFailures({ tenantId: 't1' })).map((f) => [f.seq, f.status]),
            [
              [x.seq, 'dead_lettered'],
              [y.seq, 'retrying'],
            ]
          );
          assert.equal((await store.listDeliveryFailures({ status: 'retrying' })).length, 1);
          assert.equal((await store.listDeliveryFailures({ tenantId: 't2' })).length, 0);
          assert.equal((await store.listDeliveryFailures({ consumerId: 'other' })).length, 0);

          // Passing the retried event clears it; the dead letter stays as the record
          await store.advanceCursor('t1', 'c1', y.seq);
          assert.deepStrictEqual(
            (await store.listDeliveryFailures()).map((f) => [f.seq, f.status]),
            [[x.seq, 'dead_lettered']]
          );
          // A failed redelivery counts on the dead letter; a successful one resolves it, cursor untouched
          const again = await store.recordDeliveryFailure(failure(x, 'still broken'));
          assert.deepStrictEqual([again.attempts, again.status], [4, 'dead_lettered']);
          await store.resolveDeliveryFailure('t1', 'c1', x.seq);
          assert.deepStrictEqual(await store.listDeliveryFailures(), []);
          assert.equal(await store.getCursor('t1', 'c1'), y.seq);
        }),
    },
    {
      name: 'cursor moves and failure records under a fence go through only while it holds its epoch, per tenant',
      run: () =>
        withFixture(async ({ store }) => {
          const res = await store.commit({
            tenantId: 't1',
            events: [
              { type: 'x', source: 'p', traceId: 'tr', payload: {} },
              { type: 'y', source: 'p', traceId: 'tr', payload: {} },
            ],
          });
          const [x, y] = res.events as [StoredEvent, StoredEvent];
          const failure = (ev: StoredEvent, message: string) => ({
            tenantId: 't1',
            consumerId: 'c1',
            seq: ev.seq,
            eventId: ev.id,
            eventType: ev.type,
            message,
          });
          const scope = 'bus:delivery';
          const first = { scope, epoch: await store.acquireFence('t1', scope) };
          await store.advanceCursor('t1', 'c1', x.seq, { fence: first });
          assert.equal(await store.getCursor('t1', 'c1'), x.seq);
          const once = await store.recordDeliveryFailure(failure(y, 'boom 1'), { deadLetterAfter: 2, fence: first });
          assert.deepStrictEqual([once.attempts, once.status], [1, 'retrying']);

          // Taken over: the first holder can neither move the cursor nor count a failure
          const second = { scope, epoch: await store.acquireFence('t1', scope) };
          await expectStoreError(() => store.advanceCursor('t1', 'c1', y.seq, { fence: first }), 'FENCE_STALE');
          await expectStoreError(
            () => store.recordDeliveryFailure(failure(y, 'late'), { deadLetterAfter: 2, fence: first }),
            'FENCE_STALE'
          );
          assert.equal(await store.getCursor('t1', 'c1'), x.seq);
          assert.deepStrictEqual(
            (await store.listDeliveryFailures()).map((f) => [f.seq, f.status, f.attempts, f.message]),
            [[y.seq, 'retrying', 1, 'boom 1']]
          );
          // Another tenant's fence of the same scope is its own
          await expectStoreError(() => store.advanceCursor('t2', 'c1', 1, { fence: second }), 'FENCE_STALE');
          assert.equal(await store.getCursor('t2', 'c1'), 0);

          const dead = await store.recordDeliveryFailure(failure(y, 'boom 2'), { deadLetterAfter: 2, fence: second });
          assert.deepStrictEqual([dead.attempts, dead.status], [2, 'dead_lettered']);
          assert.equal(await store.getCursor('t1', 'c1'), y.seq);
        }),
    },
    {
      name: 'recovery mode blocks normal writes while permitting reads and reconcile writes',
      run: () =>
        withFixture(async ({ store }) => {
          await store.commit({
            tenantId: 't1',
            writes: [{ kind: 'put', collection: 'items', id: 'r1', data: { status: 'open' } }],
          });

          await store.setRecoveryMode('restore');
          assert.equal(await store.getRecoveryMode(), 'restore');
          assert.equal((await store.get('t1', 'items', 'r1'))?.data.status, 'open');

          await expectStoreError(
            () =>
              store.commit({
                tenantId: 't1',
                writes: [{ kind: 'put', collection: 'items', id: 'r2', data: { status: 'blocked' } }],
              }),
            'RESTORE_MODE_BLOCKED'
          );

          await store.commit({
            tenantId: 't1',
            allowDuringRestore: true,
            writes: [{ kind: 'put', collection: 'items', id: 'r1', data: { status: 'reconciled' }, expectedVersion: 1 }],
          });
          assert.equal((await store.get('t1', 'items', 'r1'))?.data.status, 'reconciled');

          await store.setRecoveryMode('normal');
          await store.commit({
            tenantId: 't1',
            writes: [{ kind: 'put', collection: 'items', id: 'r2', data: { status: 'open' } }],
          });
          assert.equal((await store.get('t1', 'items', 'r2'))?.version, 1);
        }),
    },
    {
      name: 'pruneEvents deletes old tenant events safely while respecting cursors, failures, and monotonic seqs',
      run: () =>
        withFixture(async ({ store, clock }) => {
          if (!store.pruneEvents) return;
          const e1 = (
            await store.commit({
              tenantId: 't1',
              events: [
                { type: 'a.happened', source: 'p', traceId: 'tr-1', payload: { n: 1 } },
                { type: 'a.happened', source: 'p', traceId: 'tr-1', payload: { n: 2 } },
              ],
            })
          ).events;
          const otherTenant = (
            await store.commit({
              tenantId: 't2',
              events: [{ type: 'a.happened', source: 'p', traceId: 'tr-t2', payload: { n: 99 } }],
            })
          ).events;
          assert.equal(e1.length, 2);
          assert.equal(otherTenant.length, 1);

          clock.advance(60_000);
          const cutoffIso = clock.nowIso();
          clock.advance(60_000);

          const e2 = (
            await store.commit({
              tenantId: 't1',
              events: [{ type: 'a.happened', source: 'p', traceId: 'tr-2', payload: { n: 3 } }],
            })
          ).events;
          assert.equal(e2.length, 1);

          // Register a consumer that has only processed the first event; second event must be retained
          await store.registerConsumer('c-lagging', 'beginning');
          await store.advanceCursor('t1', 'c-lagging', e1[0]!.seq);

          // Record an unresolved failure on the first event; it must also be retained until resolved
          await store.recordDeliveryFailure({
            tenantId: 't1',
            consumerId: 'c-lagging',
            seq: e1[0]!.seq,
            eventId: e1[0]!.id,
            eventType: e1[0]!.type,
            message: 'still failing',
          });

          const blocked = await store.pruneEvents('t1', { beforeIso: cutoffIso });
          assert.equal(blocked.tenantId, 't1');
          assert.equal(blocked.removed, 0);
          assert.equal(blocked.kept, 3);
          assert.equal(blocked.upToSeq, e1[0]!.seq);

          // Resolve the failure and advance cursor past e1[1]; now both old events can be pruned
          await store.resolveDeliveryFailure('t1', 'c-lagging', e1[0]!.seq);
          await store.advanceCursor('t1', 'c-lagging', e1[1]!.seq);

          const pruned = await store.pruneEvents('t1', { beforeIso: cutoffIso });
          assert.equal(pruned.removed, 2);
          assert.equal(pruned.kept, 1);
          assert.deepStrictEqual(
            (await store.readEvents({ tenantId: 't1' })).map((e) => e.seq),
            [e2[0]!.seq]
          );
          // Other tenant's old event is completely untouched
          assert.equal((await store.readEvents({ tenantId: 't2' })).length, 1);

          // Even if all events in the store are pruned, headSeq and next seq stay strictly monotonic
          await store.advanceCursor('t1', 'c-lagging', e2[0]!.seq);
          await store.advanceCursor('t2', 'c-lagging', otherTenant[0]!.seq);
          clock.advance(60_000);
          const futureCutoff = clock.nowIso();
          const allT1 = await store.pruneEvents('t1', { beforeIso: futureCutoff });
          const allT2 = await store.pruneEvents('t2', { beforeIso: futureCutoff });
          assert.equal(allT1.removed, 1);
          assert.equal(allT1.kept, 0);
          assert.equal(allT2.removed, 1);
          assert.equal(allT2.kept, 0);

          const headAfterEmpty = (await store.scanEventTenants(0)).headSeq;
          assert.ok(
            headAfterEmpty >= e2[0]!.seq,
            `expected headSeq (${headAfterEmpty}) to stay >= ${e2[0]!.seq} after pruning all events`
          );
          const next = (
            await store.commit({
              tenantId: 't1',
              events: [{ type: 'a.happened', source: 'p', traceId: 'tr-3', payload: { n: 4 } }],
            })
          ).events[0]!;
          assert.ok(next.seq > e2[0]!.seq, `expected next seq (${next.seq}) > ${e2[0]!.seq}`);
        }),
    },
    {
      name: 'readEvents supports order: "desc" with limit: 1 to read the newest visible event',
      run: () =>
        withFixture(async ({ store }) => {
          const c1 = await store.commit({
            tenantId: 't1',
            events: [
              { type: 'a.happened', source: 'p', traceId: 'tr-1', payload: { n: 1 } },
              { type: 'b.happened', source: 'p', traceId: 'tr-1', payload: { n: 2 } },
            ],
          });
          const c2 = await store.commit({
            tenantId: 't2',
            events: [{ type: 'a.happened', source: 'p', traceId: 'tr-2', payload: { n: 99 } }],
          });
          const c3 = await store.commit({
            tenantId: 't1',
            events: [{ type: 'a.happened', source: 'p', traceId: 'tr-3', payload: { n: 3 } }],
          });
          const seq1 = c1.events[0]!.seq;
          const seq2 = c1.events[1]!.seq;
          const seqT2 = c2.events[0]!.seq;
          const seq3 = c3.events[0]!.seq;

          // Tenant-scoped descending read with limit: 1 returns the newest visible event for t1.
          const newestT1 = await store.readEvents({ tenantId: 't1', order: 'desc', limit: 1 });
          assert.equal(newestT1.length, 1);
          assert.equal(newestT1[0]!.seq, seq3);

          // Full descending order for t1 respects tenant filter and afterSeq.
          const descAllT1 = await store.readEvents({ tenantId: 't1', order: 'desc' });
          assert.deepEqual(
            descAllT1.map((e) => e.seq),
            [seq3, seq2, seq1]
          );

          const descAfterSeq1 = await store.readEvents({ tenantId: 't1', afterSeq: seq1, order: 'desc' });
          assert.deepEqual(
            descAfterSeq1.map((e) => e.seq),
            [seq3, seq2]
          );

          // Tenant t2 sees only its own newest event.
          const newestT2 = await store.readEvents({ tenantId: 't2', order: 'desc', limit: 1 });
          assert.deepEqual(
            newestT2.map((e) => e.seq),
            [seqT2]
          );
        }),
    },
  ];
}
