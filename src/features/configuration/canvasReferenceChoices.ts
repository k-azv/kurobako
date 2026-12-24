import { useCallback, useMemo, useState, type RefObject } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import {
  api,
  type CanvasNode,
  type ConfigReferenceAdmission,
  type MediaPreview,
  type Node,
  type NodeConfig,
} from "@/api/client";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { activeMessages } from "@/lib/i18n";
import type { ApplyMentionSlotFn, MentionCanvasNodeConfig } from "./PromptEditor";
import { linkCanvasNodeFromMention } from "./promptMentionLink";
import { summarizeTextBody } from "./referenceDisplayName";
import type { PromptEditingSessionResult } from "./usePromptEditingSession";

export type ReferenceAssetChoice = {
  nodeID?: string;
  assetID: string;
  kind: string;
  name: string;
  assetName?: string;
  textBody?: string;
  media?: MediaPreview | null;
};

export function canvasNodeReferenceChoices(
  nodes: readonly CanvasNode[],
  currentNodeID?: string,
  textBodies?: readonly Node[],
): ReferenceAssetChoice[] {
  const textBodyByID = new Map((textBodies ?? []).map((node) => [node.id, node.text_body]));
  const choices: ReferenceAssetChoice[] = [];
  for (const { node } of nodes) {
    if (currentNodeID && node.id === currentNodeID) continue;
    if (node.type === "text") {
      const trimmedBody = (textBodyByID.get(node.id) ?? node.text_body ?? "").trim();
      if (!trimmedBody) continue;
      const nodeName = node.name?.trim() ?? "";
      choices.push({
        nodeID: node.id,
        assetID: node.current_asset_id,
        kind: "text",
        name:
          nodeName || summarizeTextBody(trimmedBody, 24) || activeMessages().panelUnnamedTextNode(),
        textBody: trimmedBody,
      });
      continue;
    }
    if (!node.current_asset_id) continue;
    const nodeName = node.name?.trim() ?? "";
    const assetName = node.media?.name?.trim() ?? "";
    choices.push({
      nodeID: node.id,
      assetID: node.current_asset_id,
      kind: node.type,
      name: nodeName || assetName || node.current_asset_id,
      ...(assetName ? { assetName } : {}),
      media: node.media,
    });
  }
  return choices;
}

export function filterReferenceChoices(
  choices: readonly ReferenceAssetChoice[],
  query: string,
): ReferenceAssetChoice[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...choices];
  return choices
    .map((choice, index) => {
      const nameMatches = choice.name.toLowerCase().includes(normalized);
      const assetMatches = choice.assetName?.toLowerCase().includes(normalized) === true;
      const textMatches = choice.textBody?.toLowerCase().includes(normalized) === true;
      return { choice, index, matches: nameMatches || assetMatches || textMatches, nameMatches };
    })
    .filter((entry) => entry.matches)
    .sort(
      (left, right) =>
        Number(right.nameMatches) - Number(left.nameMatches) || left.index - right.index,
    )
    .map((entry) => entry.choice);
}

export function useCanvasReferenceChoices(
  projectID: string,
  enabled: boolean,
): UseQueryResult<ReferenceAssetChoice[], Error> {
  return useQuery({
    queryKey: [...queryKeys.projects.all, "canvas", projectID] as const,
    // 画布与节点变动已通过 resourceChanged 失效 queryKeys.projects.all，避免重复开关 @ 菜单或选择器触发冗余 IPC
    staleTime: Infinity,
    queryFn: () =>
      fetchWithTopicFreshness("tasks", async () => {
        // 空画布或未补全字段的测试替身可能返回空响应，缺少 nodes 时直接回退空数组避免阻断参考选择与 @ 菜单
        const canvasNodes = (await api.projects.getCanvas(projectID))?.nodes ?? [];
        // 画布轻量模型不含正文，仅对已持有内容的文本节点按需读取详情以排除空白文本候选
        const textIDs = canvasNodes
          .filter(({ node }) => node.type === "text" && node.current_asset_id)
          .map(({ node }) => node.id);
        const textResults = await Promise.allSettled(textIDs.map((id) => api.nodes.getNode(id)));
        const textBodies = textResults.flatMap((result) =>
          result.status === "fulfilled" ? [result.value] : [],
        );
        return canvasNodeReferenceChoices(canvasNodes, undefined, textBodies);
      }),
    enabled,
  });
}

export interface UsePromptMentionCanvasOptions {
  projectID: string;
  nodeID: string;
  nameFor: (nodeID: string) => string | undefined;
  referencedNodeIDs: readonly string[];
  referenceAdmission?: ConfigReferenceAdmission;
  reservedUploadKinds: Record<string, number>;
  modelBlockReason: string;
  sessionID: RefObject<number>;
  readOnlyRef: RefObject<boolean>;
  isCurrentSession: (session: number) => boolean;
  promptEditingRef: RefObject<PromptEditingSessionResult | null>;
  applyConfig: (config: NodeConfig) => boolean;
  clearMutationErrorState: () => void;
  reportMutationError: (cause: unknown, expectedSession: number) => void;
  setError: (message: string) => void;
  onPromptMentionNodeLinked?: (sourceNodeID: string, targetNodeID: string) => Promise<void> | void;
}

export interface PromptMentionCanvasBinding {
  canvasNodes: MentionCanvasNodeConfig;
  onMentionOpenChange: (open: boolean) => void;
  onLinkCanvasNode: (
    sourceNodeID: string,
    fallbackLabel: string,
    applySlot: ApplyMentionSlotFn,
  ) => Promise<boolean>;
}

export function usePromptMentionCanvas({
  projectID,
  nodeID,
  nameFor,
  referencedNodeIDs,
  referenceAdmission,
  reservedUploadKinds,
  modelBlockReason,
  sessionID,
  readOnlyRef,
  isCurrentSession,
  promptEditingRef,
  applyConfig,
  clearMutationErrorState,
  reportMutationError,
  setError,
  onPromptMentionNodeLinked,
}: UsePromptMentionCanvasOptions): PromptMentionCanvasBinding {
  const [trackedNodeID, setTrackedNodeID] = useState(nodeID);
  const [mentionOpen, setMentionOpen] = useState(false);
  if (trackedNodeID !== nodeID) {
    setTrackedNodeID(nodeID);
    setMentionOpen(false);
  }

  const canvasChoicesQuery = useCanvasReferenceChoices(projectID, mentionOpen);
  const choices = useMemo(() => {
    const raw = canvasChoicesQuery.data ?? [];
    return raw
      .filter((choice) => choice.nodeID && choice.nodeID !== nodeID)
      .map((choice) => {
        const liveName = choice.nodeID ? nameFor(choice.nodeID)?.trim() : "";
        return liveName && liveName !== choice.name ? { ...choice, name: liveName } : choice;
      });
  }, [canvasChoicesQuery.data, nameFor, nodeID]);

  const onLinkCanvasNode = useCallback(
    (sourceNodeID: string, _fallbackLabel: string, applySlot: ApplyMentionSlotFn) => {
      const expectedSession = sessionID.current;
      return (
        promptEditingRef.current?.beginMentionLink(async (binding) => {
          const result = await linkCanvasNodeFromMention({
            sourceNodeID,
            targetNodeID: nodeID,
            expectedSession,
            isReadOnly: () => readOnlyRef.current,
            isCurrentSession,
            acceptOriginRevision: binding.acceptServerRevision,
            applyConfig,
            clearMutationErrorState,
            reportMutationError,
            setError,
          });
          if (!result.ok || !result.slotID) return false;
          applySlot(result.slotID, binding.applyDetachedTokens);
          if (result.newlyLinked) {
            void Promise.resolve(onPromptMentionNodeLinked?.(sourceNodeID, nodeID)).catch(() => {});
          }
          return true;
        }) ?? Promise.resolve(false)
      );
    },
    [
      applyConfig,
      clearMutationErrorState,
      isCurrentSession,
      nodeID,
      onPromptMentionNodeLinked,
      promptEditingRef,
      readOnlyRef,
      reportMutationError,
      sessionID,
      setError,
    ],
  );

  const canvasNodes = useMemo<MentionCanvasNodeConfig>(
    () => ({
      choices,
      currentNodeID: nodeID,
      referencedNodeIDs,
      referenceAdmission,
      reservedUploadKinds,
      modelBlockReason,
      loading: mentionOpen && canvasChoicesQuery.isPending,
    }),
    [
      canvasChoicesQuery.isPending,
      choices,
      mentionOpen,
      modelBlockReason,
      nodeID,
      referenceAdmission,
      referencedNodeIDs,
      reservedUploadKinds,
    ],
  );

  return {
    canvasNodes,
    onMentionOpenChange: setMentionOpen,
    onLinkCanvasNode,
  };
}
