import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Download, Info, XIcon } from "@/components/ui/icons";
import { registerMediaConsumer, useManagedMediaElement } from "./managedMedia";
import { MediaViewerStageMenu, type ViewerStageMenuState } from "./MediaViewerStageMenu";
import { useMediaPlayback } from "./useMediaPlayback";
import { type MediaPreview } from "@/mygo";
import type { VersionApplyOutcome } from "@/features/canvas/canvasVersionCoordinator";
import { useMediaViewerMetadata, MetadataPanel } from "./mediaViewerMetadata";
import { MediaViewerStage, viewerSpecs } from "./MediaViewerStage";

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

interface MediaViewerProps {
  value: ViewerMedia;
  close: () => void;
  exportMedia: () => void;
  onApplyConfigToDraft?: (versionID: string) => Promise<VersionApplyOutcome>;
}

export function MediaViewer({
  value,
  close,
  exportMedia,
  onApplyConfigToDraft,
}: MediaViewerProps): React.JSX.Element {
  const { media } = value;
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
  const {
    metadata,
    metadataOpen,
    setMetadataOpen,
    metadataPreviews,
    metadataError,
    applyingConfig,
    applyFeedback,
    applyFailed,
    applyConfig,
  } = useMediaViewerMetadata(value, onApplyConfigToDraft);

  const canApplyConfig = Boolean(value.nodeID && value.versionID && onApplyConfigToDraft);
  const showMetadataPanel = Boolean(metadataOpen && (metadata || metadataError || canApplyConfig));
  const metadataAvailable = Boolean(metadata || metadataError);
  const toggleMetadata = () => setMetadataOpen((current) => !current);
  const dismiss = () => {
    if (showMetadataPanel) {
      setMetadataOpen(false);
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
      <DialogContent
        className="media-viewer"
        aria-label="媒体查看器"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            dismiss();
          }
        }}
      >
        <DialogTitle className="sr-only">{media.name || "媒体素材"}</DialogTitle>

        <MediaViewerStage
          kind={value.kind}
          onMenuChange={setStageMenu}
          media={media}
          playback={playback}
          setMediaElement={setElement}
          element={element}
        />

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
                onClick={toggleMetadata}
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
            onToggleMetadata={toggleMetadata}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
