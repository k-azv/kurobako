import type { Project } from "@/api/client";

export type ProjectSortMode = "updated" | "created" | "name";

export const PROJECT_SORT_MODES: readonly ProjectSortMode[] = ["updated", "created", "name"];

const SORT_MODE_STORAGE_KEY = "kurobako.projectSortMode";

function isProjectSortMode(value: string | null): value is ProjectSortMode {
  return value === "updated" || value === "created" || value === "name";
}

export function loadProjectSortMode(): ProjectSortMode {
  try {
    const stored = globalThis.localStorage?.getItem(SORT_MODE_STORAGE_KEY);
    return isProjectSortMode(stored) ? stored : "updated";
  } catch {
    // 存储不可用或读取受限时退回默认排序
    return "updated";
  }
}

export function saveProjectSortMode(mode: ProjectSortMode): void {
  try {
    globalThis.localStorage?.setItem(SORT_MODE_STORAGE_KEY, mode);
  } catch {
    // 写入失败时排序选择仅保留在当前会话
  }
}

export interface ProjectSections {
  pinned: Project[];
  unpinned: Project[];
  totalVisible: number;
}

export function isProjectPinned(project: Project): boolean {
  return typeof project.pinned_at === "number" && project.pinned_at > 0;
}

function filterProjects(projects: readonly Project[], query: string): Project[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...projects];
  return projects.filter((project) => project.name.toLowerCase().includes(normalized));
}

export function projectMatchesSearch(name: string, query: string): boolean {
  return name.toLowerCase().includes(query.trim().toLowerCase());
}

function compareProjectIDs(left: Project, right: Project): number {
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function sortProjects(
  projects: readonly Project[],
  sortMode: ProjectSortMode,
  locale: string,
): Project[] {
  const collator =
    sortMode === "name" ? new Intl.Collator(locale, { numeric: true, sensitivity: "base" }) : null;
  return [...projects].sort((left, right) => {
    if (collator) {
      const nameOrder = collator.compare(left.name, right.name);
      return nameOrder !== 0 ? nameOrder : compareProjectIDs(left, right);
    }
    const leftTime = sortMode === "updated" ? left.updated_at : left.created_at;
    const rightTime = sortMode === "updated" ? right.updated_at : right.created_at;
    if (leftTime !== rightTime) return rightTime - leftTime;
    return compareProjectIDs(left, right);
  });
}

export function deriveProjectSections(
  projects: readonly Project[],
  searchQuery: string,
  sortMode: ProjectSortMode,
  locale: string,
): ProjectSections {
  const filtered = filterProjects(projects, searchQuery);
  const pinned: Project[] = [];
  const unpinned: Project[] = [];
  for (const project of filtered) {
    if (isProjectPinned(project)) {
      pinned.push(project);
    } else {
      unpinned.push(project);
    }
  }
  const sortedPinned = sortProjects(pinned, sortMode, locale);
  const sortedUnpinned = sortProjects(unpinned, sortMode, locale);
  return {
    pinned: sortedPinned,
    unpinned: sortedUnpinned,
    totalVisible: sortedPinned.length + sortedUnpinned.length,
  };
}
