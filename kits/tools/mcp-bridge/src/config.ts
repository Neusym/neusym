import { findUnsafeDeclassificationSchema } from '@neusym/contract-tools';
import { SHA256_HEX_RE } from './constants.js';
import type { McpBridgedToolConfig } from './types.js';

/** The `tools` config, checked at boot: every combination a remote tool may not have is refused. */
export function parseBridgedTools(raw: unknown): readonly McpBridgedToolConfig[] {
  return ((raw as readonly McpBridgedToolConfig[] | undefined) ?? []).map((entry) => {
    if (!SHA256_HEX_RE.test(entry.schemaSha256)) {
      throw new Error(`mcp-bridge tool "${entry.name}" schemaSha256 must be a 64-character lowercase hex digest.`);
    }
    if (
      entry.isErrorOutcome !== undefined &&
      entry.isErrorOutcome !== 'rejected' &&
      entry.isErrorOutcome !== 'unknown'
    ) {
      throw new Error(
        `mcp-bridge tool "${entry.name}" isErrorOutcome must be "rejected" or "unknown", got "${String(entry.isErrorOutcome)}".`
      );
    }
    if (entry.parallelSafe === true && entry.effect !== 'read') {
      throw new Error(
        `mcp-bridge tool "${entry.name}" parallelSafe: true is only allowed when effect is "read" (got "${entry.effect}").`
      );
    }
    if (entry.idempotentByOpKey === true && entry.effect !== 'execute' && entry.effect !== 'commit') {
      throw new Error(
        `mcp-bridge tool "${entry.name}" idempotentByOpKey is only allowed when effect is "execute" or "commit" (got "${entry.effect}").`
      );
    }
    // A remote server can only deduplicate a retried write if it receives the opKey. Declaring
    // idempotency without forwarding it would let resilience retry an ambiguous write blind.
    if (entry.idempotentByOpKey === true && entry.opKeyArgName === undefined && entry.forwardHttpIdempotencyKey !== true) {
      throw new Error(
        `mcp-bridge tool "${entry.name}" idempotentByOpKey requires opKeyArgName or forwardHttpIdempotencyKey, so the remote server receives the opKey it deduplicates on.`
      );
    }
    if (
      (entry.forwardHttpIdempotencyKey === true || entry.opKeyFields !== undefined) &&
      entry.effect !== 'execute' &&
      entry.effect !== 'commit'
    ) {
      throw new Error(
        `mcp-bridge tool "${entry.name}" forwardHttpIdempotencyKey and opKeyFields are only allowed when effect is "execute" or "commit" (got "${entry.effect}").`
      );
    }
    if (entry.opKeyArgName !== undefined) {
      if (typeof entry.opKeyArgName !== 'string' || entry.opKeyArgName.trim().length === 0) {
        throw new Error(`mcp-bridge tool "${entry.name}" opKeyArgName must be a non-empty string.`);
      }
      if (entry.effect !== 'execute' && entry.effect !== 'commit') {
        throw new Error(
          `mcp-bridge tool "${entry.name}" opKeyArgName is only allowed when effect is "execute" or "commit" (got "${entry.effect}").`
        );
      }
    }
    if (entry.declassifies !== undefined) {
      if (entry.effect !== 'read') {
        throw new Error(
          `mcp-bridge tool "${entry.name}" declassifies is only allowed when effect is "read" (got "${entry.effect}").`
        );
      }
      const issues = findUnsafeDeclassificationSchema(entry.declassifies.outputSchema);
      if (issues.length > 0) {
        throw new Error(
          `mcp-bridge tool "${entry.name}" has unsafe declassification outputSchema: ${issues.join(' ')}`
        );
      }
    }
    if (entry.targetStateReader !== undefined) {
      if (entry.effect !== 'commit') {
        throw new Error(
          `mcp-bridge tool "${entry.name}" targetStateReader is only allowed when effect is "commit" (got "${entry.effect}").`
        );
      }
      if (
        typeof entry.targetStateReader.remoteName !== 'string' ||
        entry.targetStateReader.remoteName.trim().length === 0
      ) {
        throw new Error(`mcp-bridge tool "${entry.name}" targetStateReader.remoteName must be a non-empty string.`);
      }
      if (!SHA256_HEX_RE.test(entry.targetStateReader.schemaSha256)) {
        throw new Error(
          `mcp-bridge tool "${entry.name}" targetStateReader.schemaSha256 must be a 64-character lowercase hex digest.`
        );
      }
    }
    if (entry.probeReader !== undefined) {
      if (entry.effect !== 'execute' && entry.effect !== 'commit') {
        throw new Error(
          `mcp-bridge tool "${entry.name}" probeReader is only allowed when effect is "execute" or "commit" (got "${entry.effect}").`
        );
      }
      if (!SHA256_HEX_RE.test(entry.probeReader.schemaSha256)) {
        throw new Error(`mcp-bridge tool "${entry.name}" probeReader.schemaSha256 must be a 64-character lowercase hex digest.`);
      }
      const overlap = entry.probeReader.confirmedValues.filter((v) => entry.probeReader!.rejectedValues.includes(v));
      if (overlap.length > 0) {
        throw new Error(`mcp-bridge tool "${entry.name}" probeReader lists ${overlap.join(', ')} as both confirmed and rejected.`);
      }
    }
    return entry;
  });
}
