import type { NodeVersion } from "@/api/client";

export function isSameBatchDirectSwitch(
  selectedVersion: Pick<NodeVersion, "task_id"> | null | undefined,
  targetVersion: Pick<NodeVersion, "task_id">,
): boolean {
  const currentTaskID = selectedVersion?.task_id ?? "";
  return currentTaskID !== "" && currentTaskID === targetVersion.task_id;
}
