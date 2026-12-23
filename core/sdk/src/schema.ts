import { checkSchemaPattern, unsafeSchemaPattern } from './schema-pattern.js';

// How long a schema `pattern`, and a string checked against one, may be (ReDoS bounds; see schema-pattern.ts).
export { MAX_PATTERN_INPUT_LENGTH, MAX_SCHEMA_PATTERN_LENGTH } from './schema-pattern.js';

export type ConfigFieldType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';

export interface ConfigPropertySchema {
  readonly type: ConfigFieldType;
  readonly description?: string;
  readonly default?: unknown;
  readonly enum?: readonly (string | number | boolean)[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly items?: ConfigPropertySchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly properties?: Readonly<Record<string, ConfigPropertySchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | ConfigPropertySchema;
}

export interface ConfigSchema {
  readonly type: 'object';
  readonly additionalProperties?: boolean;
  readonly required?: readonly string[];
  readonly properties: Readonly<Record<string, ConfigPropertySchema>>;
}

export interface ConfigValidationSuccess {
  readonly ok: true;
  readonly value: Record<string, unknown>;
}

export interface ConfigValidationFailure {
  readonly ok: false;
  readonly errors: readonly string[];
}

export type ConfigValidationResult = ConfigValidationSuccess | ConfigValidationFailure;

export const EMPTY_CONFIG_SCHEMA: ConfigSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {},
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Keys a config object may not have, at any depth; the loader's YAML reader refuses the same three,
 * so a config means the same written in YAML or JSON. `__proto__` would set the validated object's
 * prototype (its keys then read through as config), and all three steer code that merges config
 * into other objects.
 */
const FORBIDDEN_CONFIG_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Adds `key` to `target` as an own data property, never through a setter such as `__proto__`'s. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** The path of the first forbidden key inside a value copied without a schema, or undefined. */
function forbiddenKeyPath(value: unknown, path: string): string | undefined {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = forbiddenKeyPath(value[i], `${path}[${i}]`);
      if (found) return found;
    }
  } else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_CONFIG_KEYS.has(k)) return `${path}.${k}`;
      const found = forbiddenKeyPath(v, `${path}.${k}`);
      if (found) return found;
    }
  }
  return undefined;
}

function matchesType(type: ConfigFieldType, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
  }
}

function describeActualType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function validateValue(
  schema: ConfigPropertySchema,
  value: unknown,
  path: string,
  errors: string[]
): unknown {
  if (!matchesType(schema.type, value)) {
    errors.push(`${path}: expected ${schema.type}, got ${describeActualType(value)}.`);
    return value;
  }

  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) {
    errors.push(`${path}: value ${JSON.stringify(value)} is not in enum [${schema.enum.join(', ')}].`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: length ${value.length} is less than minLength ${schema.minLength}.`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: length ${value.length} is greater than maxLength ${schema.maxLength}.`);
    }
    if (schema.pattern !== undefined) {
      // A broken, unsafe (schema-pattern.ts) or unmatched pattern fails closed.
      const failed = checkSchemaPattern(schema.pattern, value);
      if (failed) errors.push(`${path}: ${failed}.`);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: value ${value} is less than minimum ${schema.minimum}.`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: value ${value} is greater than maximum ${schema.maximum}.`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: ${value.length} items is less than minItems ${schema.minItems}.`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${path}: ${value.length} items is greater than maxItems ${schema.maxItems}.`);
    }
    if (schema.items) {
      return value.map((item, idx) => validateValue(schema.items!, item, `${path}[${idx}]`, errors));
    }
    const forbidden = forbiddenKeyPath(value, path);
    if (forbidden) errors.push(`${forbidden}: this key is not allowed in config.`);
    return [...value];
  }

  if (isPlainObject(value)) {
    const props = schema.properties ?? {};
    const out: Record<string, unknown> = {};
    const allowAdditional = schema.additionalProperties === true;
    const additionalSchema =
      typeof schema.additionalProperties === 'object' && schema.additionalProperties !== null
        ? schema.additionalProperties
        : undefined;

    for (const [k, propSchema] of Object.entries(props)) {
      if (FORBIDDEN_CONFIG_KEYS.has(k)) continue;
      if (Object.hasOwn(value, k) && value[k] !== undefined) {
        setOwn(out, k, validateValue(propSchema, value[k], `${path}.${k}`, errors));
      } else if ('default' in propSchema && propSchema.default !== undefined) {
        const cloned = structuredClone(propSchema.default);
        // A default goes through the same path as a supplied value, so nested defaults (inside an
        // object default, or in the items of an array default) are filled in either way.
        setOwn(
          out,
          k,
          (propSchema.type === 'object' && isPlainObject(cloned)) || (propSchema.type === 'array' && Array.isArray(cloned))
            ? validateValue(propSchema, cloned, `${path}.${k}`, errors)
            : cloned
        );
      }
    }

    for (const req of schema.required ?? []) {
      if (!Object.hasOwn(out, req) || out[req] === undefined) {
        errors.push(`${path}.${req}: missing required property.`);
      }
    }

    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_CONFIG_KEYS.has(k)) {
        errors.push(`${path}.${k}: this key is not allowed in config.`);
        continue;
      }
      if (Object.hasOwn(props, k)) continue;
      if (v === undefined) continue;
      if (allowAdditional) {
        const forbidden = forbiddenKeyPath(v, `${path}.${k}`);
        if (forbidden) errors.push(`${forbidden}: this key is not allowed in config.`);
        else setOwn(out, k, structuredClone(v));
      } else if (additionalSchema) {
        setOwn(out, k, validateValue(additionalSchema, v, `${path}.${k}`, errors));
      } else {
        errors.push(`${path}.${k}: unknown config key.`);
      }
    }

    return out;
  }

  return value;
}

/**
 * Validates raw config overrides against a manifest `configSchema`, applying declared defaults
 * and rejecting unknown keys, missing required keys, or wrong value types.
 */
export function validateConfig(
  schema: ConfigSchema,
  rawInput: unknown = {},
  subject = 'config'
): ConfigValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(rawInput)) {
    return {
      ok: false,
      errors: [`${subject}: expected object, got ${describeActualType(rawInput)}.`],
    };
  }
  const value = validateValue(
    {
      type: 'object',
      additionalProperties: schema.additionalProperties ?? false,
      required: schema.required,
      properties: schema.properties,
    },
    rawInput,
    subject,
    errors
  ) as Record<string, unknown>;

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value };
}

// -------------------------------------------------------------------------
// Data schemas (JSON Schema subset) for values a model proposes, such as a task's structured output.
// Unlike config schemas these follow JSON Schema defaults: extra object keys are allowed unless
// `additionalProperties` is false, and no defaults are applied.
// -------------------------------------------------------------------------

export type JsonSchema = Readonly<Record<string, unknown>>;

const JSON_SCHEMA_TYPES: ReadonlySet<string> = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
  'null',
]);

/** Keywords `validateJsonValue` enforces, plus annotations it may safely ignore. */
const SUPPORTED_JSON_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'type',
  'enum',
  'const',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'anyOf',
  'oneOf',
  '$schema',
  '$id',
  'title',
  'description',
  'examples',
]);

/** How many schemas one `anyOf` or `oneOf` may list. */
export const MAX_SCHEMA_ALTERNATIVES = 16;
/**
 * How many alternatives `anyOf` / `oneOf` may multiply to along one path of a schema (a union of 4
 * inside a union of 8 makes 32), which bounds how often one value is checked: at most this many
 * times the work of a schema without unions.
 */
export const MAX_NESTED_ALTERNATIVES = 64;
const UNION_KEYWORDS = ['anyOf', 'oneOf'] as const;

/** Why the union at `node[key]` cannot be enforced inside `alternatives` already open, or undefined. */
function unionProblem(node: Readonly<Record<string, unknown>>, key: (typeof UNION_KEYWORDS)[number], alternatives: number): string | undefined {
  const list = node[key];
  if (!Array.isArray(list) || list.length === 0) return 'must be a non-empty array of schemas';
  if (list.length > MAX_SCHEMA_ALTERNATIVES) return `lists ${list.length} schemas, more than ${MAX_SCHEMA_ALTERNATIVES}`;
  if (alternatives * list.length > MAX_NESTED_ALTERNATIVES) {
    return `nested anyOf/oneOf multiply to ${alternatives * list.length} alternatives, more than ${MAX_NESTED_ALTERNATIVES}`;
  }
  return undefined;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function jsonTypeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    default:
      return typeof value === type;
  }
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bArr = b as unknown[];
    return a.length === bArr.length && a.every((item, i) => jsonEqual(item, bArr[i]));
  }
  const aKeys = Object.keys(a);
  const bObj = b as Record<string, unknown>;
  return (
    aKeys.length === Object.keys(bObj).length &&
    aKeys.every((k) => Object.hasOwn(bObj, k) && jsonEqual((a as Record<string, unknown>)[k], bObj[k]))
  );
}

/**
 * Lists every place `schema` uses something `validateJsonValue` cannot enforce (an unknown keyword
 * such as `allOf` or `$ref`, a malformed value, or unions past their bounds). A schema with findings
 * must be refused up front: silently skipping a keyword would accept values the schema author meant
 * to reject.
 */
export function findUnsupportedJsonSchema(schema: unknown, path = '$'): readonly string[] {
  const issues: string[] = [];
  const visit = (node: unknown, at: string, alternatives = 1): void => {
    if (!isPlainObject(node)) {
      issues.push(`${at}: schema must be an object.`);
      return;
    }
    for (const key of Object.keys(node)) {
      if (!SUPPORTED_JSON_SCHEMA_KEYWORDS.has(key)) issues.push(`${at}: unsupported keyword "${key}".`);
    }
    if (Array.isArray(node.type) && node.type.length === 0) {
      issues.push(`${at}.type: type list must not be empty.`);
    }
    const types = node.type === undefined ? [] : Array.isArray(node.type) ? node.type : [node.type];
    for (const t of types) {
      if (typeof t !== 'string' || !JSON_SCHEMA_TYPES.has(t)) {
        issues.push(`${at}.type: unknown type ${JSON.stringify(t)}.`);
      }
    }
    if (node.enum !== undefined && !Array.isArray(node.enum)) issues.push(`${at}.enum: must be an array.`);
    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || node.required.some((r) => typeof r !== 'string')) {
        issues.push(`${at}.required: must be an array of strings.`);
      }
    }
    for (const numKey of ['minItems', 'maxItems', 'minLength', 'maxLength', 'minimum', 'maximum']) {
      if (node[numKey] !== undefined && (typeof node[numKey] !== 'number' || !Number.isFinite(node[numKey]))) {
        issues.push(`${at}.${numKey}: must be a finite number.`);
      }
    }
    if (node.pattern !== undefined) {
      if (typeof node.pattern !== 'string') {
        issues.push(`${at}.pattern: must be a string.`);
      } else {
        const unsafe = unsafeSchemaPattern(node.pattern);
        if (unsafe) issues.push(`${at}.pattern: ${unsafe}.`);
      }
    }
    if (node.properties !== undefined) {
      if (!isPlainObject(node.properties)) {
        issues.push(`${at}.properties: must be an object.`);
      } else {
        for (const [k, child] of Object.entries(node.properties)) visit(child, `${at}.properties.${k}`, alternatives);
      }
    }
    if (node.items !== undefined) visit(node.items, `${at}.items`, alternatives);
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
      visit(node.additionalProperties, `${at}.additionalProperties`, alternatives);
    }
    for (const key of UNION_KEYWORDS) {
      if (node[key] === undefined) continue;
      const problem = unionProblem(node, key, alternatives);
      if (problem) {
        issues.push(`${at}.${key}: ${problem}.`);
        continue;
      }
      const list = node[key] as unknown[];
      list.forEach((child, i) => visit(child, `${at}.${key}[${i}]`, alternatives * list.length));
    }
  };
  visit(schema, path);
  return issues;
}

/** How `validateJsonValue` words its messages. The verdict is the same either way. */
export interface JsonValidationOptions {
  /**
   * False: no message quotes the value, or any part of it, or names a property the schema does not
   * declare (such a property shows as `*` in a path). What is left is the schema's own words, the
   * path through its declared properties and array indexes, types, lengths and counts. For messages
   * that go back to an agent as a prompt: text the agent wrote (or copied from what it read) must
   * never come back to it as the platform's own words. Default true.
   */
  readonly quoteValues?: boolean;
}

/**
 * Validates a JSON value against a schema accepted by `findUnsupportedJsonSchema`.
 * Returns one message per violation; an empty list means the value matches.
 */
export function validateJsonValue(
  schema: JsonSchema,
  value: unknown,
  path = '$',
  options: JsonValidationOptions = {}
): readonly string[] {
  const quote = options.quoteValues !== false;
  // `errors` collects into the list it is given, so a union can check each of its schemas apart.
  const visit = (node: JsonSchema, v: unknown, at: string, errors: string[], alternatives: number): void => {
    if (node.type !== undefined) {
      const types = (Array.isArray(node.type) ? node.type : [node.type]) as string[];
      if (!types.some((t) => jsonTypeMatches(t, v))) {
        errors.push(`${at}: expected ${types.join(' or ')}, got ${jsonTypeOf(v)}.`);
        return;
      }
    }
    if (Array.isArray(node.enum) && !node.enum.some((option) => jsonEqual(option, v))) {
      errors.push(`${at}: value ${quote ? `${JSON.stringify(v)} ` : ''}is not one of ${JSON.stringify(node.enum)}.`);
    }
    if ('const' in node && !jsonEqual(node.const, v)) {
      errors.push(`${at}: value must equal ${JSON.stringify(node.const)}.`);
    }
    if (typeof v === 'string') {
      if (typeof node.minLength === 'number' && v.length < node.minLength) {
        errors.push(`${at}: length ${v.length} is less than minLength ${node.minLength}.`);
      }
      if (typeof node.maxLength === 'number' && v.length > node.maxLength) {
        errors.push(`${at}: length ${v.length} is greater than maxLength ${node.maxLength}.`);
      }
      if (typeof node.pattern === 'string') {
        // A schema with a broken pattern fails closed: the value is refused, never let through. So does
        // one that could backtrack catastrophically, and a value too long to check (schema-pattern.ts).
        const failed = checkSchemaPattern(node.pattern, v, quote);
        if (failed) errors.push(`${at}: ${failed}.`);
      }
    }
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        errors.push(quote ? `${at}: expected a finite number, got ${v}.` : `${at}: expected a finite number.`);
      } else {
        if (typeof node.minimum === 'number' && v < node.minimum) {
          errors.push(`${at}: value ${quote ? `${v} ` : ''}is less than minimum ${node.minimum}.`);
        }
        if (typeof node.maximum === 'number' && v > node.maximum) {
          errors.push(`${at}: value ${quote ? `${v} ` : ''}is greater than maximum ${node.maximum}.`);
        }
      }
    }
    if (Array.isArray(v)) {
      if (typeof node.minItems === 'number' && v.length < node.minItems) {
        errors.push(`${at}: ${v.length} items is less than minItems ${node.minItems}.`);
      }
      if (typeof node.maxItems === 'number' && v.length > node.maxItems) {
        errors.push(`${at}: ${v.length} items is greater than maxItems ${node.maxItems}.`);
      }
      if (isPlainObject(node.items)) {
        v.forEach((item, i) => visit(node.items as JsonSchema, item, `${at}[${i}]`, errors, alternatives));
      }
    }
    if (isPlainObject(v)) {
      const props = isPlainObject(node.properties) ? (node.properties as Record<string, JsonSchema>) : {};
      for (const req of Array.isArray(node.required) ? (node.required as string[]) : []) {
        if (!Object.hasOwn(v, req) || v[req] === undefined) errors.push(`${at}.${req}: missing required property.`);
      }
      for (const [k, child] of Object.entries(v)) {
        if (Object.hasOwn(props, k)) {
          visit(props[k]!, child, `${at}.${k}`, errors, alternatives);
        } else if (node.additionalProperties === false) {
          errors.push(`${at}.${quote ? k : '*'}: unexpected property.`);
        } else if (isPlainObject(node.additionalProperties)) {
          visit(node.additionalProperties as JsonSchema, child, `${at}.${quote ? k : '*'}`, errors, alternatives);
        }
      }
    }
    // anyOf: at least one of the schemas matches; oneOf: exactly one does. Malformed or past their
    // bounds they fail closed, so a schema findUnsupportedJsonSchema was never asked about is safe too.
    for (const key of UNION_KEYWORDS) {
      if (node[key] === undefined) continue;
      const list = node[key] as unknown[];
      const problem = unionProblem(node, key, alternatives) ?? (list.every(isPlainObject) ? undefined : 'must list schema objects');
      if (problem) {
        errors.push(`${at}: schema ${key} cannot be enforced (it ${problem}).`);
        continue;
      }
      const misses: string[] = [];
      let matched = 0;
      for (const [i, child] of list.entries()) {
        const own: string[] = [];
        visit(child as JsonSchema, v, at, own, alternatives * list.length);
        if (own.length === 0) matched++;
        else misses.push(`[${i}] ${own[0]}`);
        if (key === 'anyOf' && matched > 0) break;
      }
      if (matched === 0) errors.push(`${at}: value matches none of the ${key} schemas: ${misses.join(' ')}`);
      else if (key === 'oneOf' && matched > 1) errors.push(`${at}: value matches ${matched} of the oneOf schemas; exactly one must.`);
    }
  };
  const errors: string[] = [];
  visit(schema, value, path, errors, 1);
  return errors;
}

/**
 * Validates that every `default` declared inside a `ConfigSchema` satisfies its own property schema.
 */
export function validateConfigSchemaDefaults(schema: ConfigSchema, subject = 'configSchema'): readonly string[] {
  const errors: string[] = [];
  const checkProp = (prop: ConfigPropertySchema, path: string): void => {
    if (prop.pattern !== undefined) {
      const unsafe = unsafeSchemaPattern(prop.pattern);
      if (unsafe) errors.push(`${path}.pattern: ${unsafe} ${JSON.stringify(prop.pattern)}.`);
    }
    if ('default' in prop && prop.default !== undefined) {
      validateValue(prop, prop.default, `${path}.default`, errors);
    }
    if (prop.items) checkProp(prop.items, `${path}.items`);
    if (prop.properties) {
      for (const [k, child] of Object.entries(prop.properties)) {
        if (FORBIDDEN_CONFIG_KEYS.has(k)) errors.push(`${path}.properties.${k}: "${k}" cannot be a config key.`);
        checkProp(child, `${path}.properties.${k}`);
      }
    }
    if (typeof prop.additionalProperties === 'object' && prop.additionalProperties !== null) {
      checkProp(prop.additionalProperties, `${path}.additionalProperties`);
    }
  };
  for (const [k, prop] of Object.entries(schema.properties ?? {})) {
    if (FORBIDDEN_CONFIG_KEYS.has(k)) errors.push(`${subject}.properties.${k}: "${k}" cannot be a config key.`);
    checkProp(prop, `${subject}.properties.${k}`);
  }
  return errors;
}

/** Valid dotted own-property path for structured evidence field checks (1 to 8 identifier segments). */
export const EVIDENCE_FIELD_PATH_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+){0,7}$/;

export interface EvidenceFieldCheck {
  /** Dotted own-property path into a trusted JSON evidence document, for example `claim.verdict`. */
  readonly path: string;
  readonly equals: string | number | boolean;
}

/**
 * `ok` says that a call ran, not what it found. When the criterion also checks evidence fields, an
 * observation whose own `evidence` (the tool's declared `evidenceFields`) reports another value for
 * one of them does not count: a test run with `passed: false` is no proof of `passed: true`.
 */
export interface ToolObservationRequirement {
  readonly toolName: string;
  /** Minimum number of matching `ok` observations required (default 1). */
  readonly minCount?: number;
  /** When true, only `untrusted === false` observations count. */
  readonly trustedOnly?: boolean;
  /**
   * When true, matching observations must occur strictly after the last `ok` observation of any
   * OTHER mutating tool (`effect !== 'read'`, or any tool in `mutatingToolNames` if provided).
   * Excludes `toolName` itself so a `draft`-effect verifier does not invalidate itself.
   */
  readonly afterLastMutatingTool?: boolean;
  readonly mutatingToolNames?: readonly string[];
}

/** Walks a dotted path across own properties only (never prototype properties). */
export function readOwnDottedPath(
  root: unknown,
  dottedPath: string
): { readonly found: boolean; readonly value: unknown } {
  let cur: unknown = root;
  for (const segment of dottedPath.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) {
      return { found: false, value: undefined };
    }
    if (!Object.hasOwn(cur, segment)) {
      return { found: false, value: undefined };
    }
    cur = (cur as Record<string, unknown>)[segment];
  }
  return { found: true, value: cur };
}
