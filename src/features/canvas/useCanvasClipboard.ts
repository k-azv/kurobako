import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { api, type CanvasNode, type CanvasNodeSize, type PasteCanvasResult } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import { isMissingUndoAssetError, parseAppError } from "@/lib/errorMessages";
import { claimDomFileDrop, firstMediaPath } from "@/lib/fileDrop";
import { activeMessages } from "@/lib/i18n";
import { mediaFileFrom, mediaKindFromFile, mediaKindFromPath } from "@/lib/mediaAssets";
import {
  hasBlockingOverlay,
  isInsideCanvasSearch,
  isInsideConfigurationDock,
  isInsideNodeNameEditor,
  isTextEntryTarget,
} from "@/lib/uiTargets";
import {
  errorMessage,
  taskLockedContentMessage,
  type LocalMediaSource,
} from "./canvasAssetActions";
import {
  CANVAS_GROUP_PASTE_STEP_Y,
  CANVAS_PASTE_STEP_PX,
  computeVisibleFlowRect,
  createCanvasClipboardState,
  formatPasteSkippedNotice,
  readNativeCanvasClipboardToken,
  resolveCanvasPastePlacement,
  resolveCanvasPointPastePlacement,
  unionBounds,
  type CanvasClipboardRect,
  type CanvasClipboardState,
  type CanvasPastePlacementPlan,
} from "./canvasClipboard";
import { memberIDsForGroup, selectionContainsCompleteGroup } from "./canvasGroupGeometry";
import { canvasStore } from "./canvasStore";
import { resolveCanvasNodeBounds } from "./nodeGeometry";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import { visibleCanvasCenter, type FlowInstance } from "./projectAssetPlacement";

export interface UseCanvasClipboardOptions {
  readonly projectID: string;
  readonly canvas: RefObject<HTMLDivElement | null>;
  readonly flow: RefObject<FlowInstance | null>;
  readonly records: RefObject<CanvasNode[]>;
  readonly nodesRef: RefObject<CanvasFlowNode[]>;
  readonly run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  readonly reloadCanvas: (changedNodeID?: string) => Promise<void>;
  readonly isTaskLocked: (nodeID: string) => boolean;
  readonly isGestureActive: () => boolean;
  readonly replaceMedia: (nodeID: string, source: LocalMediaSource) => Promise<void>;
  readonly createMedia: (
    screenPoint: { x: number; y: number } | undefined,
    source: LocalMediaSource,
    offset?: { x: number; y: number },
  ) => Promise<string>;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  readonly showNotice: (text: string) => void;
  readonly setError: Dispatch<SetStateAction<string>>;
}

export interface CanvasClipboardController {
  readonly hasClipboardSnapshot: boolean;
  readonly copySelection: (explicitNodeIDs?: readonly string[]) => Promise<boolean>;
  readonly duplicateSelection: () => Promise<boolean>;
  readonly pasteAtScreenPoint: (screenPoint: { x: number; y: number }) => Promise<void>;
}

type ClipboardResolution =
  | { readonly kind: "nodes"; readonly state: CanvasClipboardState }
  | { readonly kind: "external"; readonly expiredLocal: boolean };

async function resolveClipboardSource(
  local: CanvasClipboardState | null,
  hasDomMedia: boolean,
): Promise<ClipboardResolution> {
  if (!local) return { kind: "external", expiredLocal: false };
  const nativeToken = await readNativeCanvasClipboardToken();
  if (nativeToken !== undefined) {
    if (nativeToken === local.token) return { kind: "nodes", state: local };
    return { kind: "external", expiredLocal: true };
  }
  return hasDomMedia ? { kind: "external", expiredLocal: false } : { kind: "nodes", state: local };
}

function activeSelectionNodeIDs(): string[] {
  const state = canvasStore.getState();
  if (state.selectedGroupID) {
    return memberIDsForGroup(state.selectedGroupID, state.records, state.activeLayoutOverlays);
  }
  return state.nodes.filter((node) => node.selected).map((node) => node.id);
}

function freezeSelectionGeometry(
  nodeIDs: readonly string[],
  flow: FlowInstance | null,
): { sourceBounds: CanvasClipboardRect | null; displaySizes: Record<string, CanvasNodeSize> } {
  const state = canvasStore.getState();
  const flowNodesByID = new Map(state.nodes.map((node) => [node.id, node]));
  const recordsByID = new Map(state.records.map((record) => [record.node.id, record]));
  const boxes: CanvasClipboardRect[] = [];
  const displaySizes: Record<string, CanvasNodeSize> = {};
  for (const nodeID of nodeIDs) {
    const bounds = resolveCanvasNodeBounds(
      nodeID,
      flow,
      flowNodesByID.get(nodeID),
      recordsByID.get(nodeID),
    );
    if (!bounds) continue;
    boxes.push(bounds);
    if (
      Number.isFinite(bounds.width) &&
      Number.isFinite(bounds.height) &&
      bounds.width > 0 &&
      bounds.height > 0
    ) {
      displaySizes[nodeID] = { width: bounds.width, height: bounds.height };
    }
  }
  return {
    sourceBounds: unionBounds(boxes),
    displaySizes,
  };
}

function readVisibleFlowRect(
  flow: FlowInstance | null,
  canvas: HTMLElement | null,
): CanvasClipboardRect | null {
  if (!flow) return null;
  const bounds = canvas?.getBoundingClientRect();
  const width = bounds && bounds.width > 0 ? bounds.width : window.innerWidth;
  const height = bounds && bounds.height > 0 ? bounds.height : window.innerHeight;
  return computeVisibleFlowRect(flow.getViewport(), width, height);
}

export function useCanvasClipboard(options: UseCanvasClipboardOptions): CanvasClipboardController {
  const {
    projectID,
    canvas,
    flow,
    records,
    nodesRef,
    run,
    reloadCanvas,
    isTaskLocked,
    isGestureActive,
    replaceMedia,
    createMedia,
    setConfigurationNode,
    setExpandedVersionNodeID,
    showNotice,
    setError,
  } = options;

  const clipboardRef = useRef<CanvasClipboardState | null>(null);
  const clipboardTouchedRef = useRef(false);
  const pendingCopyRef = useRef<Promise<boolean> | null>(null);
  const copySeqRef = useRef(0);
  const epochRef = useRef(0);
  const [hasClipboardSnapshot, setHasClipboardSnapshot] = useState(false);

  const setClipboardState = useCallback((next: CanvasClipboardState | null) => {
    clipboardRef.current = next;
    setHasClipboardSnapshot(next !== null);
  }, []);

  useEffect(() => {
    epochRef.current += 1;
    copySeqRef.current += 1;
    clipboardRef.current = null;
    clipboardTouchedRef.current = false;
    pendingCopyRef.current = null;
    setHasClipboardSnapshot(false);
    const activeProjectID = projectID;
    return () => {
      epochRef.current += 1;
      copySeqRef.current += 1;
      const shouldClear = clipboardTouchedRef.current || clipboardRef.current !== null;
      clipboardRef.current = null;
      clipboardTouchedRef.current = false;
      pendingCopyRef.current = null;
      if (shouldClear) {
        void api.projects.clearCanvasClipboard(activeProjectID).catch(() => {});
      }
    };
  }, [projectID]);

  const pasteMedia = async (kind: NodeKind, source: LocalMediaSource): Promise<void> => {
    const selectedMedia = records.current.find(
      (record) =>
        record.node.type === kind &&
        nodesRef.current.some((node) => node.id === record.node.id && node.selected),
    );
    if (selectedMedia) {
      if (isTaskLocked(selectedMedia.node.id)) {
        throw new Error(taskLockedContentMessage());
      }
      await replaceMedia(selectedMedia.node.id, source);
      return;
    }
    await createMedia(visibleCanvasCenter(canvas.current), source);
  };

  const fallbackPasteMedia = async (
    domMediaFile: File | undefined,
    epoch: number,
  ): Promise<void> => {
    if (domMediaFile) {
      const kind = mediaKindFromFile(domMediaFile);
      if (!kind) {
        throw new Error(activeMessages().canvasUnrecognizedMediaType());
      }
      if (!claimDomFileDrop(undefined, [domMediaFile.name])) return;
      await pasteMedia(kind, { kind: "file", file: domMediaFile, clipboard: true });
      return;
    }
    const path = firstMediaPath(await api.mediaFiles.readClipboardMedia());
    if (epochRef.current !== epoch || !path) return;
    const kind = mediaKindFromPath(path);
    if (!kind) throw new Error(activeMessages().canvasUnrecognizedMediaType());
    await pasteMedia(kind, { kind: "path", path });
  };

  const settlePastedNodes = async (result: PasteCanvasResult, epoch: number): Promise<void> => {
    const createdIDs = result.nodes.map((entry) => entry.node.id);
    try {
      await reloadCanvas();
    } catch (cause) {
      if (epochRef.current === epoch) {
        showNotice(activeMessages().canvasPasteNodesReloadFailed(errorMessage(cause)));
      }
      return;
    }
    if (epochRef.current !== epoch) return;
    if (createdIDs.length > 0) {
      const singleGroup = result.groups?.length === 1 ? result.groups[0]! : null;
      if (singleGroup && result.nodes.every((entry) => entry.group_id === singleGroup.id)) {
        canvasStore.getState().selectOnlyGroup(singleGroup.id);
      } else {
        canvasStore.getState().selectOnlyNodes(createdIDs);
      }
    }
    setConfigurationNode(null);
    setExpandedVersionNodeID(null);
    const skippedNotice = formatPasteSkippedNotice(result);
    if (skippedNotice) {
      showNotice(skippedNotice);
    }
  };

  const pasteExternalMediaAtPoint = async (
    screenPoint: { x: number; y: number },
    epoch: number,
  ): Promise<void> => {
    const path = firstMediaPath(await api.mediaFiles.readClipboardMedia());
    if (epochRef.current !== epoch) return;
    if (!path) {
      showNotice(activeMessages().canvasPasteEmpty());
      return;
    }
    await createMedia(screenPoint, { kind: "path", path });
  };

  const pasteFromClipboard = async (
    local: CanvasClipboardState,
    plan: CanvasPastePlacementPlan,
    epoch: number,
  ): Promise<void> => {
    let result: PasteCanvasResult;
    try {
      result = await api.projects.pasteCanvasClipboard(projectID, local.token, plan.placement);
    } catch (cause) {
      if (epochRef.current !== epoch) return;
      if (parseAppError(cause)?.code === "clipboard_empty_or_expired") {
        setClipboardState(null);
        showNotice(activeMessages().canvasPasteEmpty());
        return;
      }
      if (isMissingUndoAssetError(cause)) {
        setError(activeMessages().canvasPasteAssetDeleted());
        return;
      }
      throw cause;
    }
    if (epochRef.current !== epoch) return;
    setClipboardState(plan.nextState);
    await settlePastedNodes(result, epoch);
  };

  const actionsRef = useRef({
    fallbackPasteMedia,
    pasteExternalMediaAtPoint,
    pasteFromClipboard,
    settlePastedNodes,
  });
  actionsRef.current = {
    fallbackPasteMedia,
    pasteExternalMediaAtPoint,
    pasteFromClipboard,
    settlePastedNodes,
  };

  const flushBeforeClipboardAction = useCallback(
    async (epoch: number): Promise<boolean> => {
      // flushBeforeUndo 内部调用 queue.waitTail()，必须在 SerialQueue 入队前完成以防自等待死锁
      try {
        await canvasStore.getState().flushBeforeUndo();
      } catch (cause) {
        if (epochRef.current === epoch) {
          setError(errorMessage(cause));
        }
        return false;
      }
      return epochRef.current === epoch;
    },
    [setError],
  );

  const waitForPendingCopy = useCallback(async (epoch: number): Promise<boolean> => {
    while (pendingCopyRef.current) {
      const pending = pendingCopyRef.current;
      const lastResult = await pending;
      if (epochRef.current !== epoch) return false;
      if (pendingCopyRef.current === null) return lastResult;
    }
    return epochRef.current === epoch;
  }, []);

  const copySelection = useCallback(
    (explicitNodeIDs?: readonly string[]): Promise<boolean> => {
      const initialIDs = explicitNodeIDs !== undefined ? explicitNodeIDs : activeSelectionNodeIDs();
      if (initialIDs.length === 0) return Promise.resolve(false);
      // 在等待 flushBeforeUndo 前冻结目标节点，避免冲刷期间切换选区导致复制错误节点
      const frozenIDs = [...initialIDs];
      const epoch = epochRef.current;
      const copySeq = ++copySeqRef.current;
      const copyPromise = (async (): Promise<boolean> => {
        try {
          if (!(await flushBeforeClipboardAction(epoch))) return false;
          if (copySeqRef.current !== copySeq) return false;
          return await run(async () => {
            if (epochRef.current !== epoch || copySeqRef.current !== copySeq) return false;
            const state = canvasStore.getState();
            const liveIDs = new Set(state.nodes.map((node) => node.id));
            const nodeIDs = frozenIDs.filter((id) => liveIDs.has(id));
            if (nodeIDs.length === 0) return false;
            const hasCompleteGroup = selectionContainsCompleteGroup(
              nodeIDs,
              state.records,
              state.activeLayoutOverlays,
            );
            const frozen = freezeSelectionGeometry(nodeIDs, flow.current);
            clipboardTouchedRef.current = true;
            let result;
            try {
              result = await api.projects.copyCanvasSelection(projectID, nodeIDs);
            } catch (cause) {
              if (epochRef.current === epoch && copySeqRef.current === copySeq) {
                setClipboardState(null);
              }
              throw cause;
            }
            if (epochRef.current !== epoch) {
              void api.projects.clearCanvasClipboard(projectID).catch(() => {});
              return false;
            }
            if (copySeqRef.current !== copySeq) return false;
            setClipboardState(
              createCanvasClipboardState(
                result.token,
                frozen.sourceBounds ?? result.bounds,
                frozen.displaySizes,
                hasCompleteGroup,
              ),
            );
            showNotice(activeMessages().canvasCopiedNodes(result.node_count));
            return true;
          });
        } catch {
          return false;
        } finally {
          if (copySeqRef.current === copySeq) {
            pendingCopyRef.current = null;
          }
        }
      })();
      pendingCopyRef.current = copyPromise;
      return copyPromise;
    },
    [flow, flushBeforeClipboardAction, projectID, run, setClipboardState, showNotice],
  );

  const duplicateSelection = useCallback(async (): Promise<boolean> => {
    if (activeSelectionNodeIDs().length === 0) return false;
    const epoch = epochRef.current;
    if (!(await flushBeforeClipboardAction(epoch))) return false;
    try {
      return await run(async () => {
        if (epochRef.current !== epoch) return false;
        // 连续 Ctrl+D 须读取队列执行时的最新选中副本（含单整组副本编组）以实现级联复刻
        const nodeIDs = activeSelectionNodeIDs();
        if (nodeIDs.length === 0) return false;
        const state = canvasStore.getState();
        const hasCompleteGroup = selectionContainsCompleteGroup(
          nodeIDs,
          state.records,
          state.activeLayoutOverlays,
        );
        const offsetY = hasCompleteGroup ? CANVAS_GROUP_PASTE_STEP_Y : CANVAS_PASTE_STEP_PX;
        let result: PasteCanvasResult;
        try {
          result = await api.projects.duplicateCanvasSelection(
            projectID,
            nodeIDs,
            CANVAS_PASTE_STEP_PX,
            offsetY,
          );
        } catch (cause) {
          if (epochRef.current === epoch && isMissingUndoAssetError(cause)) {
            setError(activeMessages().canvasPasteAssetDeleted());
            return false;
          }
          throw cause;
        }
        if (epochRef.current !== epoch) return false;
        await actionsRef.current.settlePastedNodes(result, epoch);
        return true;
      });
    } catch {
      return false;
    }
  }, [flushBeforeClipboardAction, projectID, run, setError]);

  const paste = useCallback(
    (event: ClipboardEvent): void => {
      if (
        event.defaultPrevented ||
        hasBlockingOverlay() ||
        isTextEntryTarget(event.target) ||
        isInsideCanvasSearch(event.target) ||
        isInsideNodeNameEditor(event.target) ||
        isInsideConfigurationDock(event.target) ||
        isGestureActive()
      ) {
        return;
      }
      // 必须在异步让出前同步提取 clipboardData，否则浏览器/WebKit 可能清空 DataTransfer
      const domMediaFile = mediaFileFrom(event.clipboardData);
      const hasActiveToken = Boolean(clipboardRef.current?.token || pendingCopyRef.current);
      if (domMediaFile || hasActiveToken) {
        event.preventDefault();
      }
      const epoch = epochRef.current;
      // 必须在 SerialQueue 入队前等待在途复制完成，否则会与 flushBeforeUndo 的 waitTail 互等死锁
      void (async () => {
        if (!(await waitForPendingCopy(epoch))) return;
        try {
          await run(async () => {
            if (epochRef.current !== epoch) return;
            const resolution = await resolveClipboardSource(
              clipboardRef.current,
              Boolean(domMediaFile),
            );
            if (epochRef.current !== epoch) return;
            if (resolution.kind === "nodes") {
              const plan = resolveCanvasPastePlacement(
                resolution.state,
                readVisibleFlowRect(flow.current, canvas.current),
              );
              await actionsRef.current.pasteFromClipboard(resolution.state, plan, epoch);
              return;
            }
            if (resolution.expiredLocal) setClipboardState(null);
            await actionsRef.current.fallbackPasteMedia(domMediaFile, epoch);
          });
        } catch {
          return;
        }
      })();
    },
    [canvas, flow, isGestureActive, run, setClipboardState, waitForPendingCopy],
  );

  // 与 Ctrl+C/D/G 保持一致挂在 window 冒泡阶段，焦点落回 body 时仍可可靠粘贴
  useEffect(() => {
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, [paste]);

  const pasteAtScreenPoint = useCallback(
    async (screenPoint: { x: number; y: number }): Promise<void> => {
      const epoch = epochRef.current;
      try {
        if (!(await waitForPendingCopy(epoch))) return;
        await run(async () => {
          if (epochRef.current !== epoch) return;
          const resolution = await resolveClipboardSource(clipboardRef.current, false);
          if (epochRef.current !== epoch) return;
          if (resolution.kind === "nodes") {
            if (!flow.current) return;
            const flowPoint = flow.current.screenToFlowPosition(screenPoint);
            const plan = resolveCanvasPointPastePlacement(resolution.state, flowPoint);
            await actionsRef.current.pasteFromClipboard(resolution.state, plan, epoch);
            return;
          }
          if (resolution.expiredLocal) setClipboardState(null);
          await actionsRef.current.pasteExternalMediaAtPoint(screenPoint, epoch);
        });
      } catch {
        return;
      }
    },
    [flow, run, setClipboardState, waitForPendingCopy],
  );

  return { hasClipboardSnapshot, copySelection, duplicateSelection, pasteAtScreenPoint };
}
