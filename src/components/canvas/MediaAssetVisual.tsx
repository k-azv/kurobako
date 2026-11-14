import { AudioLines, Film, ImageIcon } from "../ui/icons";
import type { MediaPreview } from "../../mygo";

export function MediaAssetVisual({
  kind,
  media,
  name,
  mode = "thumbnail",
}: {
  kind: string;
  media?: MediaPreview | null;
  name?: string;
  mode?: "thumbnail" | "icon";
}) {
  if (kind === "image" && media?.media_url && mode === "thumbnail") {
    return <img src={media.media_url} alt={name || media.name || "图片素材"} draggable={false} />;
  }
  if (kind === "video" && media?.media_url && mode === "thumbnail") {
    return (
      <video
        src={media.media_url}
        aria-label={name || media.name || "视频素材"}
        muted
        playsInline
        preload="metadata"
      />
    );
  }
  const Icon = kind === "video" ? Film : kind === "audio" ? AudioLines : ImageIcon;
  return (
    <span className={`media-asset-icon media-asset-icon--${kind}`} aria-hidden="true">
      <Icon size={mode === "thumbnail" ? 22 : 16} />
      {mode === "thumbnail" ? (
        <small>{kind === "video" ? "视频" : kind === "audio" ? "音频" : "空媒体"}</small>
      ) : null}
    </span>
  );
}
