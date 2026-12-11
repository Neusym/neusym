import type { PromptNoteRecord } from '@neusym/contract-harness-refinement';
import {
  CONTEXT_OVERLAY_POLICY_TAINTED_ONLY,
  type ContextBuildInput,
  type ContextDeltaInput,
} from '@neusym/contract-executor';
import type { ContextItem, KitInstance, RuntimeContext } from '@neusym/sdk';
import { PROMPT_NOTE_CONTEXT_KIND, PROMPT_NOTE_CONTEXT_SOURCE } from './constants.js';
import { listStoredNotes } from './store.js';
import type { HarnessRefinementRuntime } from './types.js';

function noteItemId(note: PromptNoteRecord): string {
  return `prompt_note:${note.id}`;
}

function toOverlayItem(ctx: RuntimeContext, note: PromptNoteRecord): ContextItem {
  return {
    id: noteItemId(note),
    source: PROMPT_NOTE_CONTEXT_SOURCE,
    tenantId: ctx.tenantId,
    kind: PROMPT_NOTE_CONTEXT_KIND,
    content: {
      key: note.key,
      title: note.title,
      content: note.content,
      version: note.version,
      ...(note.refinementId !== undefined ? { refinementId: note.refinementId } : {}),
    },
    tainted: true,
    meta: {
      overlayPolicy: CONTEXT_OVERLAY_POLICY_TAINTED_ONLY,
      artifactKind: 'prompt_note',
      artifactId: note.id,
      artifactVersion: note.version,
    },
  };
}

export function createHarnessRefinementCollectors(
  rt: HarnessRefinementRuntime
): NonNullable<KitInstance['collectors']> {
  return {
    'refinement-prompt-notes': async (
      ctx: RuntimeContext,
      _input: ContextBuildInput
    ): Promise<readonly ContextItem[]> => {
      if (!rt.enableSessionOverlays) return [];
      if ((ctx.mode ?? 'live') !== 'live') return [];
      const sessionId = ctx.sessionId;
      if (!sessionId) return [];
      const notes = await listStoredNotes(rt, ctx, {
        sessionId,
        activeOnly: true,
        limit: rt.maxNotesPerSession,
      });
      return notes.map((n) => toOverlayItem(ctx, n));
    },

    'refinement-prompt-delta': async (
      ctx: RuntimeContext,
      input: ContextDeltaInput
    ): Promise<readonly ContextItem[]> => {
      if (!rt.enableSessionOverlays) return [];
      if ((ctx.mode ?? 'live') !== 'live') return [];
      const sessionId = input?.sessionId ?? ctx.sessionId;
      if (!sessionId) return [];
      const seen = new Set(input?.seenDeltaIds ?? []);
      const notes = await listStoredNotes(rt, ctx, {
        sessionId,
        activeOnly: true,
        limit: rt.maxNotesPerSession,
      });
      return notes
        .filter((n) => !seen.has(noteItemId(n)))
        .map((n) => toOverlayItem(ctx, n));
    },
  };
}
