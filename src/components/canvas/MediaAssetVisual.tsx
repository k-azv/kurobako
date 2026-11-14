import { AudioLines, Film, ImageIcon } from "../ui/icons";
import type { MediaPreview } from "../../mygo";

const visualByKind = {
  image: { Icon: ImageIcon, label: "空媒体" },
  video: { Icon: Film, label: "视频" },
  audio: { Icon: AudioLines, label: "音频" },
} as const;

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
  const visual =
    visualByKind[kind as keyof typeof visualByKind] ?? {
      Icon: ImageIcon,
      label: "空媒体",
    };
  const Icon = visual.Icon;
  return (
    <span className={`media-asset-icon media-asset-icon--${kind}`} aria-hidden="true">
      <Icon size={mode === "thumbnail" ? 22 : 16} />
      {mode === "thumbnail" ? (
        <small>{visual.label}</small>
      ) : null}
    </span>
  );
}
