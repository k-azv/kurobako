import { useManagedMediaElement } from "./useManagedMediaElement";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Download, X } from "./components/ui/icons";
import { registerMediaConsumer } from "./mediaConsumers";
import type { MediaPreview } from "./mygo";

export interface ViewerMedia {
  nodeID: string;
  assetID: string;
  kind: "image" | "video" | "audio";
  media: MediaPreview;
}

export function MediaViewer({ value, close, exportMedia }: {
  value: ViewerMedia;
  close: () => void;
  exportMedia: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const player = useManagedMediaElement(value.media.media_url, value.kind !== "image");
  const { media } = value;
  useEffect(() => {
    const release = registerMediaConsumer(media.media_url);
    dialog.current?.showModal();
    return () => {
      release();
    };
  }, [media.media_url]);

  const renderMedia = () => {
    switch (value.kind) {
      case "image":
        return <img src={media.media_url} alt={media.name} />;
      case "video":
        return <video ref={(element) => { player.current = element; }} controls preload="metadata" />;
      case "audio":
        return <audio ref={(element) => { player.current = element; }} controls preload="metadata" />;
    }
  };

  return createPortal(<dialog ref={dialog} className="media-viewer" aria-label="媒体查看器"
    onCancel={(event) => { event.preventDefault(); close(); }}
    onKeyDown={(event) => event.stopPropagation()}>
    <header><h2>{media.name}</h2><div>
      <button aria-label="另存为" onClick={exportMedia}><Download size={18} />另存为</button>
      <button aria-label="关闭" onClick={close}><X size={20} /></button>
    </div></header>
    <div className="media-viewer-content">
      {renderMedia()}
    </div>
    <dl>
      <div><dt>文件名</dt><dd>{media.name}</dd></div>
      <div><dt>媒体类型</dt><dd>{value.kind} · {media.mime_type}</dd></div>
      <div><dt>尺寸</dt><dd>{media.width} × {media.height}</dd></div>
      <div><dt>时长</dt><dd>{media.duration_ms} ms</dd></div>
      <div><dt>文件大小</dt><dd>{media.size_bytes} bytes</dd></div>
      <div><dt>素材 ID</dt><dd>{value.assetID}</dd></div>
    </dl>
  </dialog>, document.body);
}
