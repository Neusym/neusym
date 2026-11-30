import type { ArtifactRecord } from '@neusym/contract-artifacts';
import type { RunUsageSummary } from '@neusym/contract-tasks';
import type { WorkspaceTaskTreeArtifactSummary } from '@neusym/contract-workspace-ui';

export function projectUsage(raw: RunUsageSummary | undefined): RunUsageSummary | undefined {
  if (!raw) return undefined;
  return {
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    costUsd: raw.costUsd,
    modelCalls: raw.modelCalls,
    ...(raw.modelIds !== undefined ? { modelIds: [...raw.modelIds] } : {}),
  };
}

export function projectArtifactSummary(artifact: ArtifactRecord): WorkspaceTaskTreeArtifactSummary {
  return {
    id: artifact.id,
    key: artifact.key,
    kind: artifact.kind,
    contentType: artifact.contentType,
    sizeBytes: artifact.sizeBytes,
    ...(artifact.trusted === true ? { trusted: true as const } : {}),
    createdAt: artifact.createdAt,
  };
}

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
