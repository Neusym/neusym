import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  linkSync,
  lstatSync,
  mkdirSync,
  promises as fsp,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  assertNoticeTenantId,
  formatNoticeLine,
  NOTIFIER_CONTRACT,
  type ListNoticesFilter,
  type NoticeInput,
  type NoticeRecord,
  type NotifierDriver,
} from '@neusym/contract-notifier';
import type { Clock, DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const FILE_NOTIFIER_MANIFEST: DriverManifest = driverJson as DriverManifest;

export interface FileNotifierOptions {
  /** The folder the notices are kept in. Created readable by its owner only; an existing one others can open is refused. */
  dir: string;
  /** A notice older than this many days is dropped, acknowledged or not (default 30). */
  maxAgeDays?: number;
  /** Notices kept per tenant (default 1 000): past it the oldest acknowledged go first, then the oldest. */
  maxNoticesPerTenant?: number;
  clock?: Clock;
  /**
   * The id of a notice that names none (default `ntc_<random UUID>`). Every process on the folder
   * shares one inbox, so an id must be unique across all of them, not only within one.
   */
  newId?: () => string;
  /** Where a line per new notice goes as well (the host's log), as with `notifier-cli`. */
  writeLine?: (line: string) => void;
}

const DEFAULT_MAX_AGE_DAYS = 30;
const DEFAULT_MAX_NOTICES_PER_TENANT = 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
/** How often one instance drops a tenant's notices past their age while notifying (it always does when the tenant is over its count). */
const AGE_SWEEP_INTERVAL_MS = 60_000;
/** A temporary file this old is one a writer left when it stopped between writing and linking. */
const STALE_TEMP_MS = 60 * 60 * 1_000;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const NOTICE_FILE = /^([0-9a-f]{64})\.json$/;
const ACK_FILE = /^([0-9a-f]{64})\.ack\.json$/;
const TEMP_FILE = /^\.[0-9a-f]{16}\.tmp$/;

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * A tenant's folder under `dir`: `tenants/<sha256 of the tenant id>`. Hashing keeps any tenant id
 * one fixed-length, lowercase path segment, so no id can leave the folder (`..`, `/`), overflow a
 * file name, or meet another tenant's on a case-insensitive filesystem.
 */
export function fileNotifierTenantDir(tenantId: string): string {
  return join('tenants', sha256(tenantId));
}

/** The file a notice is kept in, in its tenant's folder: the SHA-256 of its id, so any id is a safe name. */
export function fileNotifierNoticeFile(noticeId: string): string {
  return `${sha256(noticeId)}.json`;
}

function notifierError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function errorCode(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

/**
 * Refuses a folder that anyone but this process's user could open or change: notices name
 * approvals, budgets and failures. POSIX owners and modes mean nothing on Windows, so it checks
 * nothing there.
 */
function assertOwnerOnly(path: string, st: Stats): void {
  if (!st.isDirectory()) throw notifierError('NOTIFIER_DIR_INVALID', `notifier-file: ${path} is not a folder.`);
  if (process.platform === 'win32') return;
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw notifierError(
      'NOTIFIER_DIR_INSECURE',
      `notifier-file: ${path} belongs to another user (uid ${st.uid}); notices are kept only in a folder this process's user owns.`
    );
  }
  if ((st.mode & 0o077) !== 0) {
    throw notifierError(
      'NOTIFIER_DIR_INSECURE',
      `notifier-file: other users can open ${path} (mode ${(st.mode & 0o777).toString(8)}); notices are kept only in a folder its owner alone can read. Run: chmod 700 ${path}`
    );
  }
}

/**
 * Makes `path` readable by its owner only, or checks that an existing one is. `followLink` is for
 * the configured folder, which the operator may give as a link to it: its target is what is checked.
 */
function ensureOwnerOnlyDirSync(path: string, followLink: boolean): void {
  try {
    mkdirSync(path, { mode: DIR_MODE });
  } catch (err) {
    if (errorCode(err) !== 'EEXIST') throw err;
  }
  assertOwnerOnly(path, followLink ? statSync(path) : lstatSync(path));
}

/**
 * Writing a notice once relies on hard links (see `writeOnce`); a filesystem without them (FAT, some
 * network shares) is refused at start rather than at the first notice.
 */
function assertHardLinks(dir: string): void {
  const probe = join(dir, `.${randomBytes(8).toString('hex')}.tmp`);
  const linked = `${probe}.link`;
  try {
    writeFileSync(probe, '', { flag: 'wx', mode: FILE_MODE });
    linkSync(probe, linked);
  } catch (err) {
    const code = errorCode(err);
    throw notifierError(
      'NOTIFIER_DIR_INVALID',
      `notifier-file: cannot write notices in ${dir}${typeof code === 'string' ? ` (${code})` : ''}; it needs a writable folder on a filesystem with hard links.`
    );
  } finally {
    for (const path of [linked, probe]) {
      try {
        unlinkSync(path);
      } catch {
        // Not made, or already gone.
      }
    }
  }
}

/**
 * Flushes a folder's entries (a new link in it) to disk. Some platforms cannot open or flush a
 * folder; the link is there all the same, only not yet durable.
 */
async function syncDir(dir: string): Promise<void> {
  const handle = await fsp.open(dir, 'r').catch(() => undefined);
  if (!handle) return;
  try {
    await handle.sync();
  } catch {
    // As above.
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Writes `text` to `dir/name` once: whole or not at all, and never over a file already there. The
 * text goes to a temporary file of its own (random name, created exclusively, owner-only), is
 * flushed, and is then hard-linked to `name`. A link fails when the name exists, so of two processes
 * writing one name the first wins and the other gets false; a reader never sees a part-written
 * file, and a crash leaves at most a temporary file, which a later sweep removes. The file's time is
 * set to `atMs` (the notice's own time), so a sweep reads ages without opening files.
 */
async function writeOnce(dir: string, name: string, text: string, atMs: number): Promise<boolean> {
  const tmp = join(dir, `.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const handle = await fsp.open(tmp, 'wx', FILE_MODE);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    const at = new Date(atMs);
    await fsp.utimes(tmp, at, at);
    try {
      await fsp.link(tmp, join(dir, name));
    } catch (err) {
      if (errorCode(err) === 'EEXIST') return false;
      throw err;
    }
  } finally {
    await fsp.unlink(tmp).catch(() => undefined);
  }
  await syncDir(dir);
  return true;
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(path, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return undefined;
    throw err;
  }
}

async function unlinkIfThere(path: string): Promise<void> {
  try {
    await fsp.unlink(path);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err;
  }
}

/** A notice as its file keeps it: the record without its acknowledgement, which has a file of its own. */
type StoredNotice = Omit<NoticeRecord, 'acknowledged' | 'acknowledgedAt'>;

/** What one listing of a tenant's folder holds, by the hash in each file name. */
interface FolderEntries {
  readonly notices: readonly string[];
  readonly acks: ReadonlySet<string>;
  readonly temps: readonly string[];
}

async function readEntries(dir: string): Promise<FolderEntries | undefined> {
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return undefined;
    throw err;
  }
  const notices: string[] = [];
  const acks = new Set<string>();
  const temps: string[] = [];
  for (const name of names) {
    const notice = NOTICE_FILE.exec(name);
    if (notice) {
      notices.push(notice[1]!);
      continue;
    }
    const ack = ACK_FILE.exec(name);
    if (ack) acks.add(ack[1]!);
    else if (TEMP_FILE.test(name)) temps.push(name);
  }
  return { notices, acks, temps };
}

/**
 * `notifier@1` that keeps each notice as a file in a folder, so notices outlive the process and
 * every process on the folder (a server, `neusym work`, `neusym notices`) shares one inbox:
 *
 *     <dir>/tenants/<sha256 of tenant id>/<sha256 of notice id>.json       the notice
 *     <dir>/tenants/<sha256 of tenant id>/<sha256 of notice id>.ack.json   its acknowledgement
 *
 * Both are written once, whole, and never changed (`writeOnce`): the first process to notify under
 * an id keeps the notice and the first to acknowledge it acknowledges it, with no lock to leave
 * behind. Folders are owner-only (0700) and files too (0600). Notices past `maxAgeDays`, and past
 * `maxNoticesPerTenant` (acknowledged ones first), are dropped.
 */
export function createFileNotifierDriver(options: FileNotifierOptions): NotifierDriver {
  if (typeof options.dir !== 'string' || options.dir.trim().length === 0) {
    throw notifierError('NOTIFIER_CONFIG_INVALID', 'notifier-file needs "dir", the folder to keep notices in.');
  }
  const root = resolve(options.dir);
  const maxAgeMs = Math.max(1, Math.floor(options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS)) * DAY_MS;
  const maxNotices = Math.max(1, Math.floor(options.maxNoticesPerTenant ?? DEFAULT_MAX_NOTICES_PER_TENANT));
  const nowMs = (): number => (options.clock ? options.clock.nowMs() : Date.now());
  const nowIso = (): string => (options.clock ? options.clock.nowIso() : new Date().toISOString());
  const newId = options.newId ?? (() => `ntc_${randomUUID()}`);

  // The parents keep their usual mode; the folder the notices are in is the owner's alone.
  mkdirSync(dirname(root), { recursive: true });
  ensureOwnerOnlyDirSync(root, true);
  const tenantsRoot = join(root, 'tenants');
  ensureOwnerOnlyDirSync(tenantsRoot, false);
  assertHardLinks(tenantsRoot);
  // A sweep that fails (a file it may not remove) is reported once per run of failures; the notice it
  // followed is kept all the same.
  let sweepFailing = false;

  /** Tenant folders this instance made or checked (a folder made wider later is refused on next start). */
  const checkedTenantDirs = new Set<string>();
  const lastAgeSweepMs = new Map<string, number>();

  const tenantDirOf = (tenantId: string): string => join(root, fileNotifierTenantDir(tenantId));

  /** The tenant's folder, made when `create`; undefined when it has none and none is to be made. */
  const tenantDir = async (tenantId: string, create: boolean): Promise<string | undefined> => {
    const dir = tenantDirOf(tenantId);
    if (checkedTenantDirs.has(dir)) return dir;
    if (create) {
      try {
        await fsp.mkdir(dir, { mode: DIR_MODE });
      } catch (err) {
        if (errorCode(err) !== 'EEXIST') throw err;
      }
    }
    let st: Stats;
    try {
      st = await fsp.lstat(dir);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return undefined;
      throw err;
    }
    assertOwnerOnly(dir, st);
    checkedTenantDirs.add(dir);
    return dir;
  };

  const isExpired = (createdAt: string, now: number): boolean => {
    const at = Date.parse(createdAt);
    return Number.isFinite(at) && now - at > maxAgeMs;
  };

  /** The tenant's notice kept under `hash`, or undefined when there is none (or its file is not one of this tenant's). */
  const readNotice = async (dir: string, hash: string, tenantId: string): Promise<StoredNotice | undefined> => {
    const raw = await readText(join(dir, `${hash}.json`));
    if (raw === undefined) return undefined;
    let parsed: Partial<StoredNotice> | null;
    try {
      parsed = JSON.parse(raw) as Partial<StoredNotice> | null;
    } catch {
      return undefined;
    }
    // A file is the notice its name says, of the tenant its folder says: one copied in under another
    // name or into another tenant's folder is not read.
    if (
      typeof parsed?.id !== 'string' ||
      sha256(parsed.id) !== hash ||
      parsed.tenantId !== tenantId ||
      typeof parsed.createdAt !== 'string'
    ) {
      return undefined;
    }
    return parsed as StoredNotice;
  };

  /** The acknowledgement of the notice under `hash`: undefined when it has none. */
  const readAck = async (dir: string, hash: string): Promise<{ acknowledgedAt?: string } | undefined> => {
    const raw = await readText(join(dir, `${hash}.ack.json`));
    if (raw === undefined) return undefined;
    try {
      const parsed = JSON.parse(raw) as { acknowledgedAt?: unknown } | null;
      return typeof parsed?.acknowledgedAt === 'string' ? { acknowledgedAt: parsed.acknowledgedAt } : {};
    } catch {
      // The file is there, so the notice was acknowledged; only its time is lost.
      return {};
    }
  };

  const toRecord = (stored: StoredNotice, ack: { acknowledgedAt?: string } | undefined): NoticeRecord => ({
    ...stored,
    acknowledged: ack !== undefined,
    ...(ack?.acknowledgedAt !== undefined ? { acknowledgedAt: ack.acknowledgedAt } : {}),
  });

  /** Drops a notice: its file first, so a crash between the two never reopens an acknowledged one. */
  const dropNotice = async (dir: string, hash: string): Promise<void> => {
    await unlinkIfThere(join(dir, `${hash}.json`));
    await unlinkIfThere(join(dir, `${hash}.ack.json`));
  };

  /**
   * Drops the tenant's notices past their age, then the oldest past its count (acknowledged ones
   * first), and removes what writers left: acknowledgements of dropped notices and old temporary
   * files. Ages come from the files' times, which `writeOnce` sets to the notices' own.
   */
  const sweep = async (dir: string): Promise<void> => {
    const entries = await readEntries(dir);
    if (!entries) return;
    const now = nowMs();
    const ageDue = now - (lastAgeSweepMs.get(dir) ?? Number.NEGATIVE_INFINITY) >= AGE_SWEEP_INTERVAL_MS;
    if (!ageDue && entries.notices.length <= maxNotices) return;
    lastAgeSweepMs.set(dir, now);

    const kept: { hash: string; atMs: number; acknowledged: boolean }[] = [];
    for (const hash of entries.notices) {
      let atMs: number;
      try {
        atMs = (await fsp.stat(join(dir, `${hash}.json`))).mtimeMs;
      } catch (err) {
        if (errorCode(err) === 'ENOENT') continue;
        throw err;
      }
      if (now - atMs > maxAgeMs) await dropNotice(dir, hash);
      else kept.push({ hash, atMs, acknowledged: entries.acks.has(hash) });
    }
    if (kept.length > maxNotices) {
      const victims = kept
        .sort((a, b) => Number(b.acknowledged) - Number(a.acknowledged) || a.atMs - b.atMs || a.hash.localeCompare(b.hash))
        .slice(0, kept.length - maxNotices);
      for (const victim of victims) await dropNotice(dir, victim.hash);
    }
    const noticeHashes = new Set(entries.notices);
    for (const hash of entries.acks) {
      if (!noticeHashes.has(hash)) await unlinkIfThere(join(dir, `${hash}.ack.json`));
    }
    for (const name of entries.temps) {
      try {
        if (now - (await fsp.stat(join(dir, name))).mtimeMs > STALE_TEMP_MS) await unlinkIfThere(join(dir, name));
      } catch (err) {
        if (errorCode(err) !== 'ENOENT') throw err;
      }
    }
  };

  /** The tenant's notice `noticeId` as it is kept now, or undefined when there is none. */
  const readRecord = async (dir: string, tenantId: string, noticeId: string): Promise<NoticeRecord | undefined> => {
    const hash = sha256(noticeId);
    const stored = await readNotice(dir, hash, tenantId);
    return stored ? toRecord(stored, await readAck(dir, hash)) : undefined;
  };

  return {
    async notify(input: NoticeInput): Promise<NoticeRecord> {
      assertNoticeTenantId(input?.tenantId, 'notify');
      const id = input.id?.trim() || newId();
      const dir = (await tenantDir(input.tenantId, true))!;
      // An id the tenant already has names that notice: a retry changes nothing.
      const existing = await readRecord(dir, input.tenantId, id);
      if (existing) return existing;
      const createdAtMs = nowMs();
      const stored: StoredNotice = {
        id,
        tenantId: input.tenantId,
        kind: input.kind,
        ref: input.ref,
        title: input.title,
        summary: input.summary,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
        ...(input.urgency !== undefined ? { urgency: input.urgency } : {}),
        ...(input.metadata !== undefined ? { metadata: { ...input.metadata } } : {}),
        createdAt: nowIso(),
      };
      if (!(await writeOnce(dir, fileNotifierNoticeFile(id), `${JSON.stringify(stored)}\n`, createdAtMs))) {
        // Another process notified under the id first: its notice is the one kept.
        const kept = await readRecord(dir, input.tenantId, id);
        if (kept) return kept;
        throw notifierError(
          'NOTIFIER_NOTICE_UNREADABLE',
          `notifier-file: the file of notice "${id}" exists in ${dir} but is not that notice; it was left as it is.`
        );
      }
      const record = toRecord(stored, undefined);
      options.writeLine?.(formatNoticeLine(record));
      try {
        await sweep(dir);
        sweepFailing = false;
      } catch (err) {
        if (!sweepFailing) {
          const code = errorCode(err);
          process.emitWarning(
            `notifier-file could not drop old notices in ${dir}${typeof code === 'string' ? ` (${code})` : ''}; they stay until a later sweep succeeds.`,
            { code: 'NEUSYM_NOTIFIER_SWEEP' }
          );
        }
        sweepFailing = true;
      }
      return record;
    },

    async listNotices(filter: ListNoticesFilter): Promise<readonly NoticeRecord[]> {
      assertNoticeTenantId(filter?.tenantId, 'listNotices');
      const dir = await tenantDir(filter.tenantId, false);
      const entries = dir !== undefined ? await readEntries(dir) : undefined;
      if (dir === undefined || entries === undefined) return [];
      const now = nowMs();
      const out: NoticeRecord[] = [];
      for (const hash of entries.notices) {
        const acknowledged = entries.acks.has(hash);
        if (filter.acknowledged !== undefined && acknowledged !== filter.acknowledged) continue;
        const stored = await readNotice(dir, hash, filter.tenantId);
        if (!stored) continue;
        if (isExpired(stored.createdAt, now)) {
          await dropNotice(dir, hash);
          continue;
        }
        if (filter.kind !== undefined && stored.kind !== filter.kind) continue;
        out.push(toRecord(stored, acknowledged ? ((await readAck(dir, hash)) ?? {}) : undefined));
      }
      return out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },

    async acknowledge(tenantId: string, noticeId: string): Promise<boolean> {
      assertNoticeTenantId(tenantId, 'acknowledge');
      if (typeof noticeId !== 'string' || noticeId.length === 0) return false;
      const dir = await tenantDir(tenantId, false);
      if (dir === undefined) return false;
      const hash = sha256(noticeId);
      const stored = await readNotice(dir, hash, tenantId);
      if (!stored || isExpired(stored.createdAt, nowMs())) return false;
      // Written once: of two processes acknowledging one notice, only the first gets true.
      return writeOnce(dir, `${hash}.ack.json`, `${JSON.stringify({ acknowledgedAt: nowIso() })}\n`, nowMs());
    },

    async checkReady(): Promise<void> {
      await fsp.access(tenantsRoot, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
    },

    async close(): Promise<void> {
      // Every write is finished before its call returns; nothing is held open between calls.
    },
  };
}

export const fileNotifierDriver: DriverDefinition<NotifierDriver> = {
  manifest: FILE_NOTIFIER_MANIFEST,
  contract: NOTIFIER_CONTRACT,
  create(env, config) {
    const writeLine =
      typeof env.runtime?.writeLine === 'function' ? (env.runtime.writeLine as (line: string) => void) : undefined;
    // No `env.ids`: a notice id names the notice for every process on the folder, and a host's id
    // generator need only be unique within its own process.
    return createFileNotifierDriver({
      dir: config.dir as string,
      clock: env.clock,
      ...(typeof config.maxAgeDays === 'number' ? { maxAgeDays: config.maxAgeDays } : {}),
      ...(typeof config.maxNoticesPerTenant === 'number' ? { maxNoticesPerTenant: config.maxNoticesPerTenant } : {}),
      ...(writeLine ? { writeLine } : {}),
    });
  },
};

export default fileNotifierDriver;
