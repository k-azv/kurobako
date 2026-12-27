import { createStore, type StoreApi } from "zustand/vanilla";
import {
  formatApiError,
  type Asset,
  type AssetItem,
  type AssetUsage,
  type DesignSheet,
  type DesignSheetItem,
  type Folder,
  type LibrarySnapshot,
  type SavedPrompt,
} from "@/api/client";
import type { ApplyPromptOutcome } from "@/components/shared/workspaceContracts";
import { formatByteSize, formatDuration } from "@/lib/formatters";
import { activeLocale, activeMessages } from "@/lib/i18n";
import { isMediaKind } from "@/lib/mediaAssets";

export type { ApplyPromptOutcome };

export type LibraryScope = "project-library" | "global-library" | "project-assets";
export type SaveLibraryScope = "project" | "global";
export type AssetFilter = "all" | "image" | "video" | "audio";
export type ItemFilter = "all" | "assets" | "prompts" | "design-sheets";
export type FolderFilter = "all" | string;
export type SelectedNodeInfo = { nodeID: string; type: string; taskLocked?: boolean };
export type LibraryEntryKind = "asset" | "prompt" | "design-sheet";
export type SelectionState = { kind: "folder" | LibraryEntryKind; id: string };
export type MoveTarget = {
  kind: "folder" | LibraryEntryKind;
  id: string;
  name: string;
  currentFolderID: string;
};
export type UsageReport = {
  asset: Asset;
  tier: 1 | 2;
  scopeExpanded: boolean;
  expectedAffectedOutputIDs: string[];
  usages: AssetUsage[];
};
export type DragPayload =
  | { kind: "project-asset"; asset: Asset }
  | { kind: "library-item"; item: AssetItem }
  | { kind: "prompt"; prompt: SavedPrompt }
  | { kind: "design-sheet"; sheet: DesignSheet }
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
  kind: LibraryEntryKind;
  id: string;
  name: string;
  scope: string;
  folderID: string;
};
export type PendingDelete = { kind: "folder" | LibraryEntryKind; id: string; name: string };
export type InlineEditState = {
  kind: "folder" | LibraryEntryKind;
  id: string;
  name: string;
  surface: "tree" | "grid";
};

export function designSheetCoverItems(items: readonly DesignSheetItem[]): DesignSheetItem[] {
  if (items.length <= 1) return [...items];
  const firstImageIndex = items.findIndex((item) => item.kind === "image");
  if (firstImageIndex <= 0) return items.slice(0, 4);
  const reordered = [
    items[firstImageIndex]!,
    ...items.slice(0, firstImageIndex),
    ...items.slice(firstImageIndex + 1),
  ];
  return reordered.slice(0, 4);
}

export function filterMediaAssets(assets: readonly Asset[]): Asset[] {
  return assets.filter((asset) => isMediaKind(asset.kind));
}

export type LibraryErrorState =
  | { readonly kind: "cause"; readonly cause: unknown }
  | {
      readonly kind: "local";
      readonly message: "asset-busy" | "drop-outside" | "drop-design-sheet-blank" | "no-metadata";
    }
  | null;

export function libraryErrorText(error: LibraryErrorState): string {
  if (!error) return "";
  if (error.kind === "cause") return formatApiError(error.cause, "library");
  switch (error.message) {
    case "asset-busy":
      return activeMessages().libraryErrorAssetBusy();
    case "drop-outside":
      return activeMessages().libraryErrorDropOutsideCanvas();
    case "drop-design-sheet-blank":
      return activeMessages().canvasDesignSheetDropRequiresNode();
    case "no-metadata":
      return activeMessages().libraryErrorNoMetadataToSave();
  }
}

export function excerpt(value: string): string {
  const compact = value.trim().replace(/\s+/g, " ");
  if (!compact) return activeMessages().libraryEmptyExcerpt();
  return compact.length > 92 ? `${compact.slice(0, 92)}…` : compact;
}

export function formatAssetItemMetric(item: AssetItem): string {
  return item.kind === "audio"
    ? formatDuration(item.media?.duration_ms ?? 0)
    : formatByteSize(item.media?.size_bytes ?? 0);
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

const ROOT_FOLDER_ID = "";

export function compareFoldersByName(
  left: Folder,
  right: Folder,
  locale: string = activeLocale(),
): number {
  return left.name.localeCompare(right.name, locale);
}

export function buildFolderChildrenMap(
  folders: readonly Folder[],
  options: { normalizeOrphansToRoot?: boolean } = {},
): Map<string, Folder[]> {
  const normalizeOrphansToRoot = options.normalizeOrphansToRoot ?? true;
  const folderIDs = new Set(folders.map((folder) => folder.id));
  const children = new Map<string, Folder[]>();
  for (const folder of folders) {
    const rawParentID = folder.parent_id ?? ROOT_FOLDER_ID;
    const parentID =
      normalizeOrphansToRoot && !folderIDs.has(rawParentID) ? ROOT_FOLDER_ID : rawParentID;
    const siblings = children.get(parentID);
    if (siblings) siblings.push(folder);
    else children.set(parentID, [folder]);
  }
  for (const siblings of children.values()) {
    siblings.sort(compareFoldersByName);
  }
  return children;
}

export function flattenFolders(folders: readonly Folder[]): { folder: Folder; depth: number }[] {
  const children = buildFolderChildrenMap(folders);
  const flattened: { folder: Folder; depth: number }[] = [];
  const visited = new Set<string>();
  const visit = (parentID: string, depth: number) => {
    for (const folder of children.get(parentID) ?? []) {
      if (visited.has(folder.id)) continue;
      visited.add(folder.id);
      flattened.push({ folder, depth });
      visit(folder.id, depth + 1);
    }
  };
  visit(ROOT_FOLDER_ID, 0);
  return flattened;
}

export function folderBreadcrumbChain(folders: readonly Folder[], folderID: string): Folder[] {
  if (!folderID) return [];
  const byID = new Map(folders.map((folder) => [folder.id, folder]));
  const chain: Folder[] = [];
  const visited = new Set<string>();
  let cursor = byID.get(folderID);
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    chain.unshift(cursor);
    cursor = cursor.parent_id ? byID.get(cursor.parent_id) : undefined;
  }
  return chain;
}

export function folderBreadcrumbPath(folders: readonly Folder[], folderID: string): string {
  const chain = folderBreadcrumbChain(folders, folderID);
  if (!chain.length) return activeMessages().libraryRootFolder();
  return chain.map((folder) => folder.name).join(" / ");
}

export function collectAncestorFolderIDs(
  folders: readonly Folder[],
  folderID: string,
): Set<string> {
  const ancestors = new Set<string>();
  if (!folderID || folderID === "all") return ancestors;
  for (const folder of folderBreadcrumbChain(folders, folderID)) {
    if (folder.id !== folderID) ancestors.add(folder.id);
  }
  return ancestors;
}

export function descendantFolderIDs(folders: readonly Folder[], folderID: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const folder of folders) {
    const parentID = folder.parent_id ?? ROOT_FOLDER_ID;
    const siblings = children.get(parentID);
    if (siblings) siblings.push(folder.id);
    else children.set(parentID, [folder.id]);
  }

  const descendants = new Set<string>();
  const visited = new Set<string>([folderID]);
  const pending = [...(children.get(folderID) ?? [])];
  let index = 0;
  while (index < pending.length) {
    const current = pending[index];
    index += 1;
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    descendants.add(current);
    pending.push(...(children.get(current) ?? []));
  }
  return descendants;
}

export function buildDirectFolderCountMap(
  assetItems: readonly AssetItem[],
  prompts: readonly SavedPrompt[],
  designSheets: readonly DesignSheet[] = [],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of assetItems) {
    const folderID = item.folder_id ?? ROOT_FOLDER_ID;
    counts.set(folderID, (counts.get(folderID) ?? 0) + 1);
  }
  for (const prompt of prompts) {
    const folderID = prompt.folder_id ?? ROOT_FOLDER_ID;
    counts.set(folderID, (counts.get(folderID) ?? 0) + 1);
  }
  for (const sheet of designSheets) {
    const folderID = sheet.folder_id ?? ROOT_FOLDER_ID;
    counts.set(folderID, (counts.get(folderID) ?? 0) + 1);
  }
  return counts;
}

export function directFolderCount(
  folderID: string,
  assetItems: readonly AssetItem[],
  prompts: readonly SavedPrompt[],
  designSheets: readonly DesignSheet[] = [],
): number {
  let count = 0;
  for (const item of assetItems) {
    if ((item.folder_id ?? ROOT_FOLDER_ID) === folderID) count += 1;
  }
  for (const prompt of prompts) {
    if ((prompt.folder_id ?? ROOT_FOLDER_ID) === folderID) count += 1;
  }
  for (const sheet of designSheets) {
    if ((sheet.folder_id ?? ROOT_FOLDER_ID) === folderID) count += 1;
  }
  return count;
}

type ProjectAssetOperation = "add" | "delete";
type ProjectAssetOperationSnapshot = Readonly<Record<string, ProjectAssetOperation>>;

type OperationEntry = {
  operation: ProjectAssetOperation;
  token: number;
};

export interface ProjectAssetOperationGate {
  readonly store: StoreApi<{ readonly snapshot: ProjectAssetOperationSnapshot }>;
  begin: (assetID: string, operation: ProjectAssetOperation) => (() => void) | null;
  operationFor: (assetID: string) => ProjectAssetOperation | null;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ProjectAssetOperationSnapshot;
  clear: () => void;
}

export function createProjectAssetOperationGate(): ProjectAssetOperationGate {
  let nextToken = 0;
  const operations = new Map<string, OperationEntry>();
  const store = createStore<{ readonly snapshot: ProjectAssetOperationSnapshot }>(() => ({
    snapshot: Object.freeze({}),
  }));

  const publish = (): void => {
    const nextSnapshot: ProjectAssetOperationSnapshot = Object.freeze(
      Object.fromEntries(Array.from(operations, ([assetID, entry]) => [assetID, entry.operation])),
    );
    store.setState({ snapshot: nextSnapshot });
  };

  return {
    store,
    begin(assetID: string, operation: ProjectAssetOperation): (() => void) | null {
      if (operations.has(assetID)) return null;
      const token = ++nextToken;
      operations.set(assetID, { operation, token });
      publish();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (operations.get(assetID)?.token === token) {
          operations.delete(assetID);
          publish();
        }
      };
    },
    operationFor(assetID: string): ProjectAssetOperation | null {
      return operations.get(assetID)?.operation ?? null;
    },
    subscribe: (listener: () => void): (() => void) => store.subscribe(() => listener()),
    getSnapshot: (): ProjectAssetOperationSnapshot => store.getState().snapshot,
    clear(): void {
      if (operations.size === 0) return;
      operations.clear();
      publish();
    },
  };
}

interface LibraryViewModel {
  folderByID: Map<string, Folder>;
  selectedFolderID: string;
  childFolders: Folder[];
  breadcrumbs: Folder[];
  visibleAssetItems: AssetItem[];
  visiblePrompts: SavedPrompt[];
  visibleDesignSheets: DesignSheet[];
  itemCount: number;
}

export function deriveLibraryViewModel(
  snapshot: LibrarySnapshot,
  folderFilter: FolderFilter,
  itemFilter: ItemFilter,
  locale: string,
): LibraryViewModel {
  const folderByID = new Map(snapshot.folders.map((folder) => [folder.id, folder]));
  const selectedFolderID = folderByID.has(folderFilter) ? folderFilter : "";
  const childFolders =
    folderFilter === "all"
      ? []
      : snapshot.folders
          .filter((folder) => (folder.parent_id ?? "") === selectedFolderID)
          .sort((left, right) => compareFoldersByName(left, right, locale));
  const breadcrumbs =
    folderFilter === "all" ? [] : folderBreadcrumbChain(snapshot.folders, selectedFolderID);
  const visibleAssetItems =
    folderFilter === "all"
      ? snapshot.asset_items
      : snapshot.asset_items.filter((entry) => (entry.folder_id ?? "") === selectedFolderID);
  const visiblePrompts =
    folderFilter === "all"
      ? snapshot.prompts
      : snapshot.prompts.filter((entry) => (entry.folder_id ?? "") === selectedFolderID);
  const visibleDesignSheets =
    folderFilter === "all"
      ? snapshot.design_sheets
      : snapshot.design_sheets.filter((entry) => (entry.folder_id ?? "") === selectedFolderID);
  const itemCount =
    (itemFilter === "all" || itemFilter === "assets" ? visibleAssetItems.length : 0) +
    (itemFilter === "all" || itemFilter === "prompts" ? visiblePrompts.length : 0) +
    (itemFilter === "all" || itemFilter === "design-sheets" ? visibleDesignSheets.length : 0);

  return {
    folderByID,
    selectedFolderID,
    childFolders,
    breadcrumbs,
    visibleAssetItems,
    visiblePrompts,
    visibleDesignSheets,
    itemCount,
  };
}
