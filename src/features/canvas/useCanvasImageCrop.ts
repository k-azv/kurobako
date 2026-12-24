import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { uploadDerivedImageNode } from "@/api/client";
import type {
  CanvasNoticeOptions,
  CanvasNoticeTarget,
  ImageCropTarget,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import type { ImageCropCommitPayload } from "@/lib/imageCrop";
import { errorMessage } from "./canvasAssetActions";
import { canvasStore } from "./canvasStore";
import { resolveNodeDisplaySize } from "./nodeGeometry";
import type { FlowInstance } from "./projectAssetPlacement";
import { computeRightSideBranchPosition, resolveCanvasObstacleBox } from "./versionBranchPlacement";

export interface UseCanvasImageCropOptions {
  readonly projectID: string;
  readonly target: ImageCropTarget | null;
  readonly setTarget: Dispatch<SetStateAction<ImageCropTarget | null>>;
  readonly flow: RefObject<FlowInstance | null>;
  readonly flushPendingCanvasLayouts: () => Promise<void>;
  readonly run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  readonly reloadCanvas: (changedNodeID?: string) => Promise<void>;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  readonly closeEditing: () => void;
  readonly closeViewer: () => void;
  readonly revealCreatedEdges: (sourceIDs: Iterable<string>, targetID: string) => void;
  readonly showNotice: (
    text: string,
    target?: CanvasNoticeTarget,
    options?: CanvasNoticeOptions,
  ) => void;
  readonly handoffFocusToNodeCard: (nodeID: string) => void;
}

export interface CanvasImageCropController {
  readonly openFromNode: (nodeID: string) => void;
  readonly openFromViewer: (target: ImageCropTarget) => void;
  readonly close: () => void;
  readonly commit: (target: ImageCropTarget, payload: ImageCropCommitPayload) => Promise<void>;
}

export function useCanvasImageCrop(options: UseCanvasImageCropOptions): CanvasImageCropController {
  const {
    projectID,
    target,
    setTarget,
    flow,
    flushPendingCanvasLayouts,
    run,
    reloadCanvas,
    setConfigurationNode,
    setExpandedVersionNodeID,
    closeEditing,
    closeViewer,
    revealCreatedEdges,
    showNotice,
    handoffFocusToNodeCard,
  } = options;

  const targetRef = useRef<ImageCropTarget | null>(null);
  targetRef.current = target;
  const epochRef = useRef(0);

  useEffect(() => {
    epochRef.current += 1;
    setTarget(null);
    return () => {
      epochRef.current += 1;
    };
  }, [projectID, setTarget]);

  const openFromNode = useCallback(
    (nodeID: string) => {
      const record = canvasStore
        .getState()
        .records.find((candidate) => candidate.node.id === nodeID)?.node;
      if (
        !record ||
        record.type !== "image" ||
        !record.current_asset_id ||
        !record.media?.media_url
      ) {
        return;
      }
      setConfigurationNode(null);
      closeEditing();
      setTarget({
        sourceNodeID: nodeID,
        sourceAssetID: record.current_asset_id,
        media: record.media,
      });
    },
    [closeEditing, setConfigurationNode, setTarget],
  );

  const openFromViewer = useCallback(
    (nextTarget: ImageCropTarget) => {
      closeViewer();
      setTarget(nextTarget);
    },
    [closeViewer],
  );

  const close = useCallback(() => {
    const sourceNodeID = targetRef.current?.sourceNodeID;
    setTarget(null);
    if (sourceNodeID) handoffFocusToNodeCard(sourceNodeID);
  }, [handoffFocusToNodeCard, setTarget]);

  const commit = useCallback(
    async (cropTarget: ImageCropTarget, payload: ImageCropCommitPayload): Promise<void> => {
      const requestEpoch = epochRef.current;
      // flushPendingCanvasLayouts shares the same SerialQueue as run(), so it must run outside run()
      await flushPendingCanvasLayouts();
      if (epochRef.current !== requestEpoch) return;
      await run(async () => {
        const state = canvasStore.getState();
        const sourceRecord = state.records.find(
          (record) => record.node.id === cropTarget.sourceNodeID,
        );
        if (!sourceRecord) {
          throw new Error(activeMessages().errNodeNotFound());
        }
        const flowInstance = flow.current;
        const nodesByID = new Map(state.nodes.map((node) => [node.id, node]));
        const sourceBox = resolveCanvasObstacleBox(
          flowInstance,
          nodesByID.get(cropTarget.sourceNodeID),
          sourceRecord,
        );
        if (!sourceBox) {
          throw new Error(activeMessages().errNodeNotFound());
        }
        const existingBoxes = state.records
          .map((record) =>
            resolveCanvasObstacleBox(flowInstance, nodesByID.get(record.node.id), record),
          )
          .filter((box): box is NonNullable<typeof box> => box !== null);
        const displaySize = resolveNodeDisplaySize({
          kind: "image",
          media: { width: payload.params.width, height: payload.params.height },
        });
        const position = computeRightSideBranchPosition(
          sourceBox,
          { width: displaySize.width, height: displaySize.height },
          existingBoxes,
        );
        const created = await uploadDerivedImageNode({
          projectID,
          sourceNodeID: cropTarget.sourceNodeID,
          sourceAssetID: cropTarget.sourceAssetID,
          operation: "image_crop",
          params: payload.params,
          file: payload.blob,
          fileName: payload.fileName,
          positionX: position.x,
          positionY: position.y,
        });
        if (epochRef.current !== requestEpoch) return;
        const createdNodeID = created.node.node.id;
        const createdNodeName = created.node.node.name;
        setTarget(null);
        try {
          await reloadCanvas(createdNodeID);
        } catch (cause) {
          const reason = errorMessage(cause);
          showNotice(
            activeMessages().canvasCropReloadFailed(createdNodeName, reason),
            { nodeID: createdNodeID, opensConfig: false },
            {
              renderMessage: () => activeMessages().canvasCropReloadFailed(createdNodeName, reason),
            },
          );
          return;
        }
        if (epochRef.current !== requestEpoch) return;
        setConfigurationNode(null);
        setExpandedVersionNodeID(null);
        canvasStore.getState().selectOnlyNode(createdNodeID);
        revealCreatedEdges([cropTarget.sourceNodeID], createdNodeID);
        showNotice(
          activeMessages().canvasCropCreated(createdNodeName),
          { nodeID: createdNodeID, opensConfig: false },
          { renderMessage: () => activeMessages().canvasCropCreated(createdNodeName) },
        );
        handoffFocusToNodeCard(createdNodeID);
      }, false);
    },
    [
      flow,
      flushPendingCanvasLayouts,
      handoffFocusToNodeCard,
      projectID,
      reloadCanvas,
      revealCreatedEdges,
      run,
      setConfigurationNode,
      setExpandedVersionNodeID,
      setTarget,
      showNotice,
    ],
  );

  return { openFromNode, openFromViewer, close, commit };
}
