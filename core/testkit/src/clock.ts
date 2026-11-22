import type { Clock } from '@nsym/sdk';

const DEFAULT_START_MS = 1_767_225_600_000; // 2026-01-01T00:00:00.000Z

export class FakeClock implements Clock {
  private currentMs: number;

  constructor(initialMs: number = DEFAULT_START_MS) {
    this.currentMs = initialMs;
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }

  advance(deltaMs: number): number {
    if (deltaMs < 0) {
      throw new Error(`FakeClock.advance requires non-negative deltaMs, got ${deltaMs}`);
    }
    this.currentMs += deltaMs;
    return this.currentMs;
  }

  set(epochMs: number): void {
    this.currentMs = epochMs;
  }
}
