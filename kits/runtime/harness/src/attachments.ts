import type { ModelContentPart, ModelMessage } from '@neusym/contract-model';
import type { RuntimeContext } from '@neusym/sdk';
import type { RunLoop } from './run-loop.js';

/**
 * Hydrates any compact `blob` content parts from tenant-scoped `blobs@1` into `file` parts
 * immediately before a `model@1` call, enforcing `maxAttachmentBytes` without mutating
 * checkpoint messages.
 */
export const hydrateMessagesForModel = async (
  loop: RunLoop,
  stepCtx: RuntimeContext,
  outbound: readonly ModelMessage[]
): Promise<
  | { readonly ok: true; readonly messages: readonly ModelMessage[] }
  | { readonly ok: false; readonly haltCode: string; readonly haltReason: string }
> => {
  const { blobs } = loop;
  const { maxAttachmentBytes } = loop.rt;
  const hasBlobs = outbound.some((m) => m.parts?.some((p) => p.type === 'blob') === true);
  if (!hasBlobs) return { ok: true, messages: outbound };
  if (!blobs) {
    return {
      ok: false,
      haltCode: 'ATTACHMENT_UNAVAILABLE',
      haltReason: 'Cannot hydrate multimodal blob attachment because blobs@1 is not bound.',
    };
  }
  const hydrated: ModelMessage[] = [];
  for (const m of outbound) {
    if (!m.parts?.some((p) => p.type === 'blob')) {
      hydrated.push(m);
      continue;
    }
    const nextParts: ModelContentPart[] = [];
    for (const part of m.parts) {
      if (part.type !== 'blob') {
        nextParts.push(part);
        continue;
      }
      const loaded = await blobs.get(stepCtx, stepCtx.tenantId, part.sha256);
      if (!loaded) {
        return {
          ok: false,
          haltCode: 'ATTACHMENT_UNAVAILABLE',
          haltReason: `Multimodal attachment blob "${part.sha256}" was not found for tenant "${stepCtx.tenantId}".`,
        };
      }
      if (loaded.sizeBytes > maxAttachmentBytes) {
        return {
          ok: false,
          haltCode: 'ATTACHMENT_TOO_LARGE',
          haltReason: `Multimodal attachment blob "${part.sha256}" (${loaded.sizeBytes} bytes) exceeds maxAttachmentBytes (${maxAttachmentBytes}).`,
        };
      }
      nextParts.push({
        type: 'file',
        mediaType: part.mediaType || loaded.contentType,
        data: loaded.data,
        ...(part.filename !== undefined ? { filename: part.filename } : {}),
      });
    }
    hydrated.push({ ...m, parts: nextParts });
  }
  return { ok: true, messages: hydrated };
};
