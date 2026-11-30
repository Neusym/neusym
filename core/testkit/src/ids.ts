import type { IdGenerator } from '@neusym/sdk';

export interface SeqIdGeneratorOptions {
  /**
   * Distinguishes generators that write to the same store. Counters start again at 1 in every new
   * generator, so a test that simulates a restart gives the second process its own namespace, the
   * way a real id generator never repeats an id from an earlier process.
   */
  namespace?: string;
}

export class SeqIdGenerator implements IdGenerator {
  private readonly counters = new Map<string, number>();
  private readonly namespace: string;

  constructor(options: SeqIdGeneratorOptions = {}) {
    this.namespace = options.namespace ? `${options.namespace}_` : '';
  }

  next(prefix: string = 'id'): string {
    const nextNum = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, nextNum);
    return `${prefix}_${this.namespace}${String(nextNum).padStart(4, '0')}`;
  }

  reset(): void {
    this.counters.clear();
  }
}
