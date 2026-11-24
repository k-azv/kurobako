import type { AssetItem, Folder, SavedPrompt } from "../../mygo";

const ROOT_FOLDER_ID = "";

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
      normalizeOrphansToRoot && !folderIDs.has(rawParentID)
        ? ROOT_FOLDER_ID
        : rawParentID;
    const siblings = children.get(parentID);
    if (siblings) siblings.push(folder);
    else children.set(parentID, [folder]);
  }
  for (const siblings of children.values()) {
    siblings.sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
  }
  return children;
}

export function flattenFolders(
  folders: readonly Folder[],
): { folder: Folder; depth: number }[] {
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

export function folderBreadcrumbChain(
  folders: readonly Folder[],
  folderID: string,
): Folder[] {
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

export function folderBreadcrumbPath(
  folders: readonly Folder[],
  folderID: string,
): string {
  const chain = folderBreadcrumbChain(folders, folderID);
  if (!chain.length) return "根目录";
  return chain.map((folder) => folder.name).join(" / ");
}

export function collectAncestorFolderIDs(
  folders: readonly Folder[],
  folderID: string,
): Set<string> {
  const ancestors = new Set<string>();
  if (!folderID || folderID === "all") return ancestors;
  const byID = new Map(folders.map((folder) => [folder.id, folder]));
  const visited = new Set<string>([folderID]);
  let current = byID.get(folderID)?.parent_id ?? "";
  while (current && byID.has(current) && !visited.has(current)) {
    visited.add(current);
    ancestors.add(current);
    current = byID.get(current)?.parent_id ?? "";
  }
  return ancestors;
}

export function descendantFolderIDs(
  folders: readonly Folder[],
  folderID: string,
): Set<string> {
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

export function directFolderCount(
  folderID: string,
  assetItems: readonly AssetItem[],
  prompts: readonly SavedPrompt[],
): number {
  let count = 0;
  for (const item of assetItems) {
    if ((item.folder_id ?? ROOT_FOLDER_ID) === folderID) count += 1;
  }
  for (const prompt of prompts) {
    if ((prompt.folder_id ?? ROOT_FOLDER_ID) === folderID) count += 1;
  }
  return count;
}
