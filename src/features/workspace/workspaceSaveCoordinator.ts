import type { Change, Viewport } from "@/mygo";

export type WorkspaceSaveStatus = "pending" | "saved" | "error";

export interface WorkspaceSaveSnapshot {
  readonly name: string;
  readonly viewport: Viewport;
  readonly status: WorkspaceSaveStatus;
  readonly saveError: string;
  readonly leaving: boolean;
}

export interface ExternalProjectSnapshot {
  readonly name: string;
  readonly viewport: Viewport;
}

export interface WorkspaceSaveCoordinatorDependencies {
  projectID: string;
  initialName: string;
  initialViewport: Viewport;
  renameProject: (projectID: string, name: string) => Promise<{ name: string }>;
  updateViewport: (projectID: string, viewport: Viewport) => Promise<{ viewport: Viewport }>;
  flushCanvas: () => Promise<void>;
  onBack: () => void;
  onExternalViewport: (viewport: Viewport) => void;
  formatError: (cause: unknown) => string;
  debounceMs?: number;
}

const defaultDebounceMs = 420;
const unsavedProjectMessage = "项目仍有未保存的变更";

/**
 * 工作区项目名称与视口保存协调器
 * 退出门禁严格先等待画布排空，再按名称、视口顺序合并保存项目状态
 * 返回或退出保存失败后保留完整路径失败范围，直到排空与项目保存全部成功
 */
export class WorkspaceSaveCoordinator {
  private readonly dependencies: WorkspaceSaveCoordinatorDependencies;
  private readonly debounceMs: number;
  private readonly listeners = new Set<() => void>();
  private name: string;
  private viewport: Viewport;
  private status: WorkspaceSaveStatus = "saved";
  private saveError = "";
  private leaving = false;
  private persistedName: string;
  private persistedViewport: Viewport;
  private revision = 0;
  private savedRevision = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSave: Promise<boolean> | null = null;
  private rerun = false;
  // 返回或退出保存失败后，项目层写入成功也不能解除完整路径的失败状态
  private fullSaveFailed = false;
  private snapshot: WorkspaceSaveSnapshot;

  constructor(dependencies: WorkspaceSaveCoordinatorDependencies) {
    this.dependencies = dependencies;
    this.debounceMs = dependencies.debounceMs ?? defaultDebounceMs;
    this.name = dependencies.initialName;
    this.viewport = copyViewport(dependencies.initialViewport);
    this.persistedName = dependencies.initialName;
    this.persistedViewport = copyViewport(dependencies.initialViewport);
    this.snapshot = {
      name: this.name,
      viewport: this.viewport,
      status: this.status,
      saveError: this.saveError,
      leaving: this.leaving,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): WorkspaceSaveSnapshot => this.snapshot;

  updateName(nextName: string): void {
    this.name = nextName;
    if (this.status === "error") {
      this.publish();
      return;
    }
    this.markDirty();
  }

  commitName(): void {
    if (this.name !== this.persistedName) {
      void this.flushNow();
    }
  }

  updateViewport(next: Viewport): void {
    if (sameViewport(next, this.viewport)) return;
    this.viewport = { x: next.x, y: next.y, zoom: next.zoom };
    this.revision += 1;
    // 视口平移/缩放期间每帧只更新内部坐标并重置防抖，仅在状态初次切换为 pending 时通知 React
    if (!this.fullSaveFailed && this.status !== "pending") {
      this.status = "pending";
      this.publish();
    }
    this.scheduleSave();
  }

  canSyncExternal(): boolean {
    return !this.activeSave && !this.saveTimer && this.revision === this.savedRevision;
  }

  applyExternalProject(latest: ExternalProjectSnapshot): void {
    // 调用方读取后本地可能已产生新编辑，写回前必须复检
    if (!this.canSyncExternal()) return;
    const viewportChanged = !sameViewport(latest.viewport, this.persistedViewport);
    if (latest.name !== this.persistedName) {
      this.persistedName = latest.name;
      this.name = latest.name;
    }
    this.persistedViewport = copyViewport(latest.viewport);
    this.viewport = copyViewport(latest.viewport);
    this.publish();
    if (viewportChanged) {
      this.dependencies.onExternalViewport(latest.viewport);
    }
  }

  async flushNow(): Promise<boolean> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    while (true) {
      // 并发调用共享同一在途保存，后加入者只标记复检
      if (this.activeSave) {
        this.rerun = true;
      }
      const save = this.activeSave ?? this.saveSnapshot();
      this.activeSave = save;
      const saved = await save;
      if (this.activeSave === save) {
        this.activeSave = null;
      }
      if (!saved) return false;
      if (!this.rerun && this.revision === this.savedRevision) return true;
      this.rerun = false;
    }
  }

  /**
   * HUD 保存重试：返回或退出保存失败时重跑排空与项目保存，其余失败只重试项目层
   * 成功不返回项目列表
   */
  async retrySave(): Promise<void> {
    if (!this.fullSaveFailed) {
      await this.flushNow();
      return;
    }
    try {
      await this.flushBeforeLeaving();
    } catch (cause) {
      this.reportSaveError(cause);
    }
  }

  async flushForQuit(): Promise<void> {
    try {
      const saved = await this.flushBeforeLeaving();
      if (!saved) throw new Error(unsavedProjectMessage);
    } catch (cause) {
      this.reportSaveError(cause);
      throw cause;
    }
  }

  async leaveToProjects(): Promise<void> {
    this.leaving = true;
    this.publish();
    try {
      const saved = await this.flushBeforeLeaving();
      if (saved) this.dependencies.onBack();
    } catch (cause) {
      this.reportSaveError(cause);
    } finally {
      this.leaving = false;
      this.publish();
    }
  }

  dispose(): void {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  private async flushBeforeLeaving(): Promise<boolean> {
    try {
      await this.dependencies.flushCanvas();
    } catch (cause) {
      this.fullSaveFailed = true;
      throw cause;
    }
    const saved = await this.flushNow();
    if (!saved) {
      this.fullSaveFailed = true;
    } else if (this.fullSaveFailed) {
      // 完整路径成功后才解除失败状态
      this.fullSaveFailed = false;
      this.saveError = "";
      this.status = "saved";
      this.publish();
    }
    return saved;
  }

  private reportSaveError(cause: unknown): void {
    this.saveError = this.dependencies.formatError(cause);
    this.status = "error";
    this.publish();
  }

  private markDirty(): void {
    this.revision += 1;
    if (!this.fullSaveFailed) {
      this.status = "pending";
    }
    this.publish();
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flushNow();
    }, this.debounceMs);
  }

  private async saveSnapshot(): Promise<boolean> {
    // 保存期间的新输入通过 revision 与 persisted 差异触发下一轮
    const currentRevision = this.revision;
    const nextName = this.name;
    const nextViewport = this.viewport;
    if (!this.fullSaveFailed) {
      this.status = "pending";
      this.publish();
    }
    try {
      if (nextName !== this.persistedName) {
        const renamed = await this.dependencies.renameProject(
          this.dependencies.projectID,
          nextName,
        );
        this.persistedName = renamed.name;
        if (this.name === nextName) {
          this.name = renamed.name;
          this.publish();
        }
      }
      if (!sameViewport(nextViewport, this.persistedViewport)) {
        const updated = await this.dependencies.updateViewport(
          this.dependencies.projectID,
          nextViewport,
        );
        this.persistedViewport = updated.viewport;
      }
      if (
        this.name !== this.persistedName ||
        !sameViewport(this.viewport, this.persistedViewport)
      ) {
        this.rerun = true;
      }
      this.savedRevision = currentRevision;
      if (this.fullSaveFailed) {
        this.publish();
        return true;
      }
      this.saveError = "";
      this.status = this.revision === currentRevision && !this.rerun ? "saved" : "pending";
      this.publish();
      return true;
    } catch (cause) {
      this.reportSaveError(cause);
      return false;
    }
  }

  private publish(): void {
    const current = this.snapshot;
    if (
      current.name === this.name &&
      sameViewport(current.viewport, this.viewport) &&
      current.status === this.status &&
      current.saveError === this.saveError &&
      current.leaving === this.leaving
    ) {
      return;
    }
    this.snapshot = {
      name: this.name,
      viewport: this.viewport,
      status: this.status,
      saveError: this.saveError,
      leaving: this.leaving,
    };
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }
}

export function sameViewport(first: Viewport, second: Viewport): boolean {
  return (
    Math.abs(first.x - second.x) < 0.001 &&
    Math.abs(first.y - second.y) < 0.001 &&
    Math.abs(first.zoom - second.zoom) < 0.0001
  );
}

export async function syncWorkspaceProjectChange(
  change: Change,
  projectID: string,
  coordinator: Pick<WorkspaceSaveCoordinator, "canSyncExternal" | "applyExternalProject">,
  getProject: (projectID: string) => Promise<ExternalProjectSnapshot>,
): Promise<void> {
  // 请求前后双检 canSyncExternal()，使请求前或请求在途期间产生的本地编辑、防抖定时器与在途保存优先
  if (change.resource !== "project" || change.id !== projectID) return;
  if (!coordinator.canSyncExternal()) return;
  const latest = await getProject(projectID);
  if (!coordinator.canSyncExternal()) return;
  coordinator.applyExternalProject(latest);
}

function copyViewport(viewport: Viewport): Viewport {
  return { x: viewport.x, y: viewport.y, zoom: viewport.zoom };
}
