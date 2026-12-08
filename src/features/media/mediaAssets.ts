import {
  Assets,
  type Asset,
  type CanvasNode,
  type ImportNodeMediaResult,
  type MediaPreview,
  type Node,
} from "@/mygo";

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

async function postMediaUpload<Value>(
  pathname: string,
  params: Record<string, string>,
  file: File,
  fileName?: string,
): Promise<Value> {
  const url = new URL(await Assets.imageUploadURL(window.location.origin));
  url.pathname = pathname;
  url.searchParams.set("name", fileName ?? (file.name || `media-${Date.now()}`));
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const response = await fetch(url, { method: "POST", body: file });
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as Value;
}

export async function uploadBrowserMedia(
  projectID: string,
  file: File,
  fileName?: string,
): Promise<Asset> {
  return postMediaUpload<Asset>("/upload", { project_id: projectID }, file, fileName);
}

export async function uploadCanvasNodeMedia(
  projectID: string,
  file: File,
  positionX: number,
  positionY: number,
  fileName?: string,
): Promise<CanvasNode> {
  return postMediaUpload<CanvasNode>(
    "/upload/canvas-node",
    { project_id: projectID, x: String(positionX), y: String(positionY) },
    file,
    fileName,
  );
}

export async function uploadEmptyNodeMedia(
  nodeID: string,
  file: File,
  fileName?: string,
): Promise<Node> {
  return postMediaUpload<Node>("/upload/node-fill-empty", { node_id: nodeID }, file, fileName);
}

export async function uploadNodeMedia(
  nodeID: string,
  file: File,
  fileName?: string,
): Promise<ImportNodeMediaResult> {
  return postMediaUpload<ImportNodeMediaResult>(
    "/upload/node-replace",
    { node_id: nodeID },
    file,
    fileName,
  );
}

export function roleLabel(role: string): string {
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

export function mediaKindLabel(kind: string): string {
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

export function mediaElementErrorMessage(error: MediaError | null, fallback: string): string {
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

export function mediaPlaybackErrorMessage(error: unknown, fallback: string): string {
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

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  const size = value / 1024 ** index;
  return `${size >= 10 || index === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

export function formatDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "—";
  const seconds = Math.round(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
