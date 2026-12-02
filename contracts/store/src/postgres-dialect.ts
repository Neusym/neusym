import type { StoreSlot } from '@neusym/sdk';

/** Rows a statement returned, and how many rows it returned or changed. */
export interface PostgresResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount: number;
}

/** Runs one SQL statement with `$1, $2, ...` parameters. */
export interface PostgresQueryable {
  query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<PostgresResult<R>>;
}

export interface PostgresTransactionOptions {
  /** Default `read committed`, the server's own default. */
  isolation?: 'read committed' | 'repeatable read' | 'serializable';
}

/**
 * What a `dialect:postgres` store hands the drivers that declare
 * `requiresCapabilities: { "store@1": ["dialect:postgres"] }` (bus, queue and index on Postgres): the
 * store's database and connection pool, so a profile configures one database and one pool.
 *
 * It hands out connections, never the store's tables. A driver creates, reads and writes only its own
 * tables, named with its own prefix (`bus_`, `queue_`, `index_`); the store owns the unprefixed names
 * (`documents`, `events`, `meta`, ...) and may change them in any release.
 *
 * - `query` runs on any pooled connection in autocommit. A call without parameters may hold several
 *   statements (for DDL); a call with parameters holds one.
 * - `transaction` runs `fn` on one connection between BEGIN and COMMIT, and rolls back when `fn`
 *   throws. `tx` is only good until `fn` settles.
 * - Errors are the driver's, with the Postgres SQLSTATE as `code` (`23505` unique violation, `40001`
 *   serialization failure, `40P01` deadlock). Nothing is retried for the caller.
 * - Run DDL in a `transaction` after `SELECT pg_advisory_xact_lock(<key of your own>)`, so processes
 *   starting at once do not race on `CREATE TABLE IF NOT EXISTS`. The store takes its own advisory
 *   locks in the two-key form under class `1853059437` (`'neusym'`); use another class or the one-key form.
 * - `bigint` columns come back as strings (the driver's default) and `json`/`jsonb` columns parsed.
 *   Pass JSON as a `JSON.stringify` string parameter cast in SQL (`$1::jsonb`).
 */
export interface PostgresDialect extends PostgresQueryable {
  transaction<T>(fn: (tx: PostgresQueryable) => Promise<T>, options?: PostgresTransactionOptions): Promise<T>;
  /**
   * Calls `onNotify` with the payload of every `NOTIFY` on `channel` (a case-sensitive name) until the
   * returned function unsubscribes. Resolves once the server listens, so a notification committed
   * after that reaches it. The store listens on one connection of its own and listens again after
   * that connection drops; notifications sent while it is down are lost, so treat one as a wake-up and
   * poll as well. Once it listens again after a drop, every handler is called once with an empty
   * payload: something may have been missed, so check everything the channel announces.
   */
  listen(channel: string, onNotify: (payload: string) => void): Promise<() => Promise<void>>;
  /**
   * `pg_notify(channel, payload)` in autocommit (payload under 8000 bytes). To notify only if a
   * transaction commits, run `SELECT pg_notify($1, $2)` on its `tx` instead.
   */
  notify(channel: string, payload: string): Promise<void>;
  /**
   * The channel the store notifies when a commit that appended events lands, with the commit's tenant
   * id as payload (sent in the commit's own transaction, so it arrives once the events are visible).
   */
  readonly eventsChannel: string;
}

/** A store driver with the `dialect:postgres` capability. */
export interface PostgresDialectStore extends StoreSlot {
  readonly postgres: PostgresDialect;
}

function isPostgresDialect(value: unknown): value is PostgresDialect {
  const d = value as Partial<PostgresDialect> | null | undefined;
  return (
    typeof d === 'object' &&
    d !== null &&
    typeof d.query === 'function' &&
    typeof d.transaction === 'function' &&
    typeof d.listen === 'function' &&
    typeof d.notify === 'function' &&
    typeof d.eventsChannel === 'string'
  );
}

/** Whether a store advertises `dialect:postgres` and exposes its handle as `postgres`. */
export function hasPostgresDialect(store: StoreSlot): store is PostgresDialectStore {
  return (
    store.capabilities.includes('dialect:postgres') &&
    isPostgresDialect((store as Partial<PostgresDialectStore>).postgres)
  );
}

/**
 * The Postgres handle of a `dialect:postgres` store, for a driver that requires it. Throws, naming
 * what is missing, when the bound store is another kind (a profile bound the wrong store driver).
 */
export function postgresDialectOf(store: StoreSlot): PostgresDialect {
  if (!hasPostgresDialect(store)) {
    throw new Error(
      `The bound store@1 driver does not provide the Postgres dialect: it needs the "dialect:postgres" capability ` +
        `and a "postgres" handle (has capabilities [${store.capabilities.join(', ')}]).`
    );
  }
  return store.postgres;
}
