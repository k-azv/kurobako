import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  createImageAngleNode,
  uploadDerivedImageNode,
  type DerivedImageUploadOperation,
} from "@/api/client";
import {
  canEditDerivedImageSource,
  type CanvasNoticeOptions,
  type CanvasNoticeTarget,
  type DerivedImageCommit,
  type DerivedImageEditMode,
  type DerivedImageEditTarget,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import { errorMessage } from "./canvasAssetActions";
import { canvasStore } from "./canvasStore";
import { resolveNodeDisplaySize } from "./nodeGeometry";
import type { FlowInstance } from "./projectAssetPlacement";
import { computeRightSideBranchPosition, resolveCanvasObstacleBox } from "./versionBranchPlacement";

export interface UseCanvasDerivedImageEditorOptions {
  readonly projectID: string;
  readonly target: DerivedImageEditTarget | null;
  readonly setTarget: Dispatch<SetStateAction<DerivedImageEditTarget | null>>;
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

export interface CanvasDerivedImageEditorController {
  readonly openFromNode: (mode: DerivedImageEditMode, nodeID: string) => void;
  readonly openFromViewer: (target: DerivedImageEditTarget) => void;
  readonly close: () => void;
  readonly clearMatching: (shouldClose: (nodeID: string) => boolean) => void;
  readonly commit: (commitInput: DerivedImageCommit) => Promise<void>;
}

function formatCreatedNotice(mode: DerivedImageEditMode, name: string): string {
  const messages = activeMessages();
  switch (mode) {
    case "crop":
      return messages.canvasCropCreated(name);
    case "annotate":
      return messages.canvasAnnotateCreated(name);
    case "inpaint":
      return messages.canvasInpaintCreated(name);
    case "angle":
      return messages.canvasAngleCreated(name);
  }
}

function formatReloadFailedNotice(
  mode: DerivedImageEditMode,
  name: string,
  reason: string,
): string {
  const messages = activeMessages();
  switch (mode) {
    case "crop":
      return messages.canvasCropReloadFailed(name, reason);
    case "annotate":
      return messages.canvasAnnotateReloadFailed(name, reason);
    case "inpaint":
      return messages.canvasInpaintReloadFailed(name, reason);
    case "angle":
      return messages.canvasAngleReloadFailed(name, reason);
  }
}

function resolveCommitOutputDimensions(commitInput: DerivedImageCommit): {
  width: number;
  height: number;
} {
  switch (commitInput.mode) {
    case "crop":
      return { width: commitInput.payload.params.width, height: commitInput.payload.params.height };
    case "annotate":
      return {
        width: commitInput.payload.params.source_width,
        height: commitInput.payload.params.source_height,
      };
    case "inpaint":
      return {
        width: commitInput.payload.params.source_width,
        height: commitInput.payload.params.source_height,
      };
    case "angle": {
      const { naturalWidth, naturalHeight } = commitInput.payload;
      return naturalWidth && naturalHeight && naturalWidth > 0 && naturalHeight > 0
        ? { width: naturalWidth, height: naturalHeight }
        : { width: commitInput.media.width, height: commitInput.media.height };
    }
  }
}

function resolveUploadOperation(
  commitInput: Exclude<DerivedImageCommit, { mode: "angle" }>,
): DerivedImageUploadOperation {
  switch (commitInput.mode) {
    case "crop":
      return { operation: "image_crop", params: commitInput.payload.params };
    case "annotate":
      return { operation: "image_annotate", params: commitInput.payload.params };
    case "inpaint":
      return { operation: "image_inpaint", params: commitInput.payload.params };
  }
}

function computeDerivedImagePosition(
  commitInput: DerivedImageCommit,
  flow: RefObject<FlowInstance | null>,
): { x: number; y: number } {
  const state = canvasStore.getState();
  const sourceRecord = state.records.find((record) => record.node.id === commitInput.sourceNodeID);
  if (!sourceRecord) {
    throw new Error(activeMessages().errNodeNotFound());
  }
  const flowInstance = flow.current;
  const nodesByID = new Map(state.nodes.map((node) => [node.id, node]));
  const sourceBox = resolveCanvasObstacleBox(
    flowInstance,
    nodesByID.get(commitInput.sourceNodeID),
    sourceRecord,
  );
  if (!sourceBox) {
    throw new Error(activeMessages().errNodeNotFound());
  }
  const existingBoxes = state.records
    .map((record) => resolveCanvasObstacleBox(flowInstance, nodesByID.get(record.node.id), record))
    .filter((box): box is NonNullable<typeof box> => box !== null);
  const displaySize = resolveNodeDisplaySize({
    kind: "image",
    media: resolveCommitOutputDimensions(commitInput),
  });
  return computeRightSideBranchPosition(
    sourceBox,
    { width: displaySize.width, height: displaySize.height },
    existingBoxes,
  );
}

export function useCanvasDerivedImageEditor(
  options: UseCanvasDerivedImageEditorOptions,
): CanvasDerivedImageEditorController {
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

  const targetRef = useRef<DerivedImageEditTarget | null>(null);
  targetRef.current = target;
  const epochRef = useRef(0);

  useEffect(() => {
    epochRef.current += 1;
    targetRef.current = null;
    setTarget(null);
    return () => {
      epochRef.current += 1;
      targetRef.current = null;
    };
  }, [projectID, setTarget]);

  const openFromNode = useCallback(
    (mode: DerivedImageEditMode, nodeID: string) => {
      const record = canvasStore
        .getState()
        .records.find((candidate) => candidate.node.id === nodeID)?.node;
      if (
        !record ||
        !canEditDerivedImageSource({
          kind: record.type,
          nodeID: record.id,
          assetID: record.current_asset_id,
          mediaURL: record.media?.media_url,
        }) ||
        !record.media
      ) {
        return;
      }
      epochRef.current += 1;
      const nextTarget: DerivedImageEditTarget = {
        mode,
        sourceNodeID: nodeID,
        sourceAssetID: record.current_asset_id,
        media: record.media,
      };
      targetRef.current = nextTarget;
      setConfigurationNode(null);
      closeEditing();
      setTarget(nextTarget);
    },
    [closeEditing, setConfigurationNode, setTarget],
  );

  const openFromViewer = useCallback(
    (nextTarget: DerivedImageEditTarget) => {
      closeViewer();
      epochRef.current += 1;
      targetRef.current = nextTarget;
      setTarget(nextTarget);
    },
    [closeViewer, setTarget],
  );

  const close = useCallback(() => {
    const sourceNodeID = targetRef.current?.sourceNodeID;
    epochRef.current += 1;
    targetRef.current = null;
    setTarget(null);
    if (sourceNodeID) handoffFocusToNodeCard(sourceNodeID);
  }, [handoffFocusToNodeCard, setTarget]);

  const clearMatching = useCallback(
    (shouldClose: (nodeID: string) => boolean) => {
      if (targetRef.current && shouldClose(targetRef.current.sourceNodeID)) {
        epochRef.current += 1;
        targetRef.current = null;
        setTarget(null);
      }
    },
    [setTarget],
  );

  const finalizeCreated = useCallback(
    async (
      mode: DerivedImageEditMode,
      sourceNodeID: string,
      createdNodeID: string,
      createdNodeName: string,
      requestEpoch: number,
    ): Promise<void> => {
      try {
        await reloadCanvas(createdNodeID);
      } catch (cause) {
        if (epochRef.current !== requestEpoch) return;
        const reason = errorMessage(cause);
        showNotice(
          formatReloadFailedNotice(mode, createdNodeName, reason),
          { nodeID: createdNodeID, opensConfig: false },
          { renderMessage: () => formatReloadFailedNotice(mode, createdNodeName, reason) },
        );
        return;
      }
      if (epochRef.current !== requestEpoch) return;
      setConfigurationNode(null);
      setExpandedVersionNodeID(null);
      canvasStore.getState().selectOnlyNode(createdNodeID);
      revealCreatedEdges([sourceNodeID], createdNodeID);
      showNotice(
        formatCreatedNotice(mode, createdNodeName),
        { nodeID: createdNodeID, opensConfig: false },
        { renderMessage: () => formatCreatedNotice(mode, createdNodeName) },
      );
      handoffFocusToNodeCard(createdNodeID);
    },
    [
      handoffFocusToNodeCard,
      reloadCanvas,
      revealCreatedEdges,
      setConfigurationNode,
      setExpandedVersionNodeID,
      showNotice,
    ],
  );

  const commit = useCallback(
    async (commitInput: DerivedImageCommit): Promise<void> => {
      const activeTarget = targetRef.current;
      if (
        !activeTarget ||
        activeTarget.mode !== commitInput.mode ||
        activeTarget.sourceNodeID !== commitInput.sourceNodeID ||
        activeTarget.sourceAssetID !== commitInput.sourceAssetID
      ) {
        return;
      }
      const requestEpoch = epochRef.current;
      // flushPendingCanvasLayouts shares the same SerialQueue as run(), so it must run outside run()
      await flushPendingCanvasLayouts();
      if (epochRef.current !== requestEpoch) return;

      if (commitInput.mode === "angle") {
        const position = computeDerivedImagePosition(commitInput, flow);
        let created;
        try {
          created = await createImageAngleNode(
            {
              projectID,
              sourceNodeID: commitInput.sourceNodeID,
              sourceAssetID: commitInput.sourceAssetID,
              providerID: commitInput.payload.providerID,
              modelID: commitInput.payload.modelID,
              params: commitInput.payload.params,
              positionX: position.x,
              positionY: position.y,
            },
            commitInput.signal,
          );
        } catch (cause) {
          if (epochRef.current !== requestEpoch) return;
          throw cause;
        }
        if (epochRef.current !== requestEpoch) return;
        targetRef.current = null;
        setTarget(null);
        await run(async () => {
          if (epochRef.current !== requestEpoch) return;
          await finalizeCreated(
            "angle",
            commitInput.sourceNodeID,
            created.node.node.id,
            created.node.node.name,
            requestEpoch,
          );
        }, false);
        return;
      }

      await run(async () => {
        if (epochRef.current !== requestEpoch) return;
        const position = computeDerivedImagePosition(commitInput, flow);
        const created = await uploadDerivedImageNode({
          projectID,
          sourceNodeID: commitInput.sourceNodeID,
          sourceAssetID: commitInput.sourceAssetID,
          ...resolveUploadOperation(commitInput),
          file: commitInput.payload.blob,
          fileName: commitInput.payload.fileName,
          positionX: position.x,
          positionY: position.y,
        });
        if (epochRef.current !== requestEpoch) return;
        targetRef.current = null;
        setTarget(null);
        await finalizeCreated(
          commitInput.mode,
          commitInput.sourceNodeID,
          created.node.node.id,
          created.node.node.name,
          requestEpoch,
        );
      }, false);
    },
    [finalizeCreated, flow, flushPendingCanvasLayouts, projectID, run, setTarget],
  );

  return { openFromNode, openFromViewer, close, clearMatching, commit };
}
