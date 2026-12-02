import { findUnsafeDeclassificationSchema, type ToolDefinition } from '@neusym/contract-tools';
import { findUnsupportedJsonSchema } from '@neusym/sdk';
import { TOOL_EFFECTS } from './constants.js';
import { isPlainObject } from './helpers.js';

/**
 * Rejects a malformed tool definition at registration. The declared `effect` is what the level
 * ceiling is checked against, so it must be one of the four known effects before the tool exists.
 */
export function assertValidToolDefinition(tool: ToolDefinition): void {
  if (!isPlainObject(tool) || typeof tool.name !== 'string' || tool.name.length === 0) {
    throw new Error('Tool definition must have a non-empty "name".');
  }
  if (!TOOL_EFFECTS.has(tool.effect)) {
    throw new Error(
      `Tool "${tool.name}" declares unknown effect "${String(tool.effect)}" (expected read, draft, execute or commit).`
    );
  }
  if (
    !isPlainObject(tool.inputSchema) ||
    tool.inputSchema.type !== 'object' ||
    !isPlainObject(tool.inputSchema.properties)
  ) {
    throw new Error(`Tool "${tool.name}" must declare an object inputSchema with "properties".`);
  }
  // Arguments are checked with the SDK's JSON-schema validator; a keyword it cannot enforce would be
  // skipped silently, so such a schema is refused here instead.
  const unsupported = findUnsupportedJsonSchema(tool.inputSchema);
  if (unsupported.length > 0) {
    throw new Error(`Tool "${tool.name}" inputSchema cannot be enforced: ${unsupported.join(' ')}`);
  }
  if (tool.dataContract !== undefined) {
    if (!isPlainObject(tool.dataContract)) {
      throw new Error(`Tool "${tool.name}" dataContract must be an object.`);
    }
    if (
      tool.dataContract.maxAgeMs !== undefined &&
      (typeof tool.dataContract.maxAgeMs !== 'number' || !Number.isFinite(tool.dataContract.maxAgeMs) || tool.dataContract.maxAgeMs < 0)
    ) {
      throw new Error(`Tool "${tool.name}" dataContract.maxAgeMs must be a finite non-negative number.`);
    }
    if (
      tool.dataContract.requiredFields !== undefined &&
      (!Array.isArray(tool.dataContract.requiredFields) ||
        tool.dataContract.requiredFields.some((f) => typeof f !== 'string' || f.length === 0))
    ) {
      throw new Error(`Tool "${tool.name}" dataContract.requiredFields must be an array of non-empty strings.`);
    }
  }
  const fields = tool.dataContract?.evidenceFields;
  if (fields !== undefined && (
    !Array.isArray(fields) || fields.length === 0 ||
    fields.some((field) => typeof field !== 'string' || field.length === 0) ||
    new Set(fields).size !== fields.length
  )) {
    throw new Error(`Tool "${tool.name}" dataContract.evidenceFields must list distinct non-empty field names.`);
  }
  if (tool.idempotentByOpKey !== undefined && typeof tool.idempotentByOpKey !== 'boolean') {
    throw new Error(`Tool "${tool.name}" idempotentByOpKey must be a boolean.`);
  }
  if (tool.opKeyFields !== undefined) {
    if (tool.effect !== 'execute' && tool.effect !== 'commit') {
      throw new Error(`Tool "${tool.name}" may only declare opKeyFields on execute or commit tools.`);
    }
    if (
      !Array.isArray(tool.opKeyFields) ||
      tool.opKeyFields.length === 0 ||
      tool.opKeyFields.some((k) => typeof k !== 'string' || k.length === 0)
    ) {
      throw new Error(`Tool "${tool.name}" opKeyFields must be a non-empty array of argument names.`);
    }
  }
  if (tool.opKeyPrefix !== undefined && (typeof tool.opKeyPrefix !== 'string' || tool.opKeyPrefix.trim().length === 0)) {
    throw new Error(`Tool "${tool.name}" opKeyPrefix must be a non-empty string.`);
  }
  if (
    tool.targetStateKeyFields !== undefined &&
    (!Array.isArray(tool.targetStateKeyFields) ||
      tool.targetStateKeyFields.length === 0 ||
      tool.targetStateKeyFields.some((k) => typeof k !== 'string' || k.length === 0))
  ) {
    throw new Error(`Tool "${tool.name}" targetStateKeyFields must be a non-empty array of argument names.`);
  }
  if (tool.parallelSafe !== undefined) {
    if (tool.parallelSafe !== true) {
      throw new Error(`Tool "${tool.name}" parallelSafe must be true when set.`);
    }
    if (tool.effect !== 'read') {
      throw new Error(`Tool "${tool.name}" may only set parallelSafe on read-effect tools.`);
    }
  }
  if (tool.declassifies !== undefined) {
    if (tool.effect !== 'read') {
      throw new Error(`Tool "${tool.name}" may only declare declassifies on read-effect tools.`);
    }
    if (!isPlainObject(tool.declassifies) || !isPlainObject(tool.declassifies.outputSchema)) {
      throw new Error(`Tool "${tool.name}" declassifies must declare an "outputSchema" object.`);
    }
    const unsafe = findUnsafeDeclassificationSchema(tool.declassifies.outputSchema);
    if (unsafe.length > 0) {
      throw new Error(`Tool "${tool.name}" declassifies.outputSchema is unsafe: ${unsafe.join(' ')}`);
    }
  }
  if (tool.probeDeclassifies !== undefined) {
    if (!isPlainObject(tool.probeDeclassifies) || !isPlainObject(tool.probeDeclassifies.outputSchema)) {
      throw new Error(`Tool "${tool.name}" probeDeclassifies must declare an "outputSchema" object.`);
    }
    const unsafe = findUnsafeDeclassificationSchema(tool.probeDeclassifies.outputSchema);
    if (unsafe.length > 0) {
      throw new Error(`Tool "${tool.name}" probeDeclassifies.outputSchema is unsafe: ${unsafe.join(' ')}`);
    }
  }
  if (tool.probeOperation !== undefined && typeof tool.probeOperation !== 'function') {
    throw new Error(`Tool "${tool.name}" probeOperation must be a function when provided.`);
  }
  if (typeof tool.execute !== 'function') {
    throw new Error(`Tool "${tool.name}" must implement execute().`);
  }
}
