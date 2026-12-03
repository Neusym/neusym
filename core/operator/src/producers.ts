import type { IntakePort } from '@neusym/contract-intake';
import type { RuntimeContext } from '@neusym/sdk';
import type { TaskProducer } from './admission.js';

const DEFAULT_MAX_REGISTRATIONS = 10_000;

export interface TrustedProducerTokensOptions {
  /** Makes a new token. A token authenticates its source: make it unguessable (the host's CSPRNG). */
  readonly newToken: () => string;
  /**
   * Tenant and source pairs whose token (and its registration on each intake) is kept before the
   * least recently used goes (default 10_000); that pair's next use gets a new token, registered
   * again.
   */
  readonly maxRegistrations?: number;
}

/** A host's own producer: its token always comes once its registration in the tenant landed. */
export interface TrustedProducer extends TaskProducer {
  token(intake: IntakePort, ctx: RuntimeContext): Promise<string>;
  forget(intake: IntakePort, ctx: RuntimeContext): void;
}

export interface TrustedProducerTokens {
  /**
   * The producer for `source`: a token of its own in each tenant it sends to, registered there on
   * each `intake@1` instance that this process has not registered it on yet.
   */
  producer(source: string): TrustedProducer;
}

interface Registration {
  readonly token: string;
  readonly done: Promise<void>;
}

/**
 * The producer tokens a host holds for its own intake sources (the CLI's `cli`, a server's
 * `api:<tenant>:<actor>`), and their registrations.
 *
 * `intake@1` keeps a producer's tokens per tenant in the store, several live at once, so every
 * process sharing the store authenticates each one and processes that register their own token for
 * one source never end each other's (no `replace`: that is for a rotated configured secret). A
 * registration is a store write, though, so this keeps one token per tenant and source and
 * registers it once per intake instance (again after a reload brings a new one), not on every
 * request: requests that ask at the same time wait for the same registration, and one that failed
 * is tried again on the next use. Should intake stop authenticating it (the store's live set moved
 * past it and the intake no longer remembers its own), `forget` drops it and the next use
 * registers again; `admitOrCreateTask` does that and asks once more.
 */
export function createTrustedProducerTokens(options: TrustedProducerTokensOptions): TrustedProducerTokens {
  const maxRegistrations = Math.max(1, options.maxRegistrations ?? DEFAULT_MAX_REGISTRATIONS);
  /** Each tenant and source's token, least recently used first. */
  const tokens = new Map<string, string>();
  /** Per intake instance: each tenant and source's registration on it, least recently used first. */
  const registered = new WeakMap<IntakePort, Map<string, Registration>>();

  const tokenOf = (key: string): string => {
    const token = tokens.get(key) ?? options.newToken();
    if (typeof token !== 'string' || token.length === 0) {
      throw new Error('A producer token must be a non-empty string.');
    }
    touchBounded(tokens, key, token, maxRegistrations);
    return token;
  };
  const registrationsOn = (intake: IntakePort): Map<string, Registration> => {
    let held = registered.get(intake);
    if (held === undefined) {
      held = new Map();
      registered.set(intake, held);
    }
    return held;
  };

  return {
    producer(source) {
      if (typeof source !== 'string' || source.length === 0) {
        throw new Error('A producer source must be a non-empty string.');
      }
      const keyOf = (ctx: RuntimeContext): string => `${ctx.tenantId}\u0000${source}`;
      return {
        source,
        async token(intake, ctx) {
          const key = keyOf(ctx);
          const token = tokenOf(key);
          const held = registrationsOn(intake);
          let registration = held.get(key);
          if (registration === undefined || registration.token !== token) {
            const done = Promise.resolve().then(() => intake.registerTrustedProducer(ctx, source, token));
            const entry: Registration = { token, done };
            registration = entry;
            // A failed registration is forgotten, so the next use of the source registers again.
            done.catch(() => {
              if (held.get(key) === entry) held.delete(key);
            });
          }
          touchBounded(held, key, registration, maxRegistrations);
          await registration.done;
          return token;
        },
        forget(intake, ctx) {
          registered.get(intake)?.delete(keyOf(ctx));
        },
      };
    },
  };
}

/** Sets `key` as the most recently used entry, then drops the least recently used past `max`. */
function touchBounded<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
