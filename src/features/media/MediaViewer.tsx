import type { UseMediaPlaybackResult } from "@/features/media/useMediaPlayback";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Download, Info, XIcon } from "@/components/ui/icons";
import { menuPointAnchor, menuRectAnchor } from "@/components/ui/menu";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { registerMediaConsumer, useManagedMediaElement } from "./managedMedia";
import { isMediaViewerStageControlTarget } from "./mediaViewerStage";
import { MediaViewerStageMenu, type ViewerStageMenuState } from "./MediaViewerStageMenu";
import { useMediaPlayback } from "./useMediaPlayback";
import { type AssetMetadata, type MediaPreview } from "@/mygo";
import { useMediaViewerMetadata, MetadataPanel } from "./mediaViewerMetadata";
import { renderMediaViewerStage, viewerSpecs } from "./mediaViewerSurface";

export interface ViewerMedia {
  nodeID?: string;
  source?: "project-asset" | "library-item";
  assetID?: string;
  blobID?: string;
  kind: "image" | "video" | "audio";
  media: MediaPreview;
  metadataOpen?: boolean;
  versionID?: string;
  taskLocked?: boolean;
}

export function MediaViewer({
  value,
  close,
  exportMedia,
  onApplyConfigToDraft,
}: {
  value: ViewerMedia;
  close: () => void;
  exportMedia: () => void;
  onApplyConfigToDraft?: (versionID: string) => Promise<string>;
}): React.JSX.Element {
  const state = useMediaViewerState({ value });
  const actions = useMediaViewerActions({ ...state, value, onApplyConfigToDraft });
  return renderMediaViewer({ ...state, ...actions, close, value, exportMedia });
}

interface CreateMediaStageActionsOptions {
  player: RefObject<HTMLMediaElement | null>;
  setElement: Dispatch<SetStateAction<HTMLMediaElement | null>>;
  value: ViewerMedia;
  onApplyConfigToDraft: ((versionID: string) => Promise<string>) | undefined;
  metadataOpen: boolean;
  metadata: AssetMetadata | null;
  metadataError: string;
  setStageMenu: Dispatch<SetStateAction<ViewerStageMenuState | null>>;
  stage: RefObject<HTMLDivElement | null>;
}

function useMediaStageActions({
  player,
  setElement,
  value,
  onApplyConfigToDraft,
  metadataOpen,
  metadata,
  metadataError,
  setStageMenu,
  stage,
}: CreateMediaStageActionsOptions) {
  const setMediaElement = useCallback(
    (next: HTMLMediaElement | null) => {
      player.current = next;
      setElement(next);
    },
    [player],
  );

  const canApplyConfig = Boolean(value.nodeID && value.versionID && onApplyConfigToDraft);
  const showMetadataPanel = Boolean(metadataOpen && (metadata || metadataError || canApplyConfig));
  const metadataAvailable = Boolean(metadata || metadataError);

  const openStageMenuAtPoint = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (isMediaViewerStageControlTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      setStageMenu(null);
      return;
    }
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    stage.current?.focus({ preventScroll: true });
    setStageMenu({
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
    setStageMenu({
      anchor: bounds ? menuRectAnchor(bounds) : menuPointAnchor(0, 0),
      returnFocus: stage.current,
    });
  };
  return {
    showMetadataPanel,
    openStageMenuAtPoint,
    openStageMenuFromKeyboard,
    setMediaElement,
    canApplyConfig,
    metadataAvailable,
  };
}

interface UseMediaViewerStateInput {
  value: ViewerMedia;
}

function useMediaViewerState(context: UseMediaViewerStateInput) {
  const { value } = context;

  const { media } = value;
  const [element, setElement] = useState<HTMLMediaElement | null>(null);
  const player = useManagedMediaElement(media.media_url, value.kind !== "image", element);
  const [originReady, setOriginReady] = useState(false);
  const [metadata, setMetadata] = useState<AssetMetadata | null>(null);
  const [metadataOpen, setMetadataOpen] = useState(Boolean(value.metadataOpen));
  const [metadataPreviews, setMetadataPreviews] = useState<Record<string, MediaPreview>>({});
  const [metadataError, setMetadataError] = useState("");
  const [applyingConfig, setApplyingConfig] = useState(false);
  const [applyFeedback, setApplyFeedback] = useState("");
  const [applyFailed, setApplyFailed] = useState(false);
  const [stageMenu, setStageMenu] = useState<ViewerStageMenuState | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const metadataRequest = useRef(0);

  useEffect(() => registerMediaConsumer(media.media_url), [media.media_url]);

  const playback = useMediaPlayback({
    mode: { kind: "standalone" },
    target: element,
    mediaURL: media.media_url,
    durationMs: media.duration_ms,
    failureMessage: "媒体播放失败",
  });
  return {
    metadataRequest,
    setMetadataOpen,
    setApplyingConfig,
    setApplyFeedback,
    setApplyFailed,
    setMetadata,
    setMetadataPreviews,
    setMetadataError,
    applyingConfig,
    setOriginReady,
    player,
    setElement,
    metadataOpen,
    metadata,
    metadataError,
    setStageMenu,
    stage,
    media,
    playback,
    originReady,
    element,
    metadataPreviews,
    applyFeedback,
    applyFailed,
    stageMenu,
  };
}

interface UseMediaViewerActionsInput {
  metadataRequest: RefObject<number>;
  setMetadataOpen: Dispatch<SetStateAction<boolean>>;
  value: ViewerMedia;
  setApplyingConfig: Dispatch<SetStateAction<boolean>>;
  setApplyFeedback: Dispatch<SetStateAction<string>>;
  setApplyFailed: Dispatch<SetStateAction<boolean>>;
  setMetadata: Dispatch<SetStateAction<AssetMetadata | null>>;
  setMetadataPreviews: Dispatch<SetStateAction<Record<string, MediaPreview>>>;
  setMetadataError: Dispatch<SetStateAction<string>>;
  onApplyConfigToDraft: ((versionID: string) => Promise<string>) | undefined;
  applyingConfig: boolean;
  setOriginReady: Dispatch<SetStateAction<boolean>>;
  player: RefObject<HTMLMediaElement | null>;
  setElement: Dispatch<SetStateAction<HTMLMediaElement | null>>;
  metadataOpen: boolean;
  metadata: AssetMetadata | null;
  metadataError: string;
  setStageMenu: Dispatch<SetStateAction<ViewerStageMenuState | null>>;
  stage: RefObject<HTMLDivElement | null>;
}

function useMediaViewerActions(context: UseMediaViewerActionsInput) {
  const { applyConfig } = useMediaViewerMetadata(context);

  const {
    showMetadataPanel,
    openStageMenuAtPoint,
    openStageMenuFromKeyboard,
    setMediaElement,
    canApplyConfig,
    metadataAvailable,
  } = useMediaStageActions(context);
  return {
    showMetadataPanel,
    openStageMenuAtPoint,
    openStageMenuFromKeyboard,
    setMediaElement,
    canApplyConfig,
    applyConfig,
    metadataAvailable,
  };
}

export interface RenderMediaViewerInput {
  showMetadataPanel: boolean;
  setMetadataOpen: Dispatch<SetStateAction<boolean>>;
  close: () => void;
  media: MediaPreview;
  stage: RefObject<HTMLDivElement | null>;
  value: ViewerMedia;
  openStageMenuAtPoint: (event: ReactMouseEvent<HTMLDivElement>) => void;
  openStageMenuFromKeyboard: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  playback: UseMediaPlaybackResult;
  setMediaElement: (next: HTMLMediaElement | null) => void;
  originReady: boolean;
  element: HTMLMediaElement | null;
  metadata: AssetMetadata | null;
  metadataPreviews: Record<string, MediaPreview>;
  metadataError: string;
  canApplyConfig: boolean;
  applyingConfig: boolean;
  applyFeedback: string;
  applyFailed: boolean;
  applyConfig: () => Promise<void>;
  metadataOpen: boolean;
  exportMedia: () => void;
  stageMenu: ViewerStageMenuState | null;
  metadataAvailable: boolean;
  setStageMenu: Dispatch<SetStateAction<ViewerStageMenuState | null>>;
}

function renderMediaViewer(context: RenderMediaViewerInput) {
  const {
    showMetadataPanel,
    setMetadataOpen,
    close,
    media,
    stage,
    value,
    openStageMenuAtPoint,
    openStageMenuFromKeyboard,
    playback,
    setMediaElement,
    metadata,
    metadataPreviews,
    metadataError,
    canApplyConfig,
    applyingConfig,
    applyFeedback,
    applyFailed,
    applyConfig,
    metadataOpen,
    exportMedia,
    stageMenu,
    metadataAvailable,
    setStageMenu,
  } = context;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) return;
        if (showMetadataPanel) {
          setMetadataOpen(false);
          return;
        }
        close();
      }}
    >
      <DialogContent
        className="media-viewer"
        aria-label="媒体查看器"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (showMetadataPanel) {
              setMetadataOpen(false);
              return;
            }
            close();
          }
        }}
      >
        <DialogTitle className="sr-only">{media.name || "媒体素材"}</DialogTitle>

        {renderMediaViewerStage({
          stage,
          value,
          openStageMenuAtPoint,
          openStageMenuFromKeyboard,
          media,
          playback,
          setMediaElement,
          context,
        })}

        {showMetadataPanel ? (
          <MetadataPanel
            metadata={metadata}
            previews={metadataPreviews}
            error={metadataError}
            canApplyConfig={canApplyConfig}
            applyingConfig={applyingConfig}
            applyDisabled={Boolean(value.taskLocked)}
            applyFeedback={applyFeedback}
            applyFailed={applyFailed}
            onApplyConfig={() => void applyConfig()}
          />
        ) : null}

        <footer className="viewer-footer">
          <div className="viewer-meta-group">
            <div className="viewer-title">{media.name || "媒体素材"}</div>
            <div className="viewer-specs">{viewerSpecs(value.kind, media)}</div>
          </div>
          <div className="viewer-actions">
            {metadata || metadataError ? (
              <button
                type="button"
                aria-label="生成信息"
                title="生成信息"
                aria-pressed={metadataOpen}
                data-testid="viewer-metadata-toggle"
                onClick={() => setMetadataOpen((current) => !current)}
              >
                <Info size={17} />
              </button>
            ) : null}
            <button type="button" aria-label="另存为" title="另存为" onClick={exportMedia}>
              <Download size={17} />
            </button>
            <button type="button" aria-label="关闭" title="关闭" onClick={close}>
              <XIcon size={18} />
            </button>
          </div>
        </footer>

        {stageMenu ? (
          <MediaViewerStageMenu
            menu={stageMenu}
            metadataAvailable={metadataAvailable}
            metadataOpen={showMetadataPanel}
            onClose={() => setStageMenu(null)}
            onExport={exportMedia}
            onToggleMetadata={() => setMetadataOpen((current) => !current)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
