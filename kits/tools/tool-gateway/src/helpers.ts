import { ACTION_OUTCOME_NOT_STARTED, type ToolDefinition, type ToolDescriptor } from '@neusym/contract-tools';
import { REDACTED } from '@neusym/sdk';

/**
 * A refusal raised before the tool was called: nothing happened, so a stage before this one (a
 * write-ahead operation journal) forgets the attempt instead of recording an unknown outcome that
 * would lock its operation key. The message and code are kept.
 */
export function notStarted(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  return Object.assign(new Error(message, { cause: err }), {
    ...(code !== undefined ? { code } : {}),
    outcome: ACTION_OUTCOME_NOT_STARTED,
  });
}

/**
 * A copy of `err` whose message went through `redact`, keeping a string `code`. It has no `cause`
 * and a fresh stack, since both would carry the original text (and any credential it echoed).
 */
export function redactedError(err: unknown, redact: ((text: string) => string) | undefined): Error {
  const message = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  return Object.assign(new Error(redact ? redact(message) : message), code !== undefined ? { code } : {});
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

/**
 * Copies everything but `execute` into a frozen descriptor. Validation reads this copy, so neither
 * a caller holding a descriptor nor the registrant mutating its original object can change it.
 */
export function describeTool(tool: ToolDefinition): ToolDescriptor {
  const descriptor: ToolDescriptor = {
    name: tool.name,
    description: tool.description,
    effect: tool.effect,
    inputSchema: structuredClone(tool.inputSchema),
    ...(tool.dataContract ? { dataContract: structuredClone(tool.dataContract) } : {}),
    ...(tool.credentialTarget ? { credentialTarget: tool.credentialTarget } : {}),
    ...(tool.idempotentByOpKey === true ? { idempotentByOpKey: true } : {}),
    ...(tool.parallelSafe === true ? { parallelSafe: true } : {}),
    ...(tool.declassifies ? { declassifies: structuredClone(tool.declassifies) } : {}),
    ...(tool.probeDeclassifies ? { probeDeclassifies: structuredClone(tool.probeDeclassifies) } : {}),
    ...(tool.targetStateKeyFields !== undefined ? { targetStateKeyFields: [...tool.targetStateKeyFields] } : {}),
    ...(typeof tool.readTargetState === 'function' ? { bindsTargetState: true } : {}),
    ...(typeof tool.probeOperation === 'function' ? { supportsProbe: true } : {}),
  };
  return deepFreeze(descriptor);
}

/** Whether `value` holds the redaction marker anywhere (a string, or inside an array or object). */
export function holdsRedactedValue(value: unknown): boolean {
  if (typeof value === 'string') return value.includes(REDACTED);
  if (Array.isArray(value)) return value.some(holdsRedactedValue);
  if (value !== null && typeof value === 'object') return Object.values(value).some(holdsRedactedValue);
  return false;
}

/**
 * The argument names that pick a target-reading tool's target and hold a redacted value: those of
 * its `targetStateKeyFields`, or of all its arguments when it declares none.
 */
export function redactedTargetKeys(descriptor: ToolDescriptor, args: Readonly<Record<string, unknown>>): string[] {
  const keys = descriptor.targetStateKeyFields ?? Object.keys(args);
  return keys.filter((k) => Object.hasOwn(args, k) && holdsRedactedValue(args[k]));
}

/** Whether `toolName` is one of `patterns`: an exact name, or a `prefix.*` namespace. */
export function matchesToolPattern(toolName: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => (p.endsWith('.*') ? toolName.startsWith(p.slice(0, -1)) : p === toolName));
}
