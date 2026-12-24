import { useCallback, useMemo, useState, type RefObject } from "react";
import type { ConfigReferenceAdmission, NodeConfig } from "@/api/client";
import { useCanvasReferenceChoices } from "./canvasReferenceChoices";
import {
  applyPendingMentionReplacement,
  linkCanvasNodeFromMention,
  type MentionEditorTarget,
  type PendingMentionReplacement,
} from "./promptMentionLink";
import type { MentionCanvasNodeConfig } from "./promptReferences";
import type { PromptEditingSessionResult } from "./usePromptEditingSession";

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
    pending: PendingMentionReplacement,
    target: MentionEditorTarget,
  ) => Promise<void>;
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
    async (pending: PendingMentionReplacement, target: MentionEditorTarget) => {
      const sessionHandle = promptEditingRef.current?.beginMentionLink();
      if (!sessionHandle) return;
      const expectedSession = sessionID.current;
      let succeeded = false;
      try {
        const result = await linkCanvasNodeFromMention({
          sourceNodeID: pending.sourceNodeID,
          targetNodeID: nodeID,
          expectedSession,
          isReadOnly: () => readOnlyRef.current,
          isCurrentSession,
          acceptOriginRevision: sessionHandle.acceptServerRevision,
          applyConfig,
          clearMutationErrorState,
          reportMutationError,
          setError,
        });
        if (!result.ok || !result.slotID) return;
        applyPendingMentionReplacement(
          pending,
          result.slotID,
          target,
          sessionHandle.applyDetachedTokens,
        );
        succeeded = true;
        if (result.newlyLinked) {
          void Promise.resolve(onPromptMentionNodeLinked?.(pending.sourceNodeID, nodeID)).catch(
            () => {},
          );
        }
      } finally {
        sessionHandle.finish(succeeded);
      }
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
