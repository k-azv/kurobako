import { Assets, type Asset, type MediaPreview } from "./mygo";

export type MediaKind = "image" | "video" | "audio";

export function isMediaKind(value: string): value is MediaKind {
  return value === "image" || value === "video" || value === "audio";
}

export function mediaFileFrom(data: DataTransfer | null): File | undefined {
  if (!data) return undefined;
  const files = Array.from(data.files);
  if (!files.length && data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return files.find(
    (file) =>
      isMediaKind(file.type.split("/")[0] ?? "") ||
      /\.(png|jpe?g|gif|mp4|webm|wav|mp3|ogg)$/i.test(file.name),
  );
}

function mediaKindFromName(name: string, mimeType = "") {
  if (mimeType.startsWith("video/") || /\.(mp4|webm)$/i.test(name)) {
    return "video";
  }
  if (
    mimeType.startsWith("audio/") ||
    /\.(wav|mp3|ogg|flac)$/i.test(name)
  ) {
    return "audio";
  }
  if (mimeType.startsWith("image/") || /\.(png|jpe?g|gif)$/i.test(name)) {
    return "image";
  }
  return undefined;
}

export function mediaKindFromFile(file: File) {
  return mediaKindFromName(file.name, file.type);
}

export function mediaKindFromPath(path: string) {
  return mediaKindFromName(path);
}

export function assetPreview(asset: Asset): MediaPreview {
  return {
    duration_ms: asset.duration_ms,
    fps: asset.fps,
    name: asset.name,
    mime_type: asset.mime_type,
    media_url: asset.media_url,
    size_bytes: asset.size_bytes,
    width: asset.width,
    height: asset.height,
    has_metadata: asset.has_metadata,
  };
}

export async function uploadBrowserMedia(projectID: string, file: File) {
  const url = new URL(await Assets.imageUploadURL(window.location.origin));
  url.searchParams.set("project_id", projectID);
  url.searchParams.set("name", file.name || `media-${Date.now()}`);
  const response = await fetch(url, { method: "POST", body: file });
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as Asset;
}

export function roleLabel(role: string) {
  switch (role) {
    case "first_frame":
      return "首帧";
    case "last_frame":
      return "尾帧";
    case "reference":
      return "参考";
    default:
      return role;
  }
}

export function mediaKindLabel(kind: string) {
  switch (kind) {
    case "image":
      return "图片";
    case "video":
      return "视频";
    case "audio":
      return "音频";
    case "text":
      return "文本";
    default:
      return "媒体";
  }
}

export function mediaElementErrorMessage(
  error: MediaError | null,
  fallback: string,
) {
  switch (error?.code) {
    case MediaError.MEDIA_ERR_ABORTED:
      return `${fallback}：媒体加载已中止`;
    case MediaError.MEDIA_ERR_NETWORK:
      return `${fallback}：媒体网络加载失败`;
    case MediaError.MEDIA_ERR_DECODE:
      return `${fallback}：媒体解码失败`;
    case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
      return `${fallback}：媒体格式不受支持或文件不可用`;
    default:
      return fallback;
  }
}

export function mediaPlaybackErrorMessage(error: unknown, fallback: string) {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
        return `${fallback}：播放权限不足`;
      case "NotSupportedError":
        return `${fallback}：媒体格式不受支持或文件不可用`;
      case "AbortError":
        return `${fallback}：媒体加载已中止`;
      default:
        return fallback;
    }
  }
  return fallback;
}

export function formatBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  const size = value / 1024 ** index;
  return `${size >= 10 || index === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

export function formatDuration(milliseconds: number) {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "—";
  const seconds = Math.round(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
