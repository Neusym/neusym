import type { IntakePort, TrustedProducerOptions } from '@neusym/contract-intake';
import type { TaskProducer } from './admission.js';

const DEFAULT_MAX_SOURCES = 10_000;

export interface TrustedProducerTokensOptions {
  /** Makes a new token. A token authenticates its source: make it unguessable (the host's CSPRNG). */
  readonly newToken: () => string;
  /**
   * Sources whose tokens are kept before the least recently used goes (default 10_000); that
   * source's next use gets a new token, registered again.
   */
  readonly maxSources?: number;
}

/** A host's own producer: its token always comes once its registration on the intake landed. */
export interface TrustedProducer extends TaskProducer {
  token(intake: IntakePort): Promise<string>;
}

export interface TrustedProducerTokens {
  /**
   * The producer for `source`: one token per source, registered with `options` on each `intake@1`
   * that does not hold it yet. A source's `options` are those of its registration on that intake.
   */
  producer(source: string, options?: TrustedProducerOptions): TrustedProducer;
}

interface Registration {
  readonly token: string;
  readonly done: Promise<void>;
}

/**
 * The producer tokens a host holds for its own sources (the CLI's `cli`; a server's per tenant and
 * actor), and their registrations: each intake instance is given a source's token once, however
 * many requests ask at the same time, and again after a reload hands the host a new intake. A
 * registration is awaited (it may be persisted); one that fails is tried again on the next use.
 */
export function createTrustedProducerTokens(options: TrustedProducerTokensOptions): TrustedProducerTokens {
  const maxSources = Math.max(1, options.maxSources ?? DEFAULT_MAX_SOURCES);
  /** Each source's token, least recently used first. */
  const tokens = new Map<string, string>();
  /** Per intake instance: the registration of each source's token on it, least recently used first. */
  const registered = new WeakMap<IntakePort, Map<string, Registration>>();

  const tokenOf = (source: string): string => {
    const token = tokens.get(source) ?? options.newToken();
    if (typeof token !== 'string' || token.length === 0) {
      throw new Error('A producer token must be a non-empty string.');
    }
    touchBounded(tokens, source, token, maxSources);
    return token;
  };

  return {
    producer(source, producerOptions) {
      if (typeof source !== 'string' || source.length === 0) {
        throw new Error('A producer source must be a non-empty string.');
      }
      return {
        source,
        async token(intake) {
          const token = tokenOf(source);
          let held = registered.get(intake);
          if (held === undefined) {
            held = new Map();
            registered.set(intake, held);
          }
          let registration = held.get(source);
          if (registration === undefined || registration.token !== token) {
            const done = Promise.resolve().then(() => intake.registerTrustedProducer(source, token, producerOptions));
            const entry: Registration = { token, done };
            registration = entry;
            const holder = held;
            // A failed registration is forgotten, so the next use of the source registers again.
            done.catch(() => {
              if (holder.get(source) === entry) holder.delete(source);
            });
          }
          touchBounded(held, source, registration, maxSources);
          await registration.done;
          return token;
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
