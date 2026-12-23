import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { useWavesurfer } from "@wavesurfer/react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { TooltipHint } from "@/components/ui/tooltip";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CircleAlert,
  Download,
  Info,
  LoaderCircle,
  Pause,
  Play,
  SquareArrowUpRight,
  XIcon,
} from "@/components/ui/icons";
import {
  ContextMenu,
  MenuItem,
  menuPointAnchor,
  menuRectAnchor,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import type { MediaPreview, NodeVersion } from "@/api/client";
import { EnsureQueryClientProvider } from "@/api/queries";
import { registerMediaConsumer, useManagedMediaElement } from "@/components/shared/managedMedia";
import type { MediaExportSnapshot } from "@/components/shared/mediaExport";
import { MediaExportFeedback } from "@/components/shared/MediaExportFeedback";
import { MediaScrubber, seekFromElementPointer } from "@/components/shared/MediaScrubber";
import {
  useMediaPlayback,
  type UseMediaPlaybackResult,
} from "@/components/shared/useMediaPlayback";
import { VersionSwitchDialog } from "@/components/shared/VersionSwitchDialog";
import {
  formatVersionBranchError,
  formatVersionBranchFeedback,
  type BranchVersionFeedback,
  type VersionBranchOutcome,
} from "@/components/shared/versionBranchFeedback";
import { VolumeControl } from "@/components/shared/VolumeControl";
import type {
  VersionApplyOutcome,
  ViewerMedia,
  ViewerVersionApplyFeedback,
  ViewerVersionSwitchFlow,
} from "@/components/shared/workspaceContracts";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { isConnectedFocusable } from "@/lib/focus";
import {
  formatByteSize,
  formatDimensions,
  formatDuration,
  formatFrameRate,
} from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import type { MediaKind } from "@/lib/mediaAssets";
import { ensureMediaOrigin } from "@/lib/mediaOrigin";
import { cn } from "@/lib/utils";
import { MetadataPanel, useMediaViewerMetadata } from "./mediaViewerMetadata";

export type { ViewerMedia };

export interface ViewerStageMenuState {
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
}

export interface MediaViewerStageMenuProps {
  menu: ViewerStageMenuState;
  metadataAvailable: boolean;
  metadataOpen: boolean;
  exportBusy: boolean;
  onClose: () => void;
  onExport: () => void;
  onToggleMetadata: () => void;
}

export function MediaViewerStageMenu({
  menu,
  metadataAvailable,
  metadataOpen,
  exportBusy,
  onClose,
  onExport,
  onToggleMetadata,
}: MediaViewerStageMenuProps): ReactElement {
  const { messages } = useLocale();
  const focusReturn = useMenuFocusReturn({
    menuKey: menu,
    returnFocus: menu.returnFocus,
  });
  const runAction = (action: () => void) => {
    onClose();
    action();
  };

  return (
    <ContextMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      anchor={menu.anchor}
      align="start"
      side="bottom"
      sideOffset={6}
      finalFocus={focusReturn.finalFocus}
      testID="viewer-stage-menu"
      ariaLabel={messages.viewerStageMenuAriaLabel()}
    >
      <MenuItem
        testID="viewer-stage-export"
        icon={<Download size={15} />}
        disabled={exportBusy}
        onClick={() => runAction(onExport)}
      >
        {exportBusy ? messages.viewerActionSavingMenu() : messages.viewerActionSaveAs()}
      </MenuItem>
      {metadataAvailable ? (
        <MenuItem
          testID="viewer-stage-metadata"
          icon={<Info size={15} />}
          onClick={() => runAction(onToggleMetadata)}
        >
          {metadataOpen ? messages.viewerActionHideMetadata() : messages.viewerActionShowMetadata()}
        </MenuItem>
      ) : null}
    </ContextMenu>
  );
}

interface MediaViewerProps {
  value: ViewerMedia;
  close: () => void;
  exportMedia: (value: ViewerMedia) => void;
  exportState: MediaExportSnapshot;
  onApplyVersionConfig?: (versionID: string) => Promise<VersionApplyOutcome>;
  onBranchVersion?: (version: NodeVersion) => Promise<VersionBranchOutcome>;
  versionSwitchFlow?: ViewerVersionSwitchFlow;
  versionApplyFeedback?: ViewerVersionApplyFeedback;
}

export function MediaViewer(props: MediaViewerProps): React.JSX.Element {
  return (
    <EnsureQueryClientProvider>
      <MediaViewerContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function MediaViewerContent({
  value,
  close,
  exportMedia,
  exportState,
  onApplyVersionConfig,
  onBranchVersion,
  versionSwitchFlow,
  versionApplyFeedback,
}: MediaViewerProps): React.JSX.Element {
  const { messages } = useLocale();
  const versionState = useViewerVersionState(value);
  const branchState = useViewerVersionBranch(
    value.nodeID,
    versionState.previewVersion,
    onBranchVersion,
  );
  const [pendingSelection, setPendingSelection] = useState<NodeVersion | null>(null);
  const selectionAnchor = useRef<HTMLDivElement>(null);
  const restoreViewerFocus = useViewerFocusReturn(value);
  const { media } = versionState.effectiveValue;
  const [element, setElement] = useState<HTMLMediaElement | null>(null);
  useManagedMediaElement(media.media_url, value.kind !== "image", element);
  const [stageMenu, setStageMenu] = useState<ViewerStageMenuState | null>(null);
  const [viewerHovered, setViewerHovered] = useState(false);

  useEffect(() => registerMediaConsumer(media.media_url), [media.media_url]);

  const playback = useMediaPlayback({
    mode: { kind: "standalone" },
    target: element,
    mediaURL: media.media_url,
    durationMs: media.duration_ms,
    failureMessage: messages.viewerMediaPlaybackFailed(),
  });
  const metadataState = useMediaViewerMetadata(
    versionState.effectiveValue,
    onApplyVersionConfig,
    versionApplyFeedback,
  );
  const canApplyConfig = Boolean(
    versionState.effectiveValue.nodeID &&
    versionState.effectiveValue.versionID &&
    onApplyVersionConfig,
  );
  const showBranchVersion = Boolean(
    value.nodeID &&
    versionState.versions.length >= 2 &&
    versionState.previewVersion?.media?.media_url &&
    onBranchVersion,
  );
  const hasMetadataPanel = Boolean(
    metadataState.metadata || metadataState.metadataError || canApplyConfig,
  );
  const showMetadataPanel = Boolean(metadataState.metadataOpen && hasMetadataPanel);
  const metadataAvailable = Boolean(metadataState.metadata || metadataState.metadataError);
  const exportBusy = exportState.status === "choosing" || exportState.status === "writing";
  const chromeVisible =
    value.kind === "audio" ||
    viewerHovered ||
    showMetadataPanel ||
    exportBusy ||
    Boolean(stageMenu);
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

  const stopControlContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setStageMenu(null);
  };
  const viewerName = media.name || messages.viewerMediaFallbackName();

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogContent
        size="stage"
        className={cn(
          "media-viewer relative flex max-h-[calc(100vh-32px)] w-[min(1080px,calc(100vw-48px))] flex-col overflow-hidden rounded-xl border border-rim-resting bg-canvas text-ink-primary shadow-floating-composer max-[760px]:max-h-[calc(100vh-24px)] max-[760px]:w-[calc(100vw-24px)]",
          value.kind !== "audio" && "min-[761px]:h-[min(82vh,680px)]",
        )}
        data-testid="media-viewer"
        data-chrome-visible={chromeVisible ? "true" : "false"}
        aria-label={messages.viewerDialogAriaLabel()}
        finalFocus={restoreViewerFocus}
        onPointerEnter={() => setViewerHovered(true)}
        onPointerLeave={() => setViewerHovered(false)}
        onKeyDown={(event) => handleViewerKeyDown(event, dismiss, navigateVersion)}
      >
        <DialogTitle className="sr-only">{viewerName}</DialogTitle>
        <div
          className="viewer-stage-chrome absolute top-2.5 right-3 z-[12] flex items-center gap-2"
          data-viewer-control="true"
          onContextMenu={stopControlContextMenu}
        >
          <div
            className="flex items-center gap-2"
            data-testid="viewer-stage-tools"
            data-viewer-control="true"
            onContextMenu={stopControlContextMenu}
          >
            <TooltipHint
              label={exportBusy ? messages.viewerActionSaving() : messages.viewerActionSaveAs()}
              delay={300}
              side="bottom"
              sideOffset={6}
            >
              <button
                className="viewer-stage-orb"
                data-media-focus="outer"
                type="button"
                aria-label={messages.viewerActionSaveAs()}
                aria-busy={exportBusy}
                disabled={exportBusy}
                onContextMenu={stopControlContextMenu}
                onClick={exportCurrent}
              >
                {exportBusy ? <LoaderCircle className="spin" size={14} /> : <Download size={14} />}
              </button>
            </TooltipHint>
            {metadataAvailable ? (
              <TooltipHint
                label={messages.viewerMetadataLabel()}
                delay={300}
                side="bottom"
                sideOffset={6}
              >
                <button
                  className="viewer-stage-orb"
                  data-media-focus="outer"
                  type="button"
                  aria-label={messages.viewerMetadataLabel()}
                  aria-pressed={metadataState.metadataOpen}
                  data-testid="viewer-metadata-toggle"
                  onContextMenu={stopControlContextMenu}
                  onClick={toggleMetadata}
                >
                  <Info size={14} />
                </button>
              </TooltipHint>
            ) : null}
          </div>
          <TooltipHint
            label={messages.sharedActionClose()}
            delay={300}
            side="bottom"
            sideOffset={6}
          >
            <button
              className="viewer-stage-orb"
              data-media-focus="outer"
              type="button"
              aria-label={messages.sharedActionClose()}
              onContextMenu={stopControlContextMenu}
              onClick={close}
            >
              <XIcon size={15} aria-hidden="true" />
            </button>
          </TooltipHint>
        </div>
        <div className="flex min-h-0 flex-1 overflow-hidden max-[760px]:flex-col">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <MediaViewerStage
              kind={value.kind}
              onMenuChange={setStageMenu}
              media={media}
              playback={playback}
              setMediaElement={setElement}
              element={element}
            />
            <MediaExportFeedback state={exportState} placement="viewer" />
            {branchState.feedback ? <ViewerBranchFeedback feedback={branchState.feedback} /> : null}
          </div>
          <div
            className="viewer-inspector-slot"
            data-metadata-open={showMetadataPanel ? "true" : "false"}
          >
            {hasMetadataPanel ? (
              <MetadataPanel
                open={showMetadataPanel}
                metadata={metadataState.metadata}
                previews={metadataState.metadataPreviews}
                error={metadataState.metadataError}
                kind={value.kind}
                applyControl={
                  canApplyConfig
                    ? {
                        applying: metadataState.applyingConfig,
                        disabled: Boolean(value.taskLocked),
                        feedback: metadataState.applyFeedback,
                        failed: metadataState.applyFailed,
                        onApply: () => void metadataState.applyConfig(),
                        activeReceipt: metadataState.activeReceipt,
                        undoingReceipt: metadataState.undoingReceipt,
                        onUndoReceipt: () => void metadataState.undoReceipt(),
                        reloadError: metadataState.reloadError,
                        reloadingError: metadataState.reloadingError,
                        undoingReloadError: metadataState.undoingReloadError,
                        onRetryReload: () => void metadataState.retryReload(),
                        onUndoReloadError: () => void metadataState.undoReloadError(),
                      }
                    : undefined
                }
              />
            ) : null}
          </div>
        </div>
        <ViewerFooter
          kind={value.kind}
          media={media}
          versions={versionState.versions}
          previewVersion={versionState.previewVersion}
          previousVersion={versionState.previousVersion}
          nextVersion={versionState.nextVersion}
          selectedVersionID={versionState.selectedVersionID}
          showBranchVersion={showBranchVersion}
          branching={branchState.branching}
          onBranchVersion={() => void branchState.branchCurrentVersion()}
          canSelectVersion={Boolean(versionSwitchFlow)}
          showSelectVersion={
            Boolean(versionSwitchFlow) &&
            !value.taskLocked &&
            versionState.previewVersion?.id !== versionState.selectedVersionID
          }
          selectionAnchor={selectionAnchor}
          onNavigate={navigateVersion}
          onSelectVersion={() => {
            if (versionState.previewVersion) setPendingSelection(versionState.previewVersion);
          }}
        />
        {stageMenu ? (
          <MediaViewerStageMenu
            menu={stageMenu}
            metadataAvailable={metadataAvailable}
            metadataOpen={showMetadataPanel}
            exportBusy={exportBusy}
            onClose={() => setStageMenu(null)}
            onExport={exportCurrent}
            onToggleMetadata={toggleMetadata}
          />
        ) : null}
        {pendingSelection && versionSwitchFlow && value.nodeID ? (
          <VersionSwitchDialog
            anchorRef={selectionAnchor}
            version={pendingSelection}
            onClose={closePendingSelection}
            onPreviewApply={() =>
              versionSwitchFlow.onPreviewVersionConfig(value.nodeID!, pendingSelection.id)
            }
            onConfirm={(applyConfig, previewPlan) =>
              versionSwitchFlow.onRequestSwitchVersion(
                value.nodeID!,
                pendingSelection,
                applyConfig,
                previewPlan,
              )
            }
            onRetryApply={(target, previewPlan) =>
              versionSwitchFlow.onRetryVersionConfig(value.nodeID!, target, previewPlan)
            }
            onRetryCanvasReload={() => versionSwitchFlow.onRetryVersionCanvasReload(value.nodeID!)}
            onSelectionCommitted={(version) => versionState.setSelectedVersionID(version.id)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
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

type ViewerBranchInlineFeedback =
  | { kind: "success"; nodeID: string; versionID: string; data: BranchVersionFeedback }
  | { kind: "error"; nodeID: string; versionID: string; message: string };

function useViewerVersionBranch(
  nodeID: string | undefined,
  previewVersion: NodeVersion | null,
  onBranchVersion?: (version: NodeVersion) => Promise<VersionBranchOutcome>,
) {
  const [branching, setBranching] = useState(false);
  const [inlineFeedback, setInlineFeedback] = useState<ViewerBranchInlineFeedback | null>(null);
  const branchingRef = useRef(false);
  const branchSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const currentNodeID = nodeID ?? "";
  const currentVersionID = previewVersion?.id ?? "";
  const nodeIDRef = useRef(currentNodeID);
  const versionIDRef = useRef(currentVersionID);
  nodeIDRef.current = currentNodeID;
  versionIDRef.current = currentVersionID;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setInlineFeedback(null);
  }, [currentNodeID, currentVersionID]);

  const branchCurrentVersion = useCallback(async (): Promise<void> => {
    if (!previewVersion || !onBranchVersion || branchingRef.current) return;
    const seq = ++branchSeqRef.current;
    const sourceNodeID = nodeIDRef.current;
    const sourceVersionID = previewVersion.id;
    branchingRef.current = true;
    setBranching(true);
    setInlineFeedback(null);
    let nextFeedback: ViewerBranchInlineFeedback;
    try {
      const outcome = await onBranchVersion(previewVersion);
      if (outcome.status === "branched") {
        nextFeedback = {
          kind: "success",
          nodeID: sourceNodeID,
          versionID: sourceVersionID,
          data: outcome.feedback,
        };
      } else {
        nextFeedback = {
          kind: "error",
          nodeID: sourceNodeID,
          versionID: sourceVersionID,
          message: outcome.message,
        };
      }
    } catch (cause) {
      nextFeedback = {
        kind: "error",
        nodeID: sourceNodeID,
        versionID: sourceVersionID,
        message: formatVersionBranchError(cause),
      };
    } finally {
      if (seq === branchSeqRef.current) {
        branchingRef.current = false;
        if (mountedRef.current) setBranching(false);
      }
    }
    if (
      mountedRef.current &&
      seq === branchSeqRef.current &&
      nodeIDRef.current === sourceNodeID &&
      versionIDRef.current === sourceVersionID
    ) {
      setInlineFeedback(nextFeedback);
    }
  }, [onBranchVersion, previewVersion]);

  const feedback =
    inlineFeedback &&
    inlineFeedback.nodeID === currentNodeID &&
    inlineFeedback.versionID === currentVersionID
      ? inlineFeedback
      : null;

  return { branching, feedback, branchCurrentVersion };
}

function ViewerBranchFeedback({
  feedback,
}: {
  feedback: ViewerBranchInlineFeedback;
}): ReactElement {
  useLocale();
  const failed = feedback.kind === "error";
  const text = failed ? feedback.message : formatVersionBranchFeedback(feedback.data);

  return (
    <div
      className={cn(
        "ui-feedback-toast mx-3.5 my-2 flex min-w-0 flex-none items-start gap-2 rounded-md border border-border-subtle bg-elevated px-2.5 py-2 text-[11px] leading-[1.45] text-ink-primary select-text",
        !failed && "border-status-done/28",
        failed && "border-status-failed-border bg-sunken text-status-failed",
      )}
      role={failed ? "alert" : "status"}
      aria-live={failed ? "assertive" : "polite"}
      aria-atomic="true"
      data-state={failed ? "failed" : "branched"}
      data-testid="viewer-branch-feedback"
    >
      <span
        className={cn(
          "grid flex-none place-items-center pt-px",
          failed ? "text-status-failed" : "text-status-done",
        )}
        aria-hidden="true"
      >
        {failed ? <CircleAlert size={14} /> : <Check size={14} />}
      </span>
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </div>
  );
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
  showBranchVersion: boolean;
  branching: boolean;
  onBranchVersion: () => void;
  canSelectVersion: boolean;
  showSelectVersion: boolean;
  selectionAnchor: RefObject<HTMLDivElement | null>;
  onNavigate: (step: -1 | 1) => void;
  onSelectVersion: () => void;
}

function ViewerFooter({
  kind,
  media,
  versions,
  previewVersion,
  previousVersion,
  nextVersion,
  selectedVersionID,
  showBranchVersion,
  branching,
  onBranchVersion,
  canSelectVersion,
  showSelectVersion,
  selectionAnchor,
  onNavigate,
  onSelectVersion,
}: ViewerFooterProps) {
  const { messages } = useLocale();
  const viewerName = media.name || messages.viewerMediaFallbackName();
  let selectionWrapClass = "flex flex-none";
  if (showSelectVersion && showBranchVersion) selectionWrapClass = "ml-2 flex flex-none";
  else if (showSelectVersion && versions.length) selectionWrapClass = "ml-3 flex flex-none";
  const stepButtonClass =
    "grid size-6 flex-none cursor-pointer place-items-center rounded-xs border border-transparent bg-interactive-rest p-0 text-ink-secondary transition-[background-color,border-color,color,transform] duration-150 ease-optical hover:not-disabled:border-border-subtle hover:not-disabled:bg-interactive-active hover:not-disabled:text-ink-primary active:not-disabled:scale-[0.94] disabled:cursor-default disabled:opacity-35";

  return (
    <footer
      className="flex min-h-[46px] flex-none items-center justify-between gap-3 border-t border-border-subtle bg-base px-4 py-2 select-text"
      data-testid="viewer-footer"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5">
        <span
          className="max-w-[min(340px,42vw)] truncate text-[12.5px] leading-[1.35] font-semibold tracking-[-0.005em] text-ink-primary select-text"
          title={viewerName}
        >
          {viewerName}
        </span>
        <span className="text-ink-muted/60 select-none" aria-hidden="true">
          ·
        </span>
        <div
          className="cursor-text font-mono text-[11px] leading-[1.35] text-ink-secondary tabular-nums select-text [overflow-wrap:anywhere]"
          data-testid="viewer-specs"
        >
          {viewerSpecs(kind, media)}
        </div>
      </div>
      {versions.length || showBranchVersion || (previewVersion && canSelectVersion) ? (
        <div className="flex flex-none items-center">
          {versions.length ? (
            <div
              className="flex items-center gap-1.5"
              role="group"
              aria-label={messages.viewerVersionNavAriaLabel()}
            >
              <TooltipHint label={messages.viewerVersionPrevious()} delay={300} sideOffset={6}>
                <button
                  type="button"
                  className={stepButtonClass}
                  data-testid="viewer-version-previous"
                  aria-label={messages.viewerVersionPrevious()}
                  disabled={!previousVersion}
                  onClick={() => onNavigate(-1)}
                >
                  <ArrowLeft size={13} />
                </button>
              </TooltipHint>
              <span
                className="inline-flex min-w-[92px] items-baseline justify-center gap-px font-mono text-[11px] whitespace-nowrap text-ink-secondary tabular-nums"
                data-testid="viewer-version-status"
                role="status"
                aria-live="polite"
              >
                <b className="font-semibold text-ink-primary">
                  {previewVersion
                    ? messages.sharedVersionBadge(previewVersion.version_number)
                    : messages.viewerVersionHistoryFallback()}
                </b>
                <span>{messages.viewerVersionTotal(versions.length)}</span>
                {previewVersion?.id === selectedVersionID ? (
                  <Chip
                    size="xs"
                    variant="status"
                    className="ml-1.5 h-auto bg-interactive-active px-1.5 py-px font-sans text-[11px] leading-tight text-ink-primary ring-0"
                    data-testid="viewer-version-selected"
                  >
                    {messages.viewerVersionSelectedBadge()}
                  </Chip>
                ) : null}
              </span>
              <TooltipHint label={messages.viewerVersionNext()} delay={300} sideOffset={6}>
                <button
                  type="button"
                  className={stepButtonClass}
                  data-testid="viewer-version-next"
                  aria-label={messages.viewerVersionNext()}
                  disabled={!nextVersion}
                  onClick={() => onNavigate(1)}
                >
                  <ArrowRight size={13} />
                </button>
              </TooltipHint>
            </div>
          ) : null}
          {showBranchVersion ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className={cn(
                "h-[28px] gap-1.5 rounded-pill! px-3 text-[11px] font-semibold",
                versions.length && "ml-3",
              )}
              data-media-focus="outer"
              data-testid="viewer-branch-version"
              aria-busy={branching || undefined}
              disabled={branching}
              onClick={onBranchVersion}
            >
              {branching ? (
                <LoaderCircle className="spin" size={13} />
              ) : (
                <SquareArrowUpRight size={13} />
              )}
              <span>{messages.nodeCardBranchVersion()}</span>
            </Button>
          ) : null}
          {previewVersion && canSelectVersion ? (
            <div ref={selectionAnchor} className={selectionWrapClass}>
              {showSelectVersion ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="h-[28px] gap-1.5 rounded-pill! px-3 text-[11px] font-semibold"
                  data-testid="viewer-use-version"
                  onClick={onSelectVersion}
                >
                  <Check size={13} />
                  <span>{messages.viewerUseThisVersion()}</span>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </footer>
  );
}

interface MediaViewerStageProps {
  kind: MediaKind;
  onMenuChange: (menu: ViewerStageMenuState | null) => void;
  media: MediaPreview;
  playback: UseMediaPlaybackResult;
  setMediaElement: (next: HTMLMediaElement | null) => void;
  element: HTMLMediaElement | null;
}

function MediaViewerStage({
  kind,
  onMenuChange,
  media,
  playback,
  setMediaElement,
  element,
}: MediaViewerStageProps): React.JSX.Element {
  const { messages } = useLocale();
  const stage = useRef<HTMLDivElement>(null);
  const origin = useAudioWaveformOrigin(kind);

  const openStageMenuAtPoint = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (isMediaViewerStageControlTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      onMenuChange(null);
      return;
    }
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    stage.current?.focus({ preventScroll: true });
    onMenuChange({
      anchor: menuPointAnchor(event.clientX, event.clientY),
      returnFocus: stage.current,
    });
  };

  const openStageMenuFromKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    if (isMediaViewerStageControlTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (shouldPreserveNativeContextMenuForKeyboard(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = stage.current?.getBoundingClientRect();
    onMenuChange({
      anchor: bounds ? menuRectAnchor(bounds) : menuPointAnchor(0, 0),
      returnFocus: stage.current,
    });
  };

  return (
    <div
      ref={stage}
      className="relative flex h-[min(68vh,600px)] min-h-[220px] flex-1 items-center justify-center overflow-hidden bg-canvas p-0"
      data-media-focus="inset-overlay"
      role="group"
      aria-label={messages.viewerStageAriaLabel()}
      aria-keyshortcuts="Shift+F10"
      data-testid="media-viewer-stage"
      tabIndex={0}
      onContextMenu={openStageMenuAtPoint}
      onKeyDown={openStageMenuFromKeyboard}
    >
      {kind === "image" ? (
        <img
          className="h-full w-full max-w-none object-contain"
          src={media.media_url}
          alt={media.name || messages.sharedMediaImageAltFallback()}
          decoding="async"
          onError={() => playback.setError(messages.viewerImageLoadFailed())}
        />
      ) : null}
      {kind === "video" ? (
        <video
          ref={setMediaElement}
          className="h-full w-full max-w-none bg-canvas object-contain"
          aria-label={media.name || messages.sharedMediaVideoAltFallback()}
          playsInline
          preload="metadata"
          {...playback.handlers}
        />
      ) : null}
      {kind === "audio" ? (
        <ViewerAudio
          media={media}
          playback={playback}
          setMediaElement={setMediaElement}
          origin={origin}
          element={element}
        />
      ) : null}
      {kind === "video" ? (
        <div
          className="viewer-video-bar absolute inset-x-4 bottom-3.5 z-[4] flex items-center gap-2.5 px-2.5 py-1.5"
          data-testid="media-viewer-video-controls"
          data-playing={!playback.paused ? "true" : "false"}
          data-viewer-control="true"
        >
          <button
            className="grid size-8 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink-primary p-0 text-ink-inverse transition-[background-color,transform] duration-150 ease-optical hover:bg-accent-hover active:scale-[0.94]"
            data-media-focus="outer"
            type="button"
            aria-label={
              playback.paused
                ? messages.viewerVideoPlayAriaLabel()
                : messages.viewerVideoPauseAriaLabel()
            }
            data-testid="viewer-video-play"
            onClick={playback.toggle}
          >
            {playback.paused ? (
              <Play size={16} variant="fill" />
            ) : (
              <Pause size={16} variant="fill" />
            )}
          </button>
          <MediaScrubber
            testID="viewer-video-scrubber"
            label={messages.viewerVideoScrubberLabel()}
            value={playback.position}
            max={playback.duration}
            showTime
            onSeek={playback.seek}
          />
          <VolumeControl variant="vertical" testID="viewer-volume" />
        </div>
      ) : null}
      {playback.error ? (
        <p
          className="absolute top-3 left-1/2 z-[4] m-0 max-w-[calc(100%-48px)] -translate-x-1/2 rounded-xs border border-status-failed-border bg-base px-2.5 py-1.5 text-[11px] text-status-failed shadow-card-sm"
          role="alert"
        >
          {playback.error}
        </p>
      ) : null}
    </div>
  );
}

interface ViewerAudioProps {
  setMediaElement: (next: HTMLMediaElement | null) => void;
  playback: UseMediaPlaybackResult;
  origin: AudioWaveformOriginState;
  element: HTMLMediaElement | null;
  media: MediaPreview;
}

function ViewerAudio({ setMediaElement, playback, origin, element, media }: ViewerAudioProps) {
  const { messages } = useLocale();
  let waveformContent: ReactElement;
  if (origin.ready && element) {
    waveformContent = <ViewerWaveform element={element} media={media} />;
  } else if (origin.error !== null) {
    waveformContent = (
      <div
        className="flex items-center gap-2 text-xs text-status-failed"
        role="alert"
        data-testid="viewer-waveform-error"
      >
        <span>
          {origin.error
            ? messages.viewerWaveformInitFailedWithReason(origin.error)
            : messages.viewerWaveformInitFailed()}
        </span>
        <Button
          variant="secondary"
          size="sm"
          type="button"
          data-testid="viewer-waveform-retry"
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            origin.retry();
          }}
        >
          {messages.viewerWaveformRetry()}
        </Button>
      </div>
    );
  } else {
    waveformContent = (
      <div
        className="waveform-placeholder flex h-[76px] items-center gap-[3px] opacity-50"
        aria-hidden="true"
      >
        {Array.from({ length: 48 }, (_unused, index) => (
          <span
            key={index}
            className="w-[2.5px] flex-none rounded-micro bg-ink-primary"
            style={{ height: `${8 + ((index * 9) % 28)}px` }}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="grid w-[min(760px,calc(100%-56px))] grid-cols-[42px_minmax(0,1fr)] items-center gap-x-3.5 gap-y-2.5">
      <audio
        className="pointer-events-none absolute size-0 opacity-0"
        aria-hidden="true"
        ref={setMediaElement}
        preload="metadata"
        {...playback.handlers}
      />
      <button
        className="grid size-[42px] flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink-primary p-0 text-ink-inverse transition-[background-color,transform] duration-150 ease-optical hover:bg-accent-hover active:scale-[0.94]"
        data-media-focus="outer"
        data-viewer-control="true"
        type="button"
        aria-label={
          playback.paused
            ? messages.viewerAudioPlayAriaLabel()
            : messages.viewerAudioPauseAriaLabel()
        }
        data-testid="viewer-audio-play"
        onClick={playback.toggle}
      >
        {playback.paused ? <Play size={19} variant="fill" /> : <Pause size={19} variant="fill" />}
      </button>
      <div
        className="media-viewer-waveform nodrag min-h-[76px] w-full cursor-pointer touch-none overflow-hidden"
        data-testid="media-viewer-waveform"
        data-viewer-control="true"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // 合成事件没有可捕获的指针句柄
          }
          seekFromElementPointer(event, event.currentTarget, playback.duration, playback.seek);
        }}
        onPointerMove={(event) => {
          if (event.buttons !== 1) return;
          seekFromElementPointer(event, event.currentTarget, playback.duration, playback.seek);
        }}
        onPointerUp={(event) => {
          if (event.button !== 0) return;
          seekFromElementPointer(event, event.currentTarget, playback.duration, playback.seek);
        }}
      >
        {waveformContent}
      </div>
      <div
        className="media-viewer-audio-controls relative z-[2] col-start-2 flex min-w-0 items-center gap-2.5 rounded-pill bg-media-overlay py-[5px] pr-2 pl-3 shadow-rim-subtle"
        data-testid="media-viewer-audio-controls"
        data-viewer-control="true"
      >
        <MediaScrubber
          testID="viewer-audio-scrubber"
          label={messages.viewerAudioScrubberLabel()}
          value={playback.position}
          max={playback.duration}
          showTime
          onSeek={playback.seek}
        />
        <VolumeControl variant="vertical" testID="viewer-volume" />
      </div>
    </div>
  );
}

function ViewerWaveform({ element, media }: { element: HTMLMediaElement; media: MediaPreview }) {
  const container = useRef<HTMLDivElement>(null);
  const { wavesurfer, isReady } = useWavesurfer({
    container,
    media: element,
    url: media.media_url,
    height: 76,
    barWidth: 2,
    barGap: 2,
    barRadius: 2,
    normalize: true,
    interact: false,
    dragToSeek: false,
  });

  useLayoutEffect(() => {
    if (!wavesurfer) return;
    const waveColor = cssColorToken("--wave-unplayed");
    const progressColor = cssColorToken("--wave-played");
    if (waveColor || progressColor) {
      wavesurfer.setOptions({
        ...(waveColor ? { waveColor } : {}),
        ...(progressColor ? { progressColor } : {}),
      });
    }
  }, [wavesurfer]);

  return (
    <div
      ref={container}
      className="w-full"
      data-testid="viewer-audio-waveform"
      data-ready={isReady}
    />
  );
}

function viewerSpecs(kind: MediaKind, media: MediaPreview): string {
  return [
    formatDimensions(media.width, media.height),
    kind === "video" ? formatFrameRate(media.fps) : "",
    kind !== "image" && media.duration_ms > 0 ? formatDuration(media.duration_ms) : "",
    formatByteSize(media.size_bytes),
  ]
    .filter(Boolean)
    .join(" · ");
}

function cssColorToken(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function isMediaViewerStageControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-viewer-control="true"]'));
}

interface AudioWaveformOriginState {
  readonly ready: boolean;
  readonly error: string | null;
  readonly retry: () => void;
}

function useAudioWaveformOrigin(kind: MediaKind): AudioWaveformOriginState {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    if (kind !== "audio") {
      setReady(false);
      setError(null);
      return;
    }
    let active = true;
    setReady(false);
    setError(null);
    void ensureMediaOrigin()
      .then(() => {
        if (active) {
          setReady(true);
          setError(null);
        }
      })
      .catch((cause) => {
        if (active) {
          setReady(false);
          setError(cause instanceof Error && cause.message ? cause.message : "");
        }
      });
    return () => {
      active = false;
    };
  }, [kind, retryToken]);

  const retry = useCallback(() => {
    setRetryToken((current) => current + 1);
  }, []);

  return { ready, error, retry };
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

function shouldNavigateViewerVersion(target: EventTarget | null, root: HTMLElement): boolean {
  if (target === root) return true;
  if (!(target instanceof Element)) return false;
  if (
    target.closest(
      "button,input,textarea,select,[role='slider'],[contenteditable='true'],.volume-control,[data-testid=media-viewer-audio-controls]",
    )
  ) {
    return false;
  }
  return Boolean(target.closest("[data-testid=media-viewer-stage]"));
}
