import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";

export function diffPreviewPlan(revision = 9): DraftPreviewPlan {
  return {
    draftRevision: revision,
    preview: {
      draftRevision: revision,
      sourceLabel: "版本 V2",
      beforeModel: {
        providerID: "provider-a",
        providerLabel: "服务商 A",
        modelID: "model-a",
        modelLabel: "模型 A",
        inputMode: "text-to-video",
        inputModeLabel: "文生视频",
      },
      afterModel: {
        providerID: "provider-b",
        providerLabel: "服务商 B",
        modelID: "model-b",
        modelLabel: "模型 B",
        inputMode: "first-last-frame",
        inputModeLabel: "首尾帧",
      },
      modelChanged: true,
      promptBefore: "当前镜头",
      promptAfter: "历史镜头",
      promptChanged: true,
      changedParameterKeys: ["duration"],
      preservedWireCount: 1,
      replaced: [
        {
          key: "old",
          assetID: "old",
          blobID: "blob-old",
          name: "旧参考",
          kind: "image",
          role: "reference",
        },
      ],
      added: [
        {
          key: "new",
          assetID: "new",
          blobID: "blob-new",
          name: "新参考",
          kind: "image",
          role: "first_frame",
        },
      ],
      skipped: [],
    },
  };
}
