import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, formatApiError, type MediaPreview } from "@/api/client";
import { queryKeys } from "@/api/queries";
import { registerMediaConsumer, useManagedMediaElement } from "@/components/shared/managedMedia";
import { useMediaPlayback } from "@/components/shared/useMediaPlayback";
import { useTransientCopy } from "@/components/shared/useTransientCopy";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ZoomIn, ZoomOut } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { isMediaKind, type MediaKind } from "@/lib/mediaAssets";
import { MediaViewerStage } from "./MediaViewerStage";
import type { MediaSourceInputRow } from "./mediaViewerDerivation";

export interface SourcePreview {
  input: MediaSourceInputRow;
  name: string;
  trigger: HTMLButtonElement;
}

export function SourcePreviewDialog({
  preview,
  media,
  onClose,
}: {
  preview: SourcePreview;
  media?: MediaPreview;
  onClose: () => void;
}): React.JSX.Element {
  const { messages } = useLocale();
  const { input, name, trigger } = preview;
  const text = input.kind === "text";
  let content: React.JSX.Element;
  if (text) content = <TextSource assetID={input.input_asset_id} />;
  else if (media && isMediaKind(input.kind))
    content = <MediaSource kind={input.kind} name={name} media={media} />;
  else content = <p role="alert">{messages.errAssetNotFound()}</p>;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        size={text ? "default" : "wide"}
        className="flex flex-col overflow-hidden p-0"
        data-testid="source-preview"
        finalFocus={() => trigger}
        onEscapeDismiss={onClose}
      >
        <DialogHeader
          className="flex-none px-5 pt-4 pb-3"
          closeLabel={messages.sharedActionClose()}
          onClose={onClose}
        >
          <DialogTitle className="m-0 truncate text-[15px] font-semibold" title={name}>
            {name}
          </DialogTitle>
        </DialogHeader>
        {content}
      </DialogContent>
    </Dialog>
  );
}

function TextSource({ assetID }: { assetID: string }) {
  const { messages } = useLocale();
  const { copyState, copyText } = useTransientCopy(assetID);
  const { data, error } = useQuery({
    queryKey: queryKeys.assets.detail(assetID),
    queryFn: () => api.assets.getAsset(assetID),
  });
  if (error)
    return (
      <p className="px-5 pb-4 text-status-failed" role="alert">
        {formatApiError(error, "library", messages.viewerMetaLoadFailed())}
      </p>
    );
  if (!data) return <p className="px-5 pb-4">{messages.sharedStateLoading()}</p>;
  return (
    <>
      <div className="mx-5 min-h-0 overflow-auto rounded-md bg-input p-4 text-sm leading-relaxed whitespace-pre-wrap break-words text-ink-primary select-text">
        {data.text_body}
      </div>
      <footer className="flex flex-none items-center justify-end gap-2 p-4">
        {copyState === "failed" && (
          <span role="alert" className="text-status-failed">
            {messages.viewerMetaCopyFailed()}
          </span>
        )}
        <Button variant="secondary" size="sm" onClick={() => void copyText(data.text_body)}>
          {copyState === "copied"
            ? messages.libraryActionCopied()
            : messages.libraryActionCopyText()}
        </Button>
      </footer>
    </>
  );
}

function MediaSource({
  media,
  kind,
  name,
}: {
  media: MediaPreview;
  kind: MediaKind;
  name: string;
}) {
  const { messages } = useLocale();
  const [element, setElement] = useState<HTMLMediaElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const viewport = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = viewport.current;
    if (box) {
      box.scrollLeft = (box.scrollWidth - box.clientWidth) / 2;
      box.scrollTop = (box.scrollHeight - box.clientHeight) / 2;
    }
  }, [zoom]);
  useEffect(() => registerMediaConsumer(media.media_url), [media.media_url]);
  useManagedMediaElement(media.media_url, kind !== "image", element);
  const playback = useMediaPlayback({
    mode: { kind: "standalone" },
    target: element,
    mediaURL: media.media_url,
    durationMs: media.duration_ms,
    failureMessage: messages.viewerMediaPlaybackFailed(),
  });
  return (
    <>
      {kind === "image" ? (
        <>
          <div ref={viewport} className="h-[min(64vh,580px)] overflow-auto bg-canvas">
            <img
              className="block max-w-none object-contain"
              style={{ width: zoom * 100 + "%", height: zoom * 100 + "%" }}
              src={media.media_url}
              alt={name}
              draggable={false}
              onError={() => playback.setError(messages.viewerImageLoadFailed())}
            />
          </div>
          <div className="flex flex-none items-center justify-center gap-2 py-2">
            <Button
              variant="ghost"
              size="sm"
              aria-label={messages.imageEditorZoomOut()}
              disabled={zoom === 1}
              onClick={() => setZoom(zoom / 2)}
            >
              <ZoomOut size={16} />
            </Button>
            <span className="text-xs tabular-nums">{zoom}×</span>
            <Button
              variant="ghost"
              size="sm"
              aria-label={messages.imageEditorZoomIn()}
              disabled={zoom === 8}
              onClick={() => setZoom(zoom * 2)}
            >
              <ZoomIn size={16} />
            </Button>
          </div>
        </>
      ) : (
        <MediaViewerStage
          kind={kind}
          media={media}
          playback={playback}
          setMediaElement={setElement}
          element={element}
        />
      )}
      {kind === "image" && playback.error && (
        <p className="px-5 text-status-failed" role="alert">
          {playback.error}
        </p>
      )}
    </>
  );
}
