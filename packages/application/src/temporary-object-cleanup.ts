import type { TemporaryObjectCursor } from "@autoforge/contracts";

export const LEGACY_AI_EVIDENCE_PREFIX = "ai-analysis/";

export function aiEvidenceStoragePrefix(platformId?: string): string {
  return platformId ? `${LEGACY_AI_EVIDENCE_PREFIX}v2/${platformId}/` : LEGACY_AI_EVIDENCE_PREFIX;
}

export type TemporaryObjectVersion = {
  objectKey: string;
  versionId: string | undefined;
  timestamp: Date;
  deleteMarker: boolean;
};
export type IncompleteObjectUpload = { objectKey: string; uploadId: string; timestamp: Date };

export interface TemporaryObjectCleanupStore {
  listTemporaryObjectVersions(
    prefix: string,
    cursor: TemporaryObjectCursor,
  ): Promise<{
    items: TemporaryObjectVersion[];
    next?: TemporaryObjectCursor;
  }>;
  listTemporaryUploads(
    prefix: string,
    cursor: TemporaryObjectCursor,
  ): Promise<{
    items: IncompleteObjectUpload[];
    next?: TemporaryObjectCursor;
  }>;
  deleteTemporaryObjectVersions(entries: TemporaryObjectVersion[]): Promise<void>;
  abortTemporaryUpload(entry: IncompleteObjectUpload): Promise<void>;
  read(objectKey: string, maximumBytes: number): Promise<Uint8Array | undefined>;
}
