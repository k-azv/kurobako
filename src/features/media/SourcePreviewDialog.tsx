import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, formatApiError, type MediaPreview } from "@/api/client";
import { queryKeys } from "@/api/queries";
import { ImageZoomControls } from "@/components/shared/ImageZoomControls";
import { registerMediaConsumer, useManagedMediaElement } from "@/components/shared/managedMedia";
import { useMediaPlayback } from "@/components/shared/useMediaPlayback";
import { useTransientCopy } from "@/components/shared/useTransientCopy";
import { ZoomableImageStage } from "@/components/shared/ZoomableImageStage";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CircleAlert } from "@/components/ui/icons";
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
  else {
    content = (
      <div
        role="alert"
        className="flex min-h-[220px] flex-col items-center justify-center gap-3 bg-canvas px-6 py-10 text-center"
      >
        <CircleAlert size={22} className="text-status-failed" aria-hidden="true" />
        <p className="m-0 max-w-sm text-[13px] text-ink-primary">{messages.errAssetNotFound()}</p>
      </div>
    );
  }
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
          className="min-h-12 flex-none border-b border-border-subtle bg-panel px-4 py-2"
          closeLabel={messages.sharedActionClose()}
          onClose={onClose}
        >
          <DialogTitle
            className="m-0 truncate text-[14px] font-semibold text-ink-primary"
            title={name}
          >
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
      <p className="px-5 py-4 text-status-failed" role="alert">
        {formatApiError(error, "library", messages.viewerMetaLoadFailed())}
      </p>
    );
  if (!data) return <p className="px-5 py-4">{messages.sharedStateLoading()}</p>;
  return (
    <>
      <div className="mx-5 mt-4 min-h-0 overflow-auto rounded-md bg-input p-4 text-sm leading-relaxed whitespace-pre-wrap break-words text-ink-primary select-text">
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
        <ZoomableImageStage
          src={media.media_url}
          alt={name}
          stageTestID="source-preview-stage"
          className="h-[min(64vh,580px)] min-h-[260px]"
          onError={() => playback.setError(messages.viewerImageLoadFailed())}
          renderFooter={(controls) => (
            <footer className="flex flex-none items-center justify-center border-t border-border-subtle bg-panel px-4 py-2">
              <ImageZoomControls controls={controls} readoutTestID="source-preview-zoom" />
            </footer>
          )}
        />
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
        <p className="px-5 py-2 text-status-failed" role="alert">
          {playback.error}
        </p>
      )}
    </>
  );
}
