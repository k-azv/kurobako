import type { Asset, MediaPreview } from "@/api/client";
import { formatByteSize, formatDuration as formatDurationValue } from "@/lib/formatters";
import { activeMessages } from "@/lib/i18n";
export { uploadCanvasNodeMedia, uploadEmptyNodeMedia, uploadNodeMedia } from "@/api/client";

export type MediaKind = "image" | "video" | "audio";

const imageExtensions = new Set(["avif", "bmp", "gif", "jpeg", "jpg", "png", "webp"]);
const videoExtensions = new Set(["mkv", "mov", "mp4", "webm"]);
const audioExtensions = new Set(["flac", "m4a", "mp3", "ogg", "opus", "wav"]);
const draggedFileTypes = new Set(["Files", "text/uri-list", "application/x-moz-file"]);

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
  return files.find((file) => Boolean(mediaKindFromFile(file)));
}

export function hasDraggedFiles(data: DataTransfer | null): boolean {
  if (!data) return false;
  if ((data.files?.length ?? 0) > 0) return true;
  return Array.from(data.types).some((type) => draggedFileTypes.has(type));
}

function mediaKindFromName(name: string, mimeType = ""): MediaKind | undefined {
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  if (mimeType.startsWith("video/") || videoExtensions.has(extension)) {
    return "video";
  }
  if (mimeType.startsWith("audio/") || audioExtensions.has(extension)) {
    return "audio";
  }
  if (mimeType.startsWith("image/") || imageExtensions.has(extension)) {
    return "image";
  }
  return undefined;
}

export function mediaKindFromFile(file: File): MediaKind | undefined {
  return mediaKindFromName(file.name, file.type);
}

export function mediaKindFromPath(path: string): MediaKind | undefined {
  return mediaKindFromName(path);
}

export function parseFileUriList(raw: string): string[] {
  const paths: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const value = line.trim();
    if (!value || value.startsWith("#")) continue;
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      continue;
    }
    if (
      parsed.protocol !== "file:" ||
      (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost")
    ) {
      continue;
    }
    let path = decodeFileURIPath(parsed.pathname);
    if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
    if (path) paths.push(path);
  }
  return paths;
}

export type DroppedMedia =
  | { kind: "file"; file: File; name: string }
  | { kind: "path"; path: string; mediaKind: MediaKind; name: string };

export function droppedMediaFromDataTransfer(data: DataTransfer | null): DroppedMedia | undefined {
  const file = mediaFileFrom(data);
  if (file) {
    return { kind: "file", file, name: file.name };
  }
  const raw = data?.getData("text/uri-list") ?? "";
  for (const path of parseFileUriList(raw)) {
    const mediaKind = mediaKindFromPath(path);
    if (!mediaKind) continue;
    return {
      kind: "path",
      path,
      mediaKind,
      name: fileNameFromPath(path),
    };
  }
  return undefined;
}

export function fileNameFromPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() ?? trimmed;
}

function decodeFileURIPath(path: string) {
  try {
    return decodeURIComponent(path.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch {
    return path;
  }
}

export function mediaThumbnailURL(media: MediaPreview | null | undefined): string | undefined {
  if (!media) return undefined;
  return media.thumbnail_url || media.media_url || undefined;
}

export function mediaPosterThumbnailURL(
  media: MediaPreview | null | undefined,
): string | undefined {
  if (!media) return undefined;
  return media.thumbnail_url || undefined;
}

export function assetPreview(asset: Asset): MediaPreview {
  return {
    duration_ms: asset.duration_ms,
    fps: asset.fps,
    name: asset.name,
    mime_type: asset.mime_type,
    media_url: asset.media_url,
    thumbnail_url: asset.thumbnail_url,
    size_bytes: asset.size_bytes,
    width: asset.width,
    height: asset.height,
    has_metadata: asset.has_metadata,
  };
}

export function clipboardMediaFileName(file: File): string {
  const extension = file.name.match(/\.[A-Za-z0-9]+$/)?.[0] ?? "";
  return `kurobako-clipboard-${Date.now()}${extension}`;
}

const MEDIA_ERR_ABORTED = 1;
const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

export function mediaElementErrorMessage(error: MediaError | null, fallback: string): string {
  const messages = activeMessages();
  switch (error?.code) {
    case MEDIA_ERR_ABORTED:
      return messages.sharedMediaErrorAborted(fallback);
    case MEDIA_ERR_NETWORK:
      return messages.sharedMediaErrorNetwork(fallback);
    case MEDIA_ERR_DECODE:
      return messages.sharedMediaErrorDecode(fallback);
    case MEDIA_ERR_SRC_NOT_SUPPORTED:
      return messages.sharedMediaErrorUnsupported(fallback);
    default:
      return fallback;
  }
}

export function mediaPlaybackErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof DOMException) {
    const messages = activeMessages();
    switch (error.name) {
      case "NotAllowedError":
        return messages.sharedMediaErrorNotAllowed(fallback);
      case "NotSupportedError":
        return messages.sharedMediaErrorUnsupported(fallback);
      case "AbortError":
        return messages.sharedMediaErrorAborted(fallback);
      default:
        return fallback;
    }
  }
  return fallback;
}

export function formatBytes(value: number): string {
  return formatByteSize(value);
}

export function formatDuration(milliseconds: number): string {
  return formatDurationValue(milliseconds);
}
