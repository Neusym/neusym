export type FaultAction = (callIndex: number, context?: Record<string, unknown>) => Error | void;

export interface FaultRule {
  operation: string;
  /** 1-based invocation count on which to trigger, or `'always'`. */
  atCall?: number | 'always';
  remaining?: number;
  error: Error | ((callIndex: number) => Error);
}

/**
 * Deterministic fault injector for crash, timeout, and retry acceptance tests.
 */
export class FaultInjector {
  private readonly callCounts = new Map<string, number>();
  private readonly rules: FaultRule[] = [];

  inject(rule: FaultRule): void {
    this.rules.push({ ...rule });
  }

  failOnce(operation: string, error: Error, atCall: number = 1): void {
    this.inject({ operation, atCall, remaining: 1, error });
  }

  failAlways(operation: string, error: Error): void {
    this.inject({ operation, atCall: 'always', error });
  }

  check(operation: string): void {
    const count = (this.callCounts.get(operation) ?? 0) + 1;
    this.callCounts.set(operation, count);

    for (const rule of this.rules) {
      if (rule.operation !== operation) continue;
      if (rule.remaining !== undefined && rule.remaining <= 0) continue;
      const matches = rule.atCall === 'always' || rule.atCall === undefined || rule.atCall === count;
      if (!matches) continue;
      if (rule.remaining !== undefined) rule.remaining--;
      throw typeof rule.error === 'function' ? rule.error(count) : rule.error;
    }
  }

  getCallCount(operation: string): number {
    return this.callCounts.get(operation) ?? 0;
  }

  clear(): void {
    this.rules.length = 0;
    this.callCounts.clear();
  }
}
