import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Check, Download, Info, LoaderCircle, XIcon } from "@/components/ui/icons";
import { registerMediaConsumer, useManagedMediaElement } from "./managedMedia";
import { MediaViewerStageMenu, type ViewerStageMenuState } from "./MediaViewerStageMenu";
import { useMediaPlayback } from "./useMediaPlayback";
import { type MediaPreview, type NodeVersion } from "@/mygo";
import type {
  VersionApplyOutcome,
  VersionSwitchResult,
} from "@/features/canvas/canvasVersionCoordinator";
import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";
import { useMediaViewerMetadata, MetadataPanel } from "./mediaViewerMetadata";
import { MediaViewerStage, viewerSpecs } from "./MediaViewerStage";
import { MediaExportFeedback } from "./MediaExportFeedback";
import type { MediaExportSnapshot } from "./mediaExportCoordinator";
import { ViewerVersionNavigation } from "./ViewerVersionNavigation";
import { ViewerStageTools } from "./ViewerStageTools";
import { VersionSwitchDialog } from "@/features/canvas/nodes/VersionSwitchDialog";
import { isConnectedFocusable } from "@/lib/focus";

export interface ViewerMedia {
  nodeID?: string;
  source?: "project-asset" | "library-item";
  assetID?: string;
  blobID?: string;
  kind: "image" | "video" | "audio";
  media: MediaPreview;
  metadataOpen?: boolean;
  versionID?: string;
  selectedVersionID?: string;
  versions?: NodeVersion[];
  versionTrigger?: HTMLElement | null;
  taskLocked?: boolean;
}

export interface ViewerVersionSwitchFlow {
  onRequestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionSwitchResult>;
  onPreviewVersionConfig: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
  onRetryVersionConfig: (
    nodeID: string,
    version: NodeVersion,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionApplyOutcome>;
  onRetryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
}

export interface ViewerVersionOpen {
  versionID: string;
  versions: NodeVersion[];
  selectedVersionID: string;
  returnFocus: HTMLElement | null;
}

interface MediaViewerProps {
  value: ViewerMedia;
  close: () => void;
  exportMedia: (value: ViewerMedia) => void;
  exportState: MediaExportSnapshot;
  onApplyConfigToDraft?: (versionID: string) => Promise<VersionApplyOutcome>;
  versionSwitchFlow?: ViewerVersionSwitchFlow;
}

function useViewerVersionState(value: ViewerMedia) {
  const versions = useMemo(
    () =>
      [...(value.versions ?? [])]
        .filter((version) => Boolean(version.media?.media_url))
        .sort((left, right) => left.version_number - right.version_number),
    [value.versions],
  );
  const initialVersionID =
    versions.find((version) => version.id === value.versionID)?.id ?? versions[0]?.id ?? "";
  const [previewVersionID, setPreviewVersionID] = useState(initialVersionID);
  const [selectedVersionID, setSelectedVersionID] = useState(
    value.selectedVersionID ?? value.versionID ?? "",
  );

  useEffect(() => {
    setPreviewVersionID((current) =>
      versions.some((version) => version.id === current) ? current : (versions[0]?.id ?? ""),
    );
  }, [versions]);
  useEffect(() => {
    setSelectedVersionID(value.selectedVersionID ?? value.versionID ?? "");
  }, [value.selectedVersionID, value.versionID]);

  const previewVersion = versions.find((version) => version.id === previewVersionID) ?? null;
  const previewIndex = previewVersion
    ? versions.findIndex((version) => version.id === previewVersion.id)
    : -1;
  const effectiveValue: ViewerMedia = previewVersion
    ? {
        ...value,
        assetID: previewVersion.output_asset_id,
        media: previewVersion.media!,
        versionID: previewVersion.id,
        selectedVersionID,
      }
    : { ...value, selectedVersionID };
  return {
    versions,
    previewVersion,
    previousVersion: previewIndex > 0 ? (versions[previewIndex - 1] ?? null) : null,
    nextVersion:
      previewIndex >= 0 && previewIndex < versions.length - 1
        ? (versions[previewIndex + 1] ?? null)
        : null,
    selectedVersionID,
    setSelectedVersionID,
    setPreviewVersionID,
    effectiveValue,
  };
}

function useViewerFocusReturn(value: ViewerMedia): () => boolean {
  return useCallback(() => {
    const trigger = value.versionTrigger ?? null;
    if (isConnectedFocusable(trigger)) {
      trigger.focus({ preventScroll: true });
      return true;
    }
    const versionTarget = Array.from(
      document.querySelectorAll<HTMLElement>("[data-version-id]"),
    ).find((candidate) => candidate.dataset.versionId === value.versionID);
    const target =
      versionTarget?.querySelector<HTMLElement>(
        ".version-thumbnail-select, .audio-version-track",
      ) ?? versionTarget;
    if (target && isConnectedFocusable(target)) {
      target.focus({ preventScroll: true });
      return true;
    }
    const canvas = document.querySelector<HTMLElement>(".ticket-canvas");
    if (isConnectedFocusable(canvas)) {
      canvas.focus({ preventScroll: true });
      return true;
    }
    return false;
  }, [value.versionID, value.versionTrigger]);
}

interface ViewerFooterProps {
  kind: ViewerMedia["kind"];
  media: MediaPreview;
  versions: NodeVersion[];
  previewVersion: NodeVersion | null;
  previousVersion: NodeVersion | null;
  nextVersion: NodeVersion | null;
  selectedVersionID: string;
  canSelectVersion: boolean;
  showSelectVersion: boolean;
  metadataAvailable: boolean;
  metadataOpen: boolean;
  exportBusy: boolean;
  selectionAnchor: RefObject<HTMLDivElement | null>;
  onNavigate: (step: -1 | 1) => void;
  onSelectVersion: () => void;
  onToggleMetadata: () => void;
  onExport: () => void;
  onClose: () => void;
}

function ViewerFooter({
  kind,
  media,
  versions,
  previewVersion,
  previousVersion,
  nextVersion,
  selectedVersionID,
  canSelectVersion,
  showSelectVersion,
  metadataAvailable,
  metadataOpen,
  exportBusy,
  selectionAnchor,
  onNavigate,
  onSelectVersion,
  onToggleMetadata,
  onExport,
  onClose,
}: ViewerFooterProps) {
  return (
    <footer className="viewer-footer">
      <div className="viewer-meta-group">
        <div className="viewer-title">{media.name || "媒体素材"}</div>
        <div className="viewer-specs">{viewerSpecs(kind, media)}</div>
        {versions.length ? (
          <ViewerVersionNavigation
            current={previewVersion}
            previous={previousVersion}
            next={nextVersion}
            count={versions.length}
            selectedVersionID={selectedVersionID}
            onNavigate={onNavigate}
          />
        ) : null}
      </div>
      <div className="viewer-footer-actions">
        {previewVersion && canSelectVersion ? (
          <div ref={selectionAnchor} className="viewer-selection-anchor">
            {showSelectVersion ? (
              <button
                type="button"
                className="viewer-use-version"
                data-testid="viewer-use-version"
                onClick={onSelectVersion}
              >
                <Check size={14} />
                <span>选用此版本</span>
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="viewer-actions">
          {kind === "audio" && metadataAvailable ? (
            <button
              type="button"
              aria-label="生成信息"
              title="生成信息"
              aria-pressed={metadataOpen}
              data-testid="viewer-metadata-toggle"
              onClick={onToggleMetadata}
            >
              <Info size={17} />
            </button>
          ) : null}
          {kind === "audio" ? (
            <button
              type="button"
              aria-label="另存为"
              title={exportBusy ? "正在保存" : "另存为"}
              aria-busy={exportBusy}
              disabled={exportBusy}
              onClick={onExport}
            >
              {exportBusy ? <LoaderCircle className="spin" size={17} /> : <Download size={17} />}
            </button>
          ) : null}
          <button type="button" aria-label="关闭" title="关闭" onClick={onClose}>
            <XIcon size={18} />
          </button>
        </div>
      </div>
    </footer>
  );
}

interface ViewerSelectionDialogProps {
  nodeID: string;
  version: NodeVersion;
  anchorRef: RefObject<HTMLDivElement | null>;
  flow: ViewerVersionSwitchFlow;
  onClose: () => void;
  onSelected: (version: NodeVersion) => void;
}

function ViewerSelectionDialog({
  nodeID,
  version,
  anchorRef,
  flow,
  onClose,
  onSelected,
}: ViewerSelectionDialogProps) {
  return (
    <VersionSwitchDialog
      anchorRef={anchorRef}
      version={version}
      onClose={onClose}
      onPreviewApply={() => flow.onPreviewVersionConfig(nodeID, version.id)}
      onConfirm={(applyConfig, previewPlan) =>
        flow.onRequestSwitchVersion(nodeID, version, applyConfig, previewPlan)
      }
      onRetryApply={(target, previewPlan) => flow.onRetryVersionConfig(nodeID, target, previewPlan)}
      onRetryCanvasReload={() => flow.onRetryVersionCanvasReload(nodeID)}
      onSelectionCommitted={onSelected}
    />
  );
}

interface ViewerMediaSurfaceProps {
  value: ViewerMedia;
  media: MediaPreview;
  playback: ReturnType<typeof useMediaPlayback>;
  element: HTMLMediaElement | null;
  setElement: (element: HTMLMediaElement | null) => void;
  exportState: MediaExportSnapshot;
  setStageMenu: (menu: ViewerStageMenuState | null) => void;
  tools: React.ReactNode;
}

function ViewerMediaSurface({
  value,
  media,
  playback,
  element,
  setElement,
  exportState,
  setStageMenu,
  tools,
}: ViewerMediaSurfaceProps) {
  return (
    <>
      <MediaViewerStage
        kind={value.kind}
        onMenuChange={setStageMenu}
        media={media}
        playback={playback}
        setMediaElement={setElement}
        element={element}
        tools={tools}
      />
      <MediaExportFeedback state={exportState} placement="viewer" />
    </>
  );
}

function handleViewerKeyDown(
  event: ReactKeyboardEvent<HTMLDivElement>,
  dismiss: () => void,
  navigateVersion: (step: -1 | 1) => void,
) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    dismiss();
    return;
  }
  if (
    (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
    shouldNavigateViewerVersion(event.target, event.currentTarget)
  ) {
    event.preventDefault();
    event.stopPropagation();
    navigateVersion(event.key === "ArrowLeft" ? -1 : 1);
  }
}

interface ViewerDialogContentProps {
  value: ViewerMedia;
  media: MediaPreview;
  playback: ReturnType<typeof useMediaPlayback>;
  element: HTMLMediaElement | null;
  setElement: (element: HTMLMediaElement | null) => void;
  metadataState: ReturnType<typeof useMediaViewerMetadata>;
  stageMenu: ViewerStageMenuState | null;
  setStageMenu: (menu: ViewerStageMenuState | null) => void;
  canApplyConfig: boolean;
  showMetadataPanel: boolean;
  metadataAvailable: boolean;
  exportState: MediaExportSnapshot;
  versionState: ReturnType<typeof useViewerVersionState>;
  pendingSelection: NodeVersion | null;
  setPendingSelection: (version: NodeVersion | null) => void;
  selectionAnchor: RefObject<HTMLDivElement | null>;
  restoreViewerFocus: () => boolean;
  versionSwitchFlow?: ViewerVersionSwitchFlow;
  close: () => void;
  exportMedia: () => void;
  toggleMetadata: () => void;
  navigateVersion: (step: -1 | 1) => void;
  dismiss: () => void;
  closePendingSelection: () => void;
}

function ViewerDialogContent({
  value,
  media,
  playback,
  element,
  setElement,
  metadataState,
  stageMenu,
  setStageMenu,
  canApplyConfig,
  showMetadataPanel,
  metadataAvailable,
  exportState,
  versionState,
  pendingSelection,
  setPendingSelection,
  selectionAnchor,
  restoreViewerFocus,
  versionSwitchFlow,
  close,
  exportMedia,
  toggleMetadata,
  navigateVersion,
  dismiss,
  closePendingSelection,
}: ViewerDialogContentProps) {
  return (
    <DialogContent
      className="media-viewer"
      aria-label="媒体查看器"
      finalFocus={restoreViewerFocus}
      onKeyDown={(event) => handleViewerKeyDown(event, dismiss, navigateVersion)}
    >
      <DialogTitle className="sr-only">{media.name || "媒体素材"}</DialogTitle>
      <ViewerMediaSurface
        value={value}
        media={media}
        playback={playback}
        element={element}
        setElement={setElement}
        exportState={exportState}
        setStageMenu={setStageMenu}
        tools={
          value.kind === "audio" ? null : (
            <ViewerStageTools
              metadataAvailable={metadataAvailable}
              metadataOpen={metadataState.metadataOpen}
              exportBusy={exportState.status === "choosing" || exportState.status === "writing"}
              onToggleMetadata={toggleMetadata}
              onExport={exportMedia}
            />
          )
        }
      />
      {showMetadataPanel ? (
        <MetadataPanel
          metadata={metadataState.metadata}
          previews={metadataState.metadataPreviews}
          error={metadataState.metadataError}
          kind={value.kind}
          canApplyConfig={canApplyConfig}
          applyingConfig={metadataState.applyingConfig}
          applyDisabled={Boolean(value.taskLocked)}
          applyFeedback={metadataState.applyFeedback}
          applyFailed={metadataState.applyFailed}
          onApplyConfig={() => void metadataState.applyConfig()}
        />
      ) : null}
      <ViewerFooter
        kind={value.kind}
        media={media}
        versions={versionState.versions}
        previewVersion={versionState.previewVersion}
        previousVersion={versionState.previousVersion}
        nextVersion={versionState.nextVersion}
        selectedVersionID={versionState.selectedVersionID}
        canSelectVersion={Boolean(versionSwitchFlow)}
        showSelectVersion={
          Boolean(versionSwitchFlow) &&
          !value.taskLocked &&
          versionState.previewVersion?.id !== versionState.selectedVersionID
        }
        metadataAvailable={metadataAvailable}
        metadataOpen={metadataState.metadataOpen}
        exportBusy={exportState.status === "choosing" || exportState.status === "writing"}
        selectionAnchor={selectionAnchor}
        onNavigate={navigateVersion}
        onSelectVersion={() => {
          if (versionState.previewVersion) setPendingSelection(versionState.previewVersion);
        }}
        onToggleMetadata={toggleMetadata}
        onExport={exportMedia}
        onClose={close}
      />
      {stageMenu ? (
        <MediaViewerStageMenu
          menu={stageMenu}
          metadataAvailable={metadataAvailable}
          metadataOpen={showMetadataPanel}
          exportBusy={exportState.status === "choosing" || exportState.status === "writing"}
          onClose={() => setStageMenu(null)}
          onExport={exportMedia}
          onToggleMetadata={toggleMetadata}
        />
      ) : null}
      {pendingSelection && versionSwitchFlow && value.nodeID ? (
        <ViewerSelectionDialog
          nodeID={value.nodeID}
          version={pendingSelection}
          anchorRef={selectionAnchor}
          flow={versionSwitchFlow}
          onClose={closePendingSelection}
          onSelected={(version) => versionState.setSelectedVersionID(version.id)}
        />
      ) : null}
    </DialogContent>
  );
}

export function MediaViewer({
  value,
  close,
  exportMedia,
  exportState,
  onApplyConfigToDraft,
  versionSwitchFlow,
}: MediaViewerProps): React.JSX.Element {
  const versionState = useViewerVersionState(value);
  const [pendingSelection, setPendingSelection] = useState<NodeVersion | null>(null);
  const selectionAnchor = useRef<HTMLDivElement>(null);
  const restoreViewerFocus = useViewerFocusReturn(value);
  const { media } = versionState.effectiveValue;
  const [element, setElement] = useState<HTMLMediaElement | null>(null);
  useManagedMediaElement(media.media_url, value.kind !== "image", element);
  const [stageMenu, setStageMenu] = useState<ViewerStageMenuState | null>(null);

  useEffect(() => registerMediaConsumer(media.media_url), [media.media_url]);

  const playback = useMediaPlayback({
    mode: { kind: "standalone" },
    target: element,
    mediaURL: media.media_url,
    durationMs: media.duration_ms,
    failureMessage: "媒体播放失败",
  });
  const metadataState = useMediaViewerMetadata(versionState.effectiveValue, onApplyConfigToDraft);
  const canApplyConfig = Boolean(
    versionState.effectiveValue.nodeID &&
    versionState.effectiveValue.versionID &&
    onApplyConfigToDraft,
  );
  const showMetadataPanel = Boolean(
    metadataState.metadataOpen &&
    (metadataState.metadata || metadataState.metadataError || canApplyConfig),
  );
  const metadataAvailable = Boolean(metadataState.metadata || metadataState.metadataError);
  const exportCurrent = () => exportMedia(versionState.effectiveValue);
  const toggleMetadata = () => metadataState.setMetadataOpen((current) => !current);
  const closePendingSelection = () => {
    setPendingSelection(null);
    requestAnimationFrame(() => {
      const target =
        selectionAnchor.current?.querySelector<HTMLElement>("[data-testid=viewer-use-version]") ??
        document.querySelector<HTMLElement>("[data-testid=media-viewer-stage]");
      target?.focus({ preventScroll: true });
    });
  };
  const navigateVersion = (step: -1 | 1) => {
    if (pendingSelection) return;
    const target = step < 0 ? versionState.previousVersion : versionState.nextVersion;
    if (target) versionState.setPreviewVersionID(target.id);
  };
  const dismiss = () => {
    if (showMetadataPanel) {
      metadataState.setMetadataOpen(false);
      return;
    }
    close();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <ViewerDialogContent
        value={value}
        media={media}
        playback={playback}
        element={element}
        setElement={setElement}
        metadataState={metadataState}
        stageMenu={stageMenu}
        setStageMenu={setStageMenu}
        canApplyConfig={canApplyConfig}
        showMetadataPanel={showMetadataPanel}
        metadataAvailable={metadataAvailable}
        exportState={exportState}
        versionState={versionState}
        pendingSelection={pendingSelection}
        setPendingSelection={setPendingSelection}
        selectionAnchor={selectionAnchor}
        restoreViewerFocus={restoreViewerFocus}
        versionSwitchFlow={versionSwitchFlow}
        close={close}
        exportMedia={exportCurrent}
        toggleMetadata={toggleMetadata}
        navigateVersion={navigateVersion}
        dismiss={dismiss}
        closePendingSelection={closePendingSelection}
      />
    </Dialog>
  );
}

function shouldNavigateViewerVersion(target: EventTarget | null, root: HTMLElement): boolean {
  if (target === root) return true;
  if (!(target instanceof Element)) return false;
  if (
    target.closest(
      "button,input,textarea,select,[role='slider'],[contenteditable='true'],.volume-control,.media-viewer-audio-controls",
    )
  ) {
    return false;
  }
  return Boolean(target.closest(".media-viewer-stage"));
}
