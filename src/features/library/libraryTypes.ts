import { formatBytes, formatDuration } from "@/features/media/mediaAssets";
import type { Asset, AssetItem, AssetUsage, CanvasNode, Folder, SavedPrompt } from "@/mygo";

export type LibraryScope = "project-library" | "global-library" | "project-assets";
export type SaveLibraryScope = "project" | "global";
export type AssetFilter = "all" | "image" | "video" | "audio";
export type ItemFilter = "all" | "assets" | "prompts";
export type FolderFilter = "all" | string;
export type UsageReport = {
  asset: Asset;
  tier: 1 | 2;
  scopeExpanded: boolean;
  expectedAffectedOutputIDs: string[];
  usages: { usage: AssetUsage; node?: CanvasNode }[];
};
export type DragPayload =
  | { kind: "project-asset"; asset: Asset }
  | { kind: "library-item"; item: AssetItem }
  | { kind: "prompt"; prompt: SavedPrompt }
  | { kind: "folder"; folder: Folder };
export type DragState = {
  payload: DragPayload;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
  mode?: "organize" | "canvas-drop";
};
export type ClipboardItem = {
  kind: "asset" | "prompt";
  id: string;
  name: string;
  scope: string;
  folderID: string;
};
export type ContextMenuState = {
  x: number;
  y: number;
  targetKind?: "folder" | "asset" | "prompt" | "blank";
  targetID?: string;
};
export type PendingDelete = { kind: "folder" | "asset" | "prompt"; id: string; name: string };
export type InlineEditState = {
  kind: "folder" | "asset" | "prompt";
  id: string;
  name: string;
  surface: "tree" | "grid";
};

export type ApplyPromptOutcome = "applied" | "cancelled";

/** Returns a single-line excerpt truncated to 92 characters */
export function excerpt(value: string): string {
  const compact = value.trim().replace(/\s+/g, " ");
  if (!compact) return "空内容";
  return compact.length > 92 ? `${compact.slice(0, 92)}…` : compact;
}

export function formatAssetItemMetric(item: AssetItem): string {
  return item.kind === "audio"
    ? formatDuration(item.media?.duration_ms ?? 0)
    : formatBytes(item.media?.size_bytes ?? 0);
}

export function parseParamEntries(value: string): [string, string][] {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    return Object.entries(parsed as Record<string, unknown>)
      .map(([paramKey, paramValue]) => [paramKey, String(paramValue ?? "")] as [string, string])
      .filter(([, paramValue]) => paramValue !== "");
  } catch {
    return [];
  }
}
