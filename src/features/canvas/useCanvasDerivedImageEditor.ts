import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  api,
  submitImageInpaintTask,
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
  type ViewerMedia,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import { errorMessage } from "./canvasAssetActions";
import { canvasStore } from "./canvasStore";
import type { FlowInstance } from "./projectAssetPlacement";
import { computeDerivedNodeRightPosition } from "./versionBranchPlacement";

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
  readonly recordViewerReturn?: (snapshot?: ViewerMedia) => void;
  readonly clearViewerReturn?: () => void;
  readonly consumeViewerReturn?: () => boolean;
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

function resolveCommitOutputDimensions(
  commitInput: Extract<DerivedImageCommit, { mode: "crop" | "annotate" }>,
): {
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
  }
}

function resolveUploadOperation(
  commitInput: Extract<DerivedImageCommit, { mode: "crop" | "annotate" }>,
): DerivedImageUploadOperation {
  switch (commitInput.mode) {
    case "crop":
      return { operation: "image_crop", params: commitInput.payload.params };
    case "annotate":
      return { operation: "image_annotate", params: commitInput.payload.params };
  }
}

function computeDerivedImagePosition(
  commitInput: Extract<DerivedImageCommit, { mode: "crop" | "annotate" }>,
  flow: RefObject<FlowInstance | null>,
): { x: number; y: number } {
  return computeDerivedNodeRightPosition({
    sourceNodeID: commitInput.sourceNodeID,
    targetKind: "image",
    targetMedia: resolveCommitOutputDimensions(commitInput),
    flow: flow.current,
  });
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
    recordViewerReturn,
    clearViewerReturn,
    consumeViewerReturn,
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
      clearViewerReturn?.();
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
    [clearViewerReturn, closeEditing, setConfigurationNode, setTarget],
  );

  const openFromViewer = useCallback(
    (nextTarget: DerivedImageEditTarget) => {
      recordViewerReturn?.(nextTarget.returnViewer);
      closeViewer();
      epochRef.current += 1;
      targetRef.current = nextTarget;
      setTarget(nextTarget);
    },
    [closeViewer, recordViewerReturn, setTarget],
  );

  const close = useCallback(() => {
    const sourceNodeID = targetRef.current?.sourceNodeID;
    epochRef.current += 1;
    targetRef.current = null;
    setTarget(null);
    if (consumeViewerReturn?.()) return;
    if (sourceNodeID) handoffFocusToNodeCard(sourceNodeID);
  }, [consumeViewerReturn, handoffFocusToNodeCard, setTarget]);

  const clearMatching = useCallback(
    (shouldClose: (nodeID: string) => boolean) => {
      if (targetRef.current && shouldClose(targetRef.current.sourceNodeID)) {
        epochRef.current += 1;
        clearViewerReturn?.();
        targetRef.current = null;
        setTarget(null);
      }
    },
    [clearViewerReturn, setTarget],
  );

  const finalizeCreated = useCallback(
    async (input: {
      mode: DerivedImageEditMode;
      sourceNodeID: string;
      createdNodeID: string;
      createdNodeName: string;
      linkedEdge: boolean;
      requestEpoch: number;
    }): Promise<void> => {
      const { mode, sourceNodeID, createdNodeID, createdNodeName, linkedEdge, requestEpoch } =
        input;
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
      if (linkedEdge) {
        revealCreatedEdges([sourceNodeID], createdNodeID);
      }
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

      if (commitInput.mode === "angle" || commitInput.mode === "inpaint") {
        let created;
        try {
          created =
            commitInput.mode === "angle"
              ? await api.nodes.submitImageAngleTask({
                  project_id: projectID,
                  source_node_id: commitInput.sourceNodeID,
                  source_asset_id: commitInput.sourceAssetID,
                  provider_id: commitInput.payload.providerID,
                  model_id: commitInput.payload.modelID,
                  azimuth: commitInput.payload.params.azimuth,
                  elevation: commitInput.payload.params.elevation,
                  distance: commitInput.payload.params.distance,
                  extra_prompt: commitInput.payload.params.extra_prompt,
                  source_bounds: { x: 0, y: 0, width: 0, height: 0, valid: false },
                })
              : await submitImageInpaintTask({
                  projectID,
                  sourceNodeID: commitInput.sourceNodeID,
                  sourceAssetID: commitInput.sourceAssetID,
                  providerID: commitInput.payload.providerID,
                  modelID: commitInput.payload.modelID,
                  prompt: commitInput.payload.prompt,
                  guide: commitInput.payload.guideBlob,
                });
        } catch (cause) {
          if (epochRef.current !== requestEpoch) return;
          throw cause;
        }
        if (epochRef.current !== requestEpoch) return;
        // Close immediately once the node and background task are admitted in SQLite.
        clearViewerReturn?.();
        targetRef.current = null;
        setTarget(null);
        await run(async () => {
          if (epochRef.current !== requestEpoch) return;
          await finalizeCreated({
            mode: commitInput.mode,
            sourceNodeID: commitInput.sourceNodeID,
            createdNodeID: created.node.node.id,
            createdNodeName: created.node.node.name,
            linkedEdge: created.linked_edge,
            requestEpoch,
          });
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
        clearViewerReturn?.();
        targetRef.current = null;
        setTarget(null);
        await finalizeCreated({
          mode: commitInput.mode,
          sourceNodeID: commitInput.sourceNodeID,
          createdNodeID: created.node.node.id,
          createdNodeName: created.node.node.name,
          linkedEdge: true,
          requestEpoch,
        });
      }, false);
    },
    [
      clearViewerReturn,
      finalizeCreated,
      flow,
      flushPendingCanvasLayouts,
      projectID,
      run,
      setTarget,
    ],
  );

  return { openFromNode, openFromViewer, close, clearMatching, commit };
}
