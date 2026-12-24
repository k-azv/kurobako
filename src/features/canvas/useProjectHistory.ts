import { useCallback, type Dispatch, type SetStateAction } from "react";
import { api, type NodeLayout, type UndoResult } from "@/api/client";
import type { CanvasNoticeTarget } from "@/components/shared/workspaceContracts";
import type { SerialQueue } from "@/lib/asyncQueue";
import { isMissingUndoAssetError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import { undoNoticeMessage, undoSummaryMessage, type HistoryDirection } from "@/lib/undoMessages";
import { errorMessage } from "./canvasAssetActions";
import { canvasStore } from "./canvasStore";

export interface UseProjectHistoryOptions {
  projectID: string;
  queue: SerialQueue;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  applySavedLayouts: (layouts: readonly NodeLayout[]) => void;
  showNotice: (text: string, target?: CanvasNoticeTarget) => void;
  setError: Dispatch<SetStateAction<string>>;
  dismissNodeLengthHint: (nodeID: string) => void;
}

export interface ProjectHistoryActions {
  undo: () => Promise<boolean>;
  redo: () => Promise<boolean>;
}

export function useProjectHistory(options: UseProjectHistoryOptions): ProjectHistoryActions {
  const {
    projectID,
    queue,
    reloadCanvas,
    applySavedLayouts,
    showNotice,
    setError,
    dismissNodeLengthHint,
  } = options;

  const executeHistory = useCallback(
    async (direction: HistoryDirection): Promise<boolean> => {
      try {
        await canvasStore.getState().flushBeforeUndo();
      } catch (cause) {
        setError(errorMessage(cause));
        throw cause;
      }
      return queue.enqueue(async () => {
        let result: UndoResult;
        try {
          result =
            direction === "redo" ? await api.undo.redo(projectID) : await api.undo.undo(projectID);
        } catch (cause) {
          if (isMissingUndoAssetError(cause)) {
            showNotice(
              direction === "redo"
                ? activeMessages().canvasRedoAssetDeleted()
                : activeMessages().canvasUndoAssetDeleted(),
            );
            return false;
          }
          throw cause;
        }
        const noticeMessage = undoNoticeMessage(
          result.notice_code,
          result.notice_params,
          direction,
        );
        if (!result.applied) {
          showNotice(
            noticeMessage ||
              (direction === "redo"
                ? activeMessages().canvasNothingToRedo()
                : activeMessages().canvasNothingToUndo()),
          );
          return false;
        }
        const targetNodeID = result.target_node_id || "";
        const targetGroupID = result.target_group_id || "";
        if (result.kind === "text_body" && targetNodeID) {
          dismissNodeLengthHint(targetNodeID);
        }
        const hasLocalTarget =
          Boolean(targetNodeID) &&
          canvasStore.getState().records.some((record) => record.node.id === targetNodeID);
        if (result.kind === "resize_node" && hasLocalTarget) {
          const layouts = await api.projects.getCanvasLayouts(projectID, [targetNodeID]);
          applySavedLayouts(layouts);
        } else {
          await reloadCanvas(targetNodeID || undefined);
        }
        const stateAfterReload = canvasStore.getState();
        const liveGroup = targetGroupID
          ? stateAfterReload.groups.find((group) => group.id === targetGroupID)
          : undefined;
        const liveTarget =
          !liveGroup && targetNodeID
            ? stateAfterReload.records.find((record) => record.node.id === targetNodeID)
            : undefined;
        const targetName = liveGroup?.name || liveTarget?.node.name || undefined;
        const message = noticeMessage || undoSummaryMessage(result.kind, targetName, direction);
        let noticeTarget: CanvasNoticeTarget | undefined;
        if (liveGroup) {
          noticeTarget = { groupID: targetGroupID };
        } else if (liveTarget) {
          noticeTarget = { nodeID: targetNodeID, opensConfig: Boolean(result.opens_config) };
        }
        showNotice(message, noticeTarget);
        return true;
      });
    },
    [
      applySavedLayouts,
      dismissNodeLengthHint,
      projectID,
      queue,
      reloadCanvas,
      setError,
      showNotice,
    ],
  );

  const undo = useCallback(() => executeHistory("undo"), [executeHistory]);
  const redo = useCallback(() => executeHistory("redo"), [executeHistory]);
  return { undo, redo };
}
