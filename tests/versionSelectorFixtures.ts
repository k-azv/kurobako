import { useRef } from "react";
import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";

export function useTestExpandedVersionStore(): {
  subscribeExpanded: (listener: () => void) => () => void;
  getExpandedNodeID: () => string | null;
  setExpandedNodeID: (next: string | null) => void;
} {
  const expandedRef = useRef<string | null>(null);
  const listenersRef = useRef(new Set<() => void>());
  return {
    subscribeExpanded: (listener) => {
      listenersRef.current.add(listener);
      return () => listenersRef.current.delete(listener);
    },
    getExpandedNodeID: () => expandedRef.current,
    setExpandedNodeID: (next) => {
      if (expandedRef.current === next) return;
      expandedRef.current = next;
      for (const listener of Array.from(listenersRef.current)) listener();
    },
  };
}

export function diffPreviewPlan(revision = 9): DraftPreviewPlan {
  return {
    basis: { revision, wires: [] },
    preview: {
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
