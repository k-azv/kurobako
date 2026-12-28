import type { NodeVersion } from "@/api/client";

export function isSameBatchDirectSwitch(
  selectedVersion: Pick<NodeVersion, "batch_id"> | null | undefined,
  targetVersion: Pick<NodeVersion, "batch_id">,
): boolean {
  const currentBatchID = selectedVersion?.batch_id ?? "";
  return currentBatchID !== "" && currentBatchID === targetVersion.batch_id;
}
