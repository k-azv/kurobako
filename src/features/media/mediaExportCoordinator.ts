import { useMemo, useSyncExternalStore } from "react";
import { api, formatApiError } from "@/api/client";

type MediaExportSource =
  | { readonly kind: "asset"; readonly id: string }
  | { readonly kind: "blob"; readonly id: string };

export interface MediaExportRequest {
  readonly source: MediaExportSource;
  readonly suggestedName: string;
  readonly restoreFocus: () => void;
}

interface MediaExportReceipt {
  readonly source: MediaExportSource;
  readonly fileName: string;
  readonly path: string;
}

export type MediaExportSnapshot =
  | { readonly status: "idle" }
  | {
      readonly status: "choosing";
      readonly source: MediaExportSource;
      readonly fileName: string;
    }
  | {
      readonly status: "writing";
      readonly source: MediaExportSource;
      readonly fileName: string;
      readonly path: string;
    }
  | { readonly status: "saved"; readonly receipt: MediaExportReceipt }
  | {
      readonly status: "failed";
      readonly message: string;
      readonly source?: MediaExportSource;
      readonly fileName?: string;
      readonly path?: string;
    };

export type MediaExportOutcome = "busy" | "cancelled" | "saved" | "failed";

export interface MediaExportCoordinatorDependencies {
  chooseExportPath: (suggestedName: string) => Promise<string>;
  exportAsset: (assetID: string, targetPath: string) => Promise<void>;
  exportBlob: (blobID: string, targetPath: string) => Promise<void>;
  formatError: (cause: unknown) => string;
}

export class MediaExportCoordinator {
  private readonly dependencies: MediaExportCoordinatorDependencies;
  private readonly listeners = new Set<() => void>();
  private inFlight = false;
  private snapshot: MediaExportSnapshot = { status: "idle" };

  constructor(dependencies: MediaExportCoordinatorDependencies) {
    this.dependencies = dependencies;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): MediaExportSnapshot => this.snapshot;

  isBusy(): boolean {
    return this.inFlight;
  }

  async start(request: MediaExportRequest): Promise<MediaExportOutcome> {
    if (this.inFlight) return "busy";
    if (!request.source.id) {
      this.fail("媒体内容尚未就绪", request.suggestedName);
      return "failed";
    }

    this.inFlight = true;
    const source = { ...request.source };
    const initialFileName = request.suggestedName || "media.bin";
    this.publish({ status: "choosing", source, fileName: initialFileName });

    let target: string;
    try {
      target = await this.dependencies.chooseExportPath(initialFileName);
    } catch (cause) {
      safeRestoreFocus(request.restoreFocus);
      this.publish({
        status: "failed",
        message: this.dependencies.formatError(cause),
        fileName: initialFileName,
        source,
      });
      this.inFlight = false;
      return "failed";
    }

    safeRestoreFocus(request.restoreFocus);
    if (!target) {
      this.inFlight = false;
      this.publish({ status: "idle" });
      return "cancelled";
    }

    const fileName = baseName(target) || initialFileName;
    this.publish({ status: "writing", source, fileName, path: target });
    try {
      if (source.kind === "asset") {
        await this.dependencies.exportAsset(source.id, target);
      } else {
        await this.dependencies.exportBlob(source.id, target);
      }
      this.publish({ status: "saved", receipt: { source, fileName, path: target } });
      return "saved";
    } catch (cause) {
      this.publish({
        status: "failed",
        message: this.dependencies.formatError(cause),
        fileName,
        source,
        path: target,
      });
      return "failed";
    } finally {
      this.inFlight = false;
    }
  }

  fail(message: string, fileName?: string): void {
    if (this.inFlight) return;
    this.publish({
      status: "failed",
      message,
      ...(fileName ? { fileName } : {}),
    });
  }

  private publish(snapshot: MediaExportSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }
}

function safeRestoreFocus(restoreFocus: () => void): void {
  try {
    restoreFocus();
  } catch {
    // 焦点恢复失败不影响文件导出结果
  }
}

function baseName(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  return normalized.split(/[\\/]/).pop() ?? "";
}

interface MediaExportHandle {
  coordinator: MediaExportCoordinator;
  state: MediaExportSnapshot;
}

export function useMediaExport(): MediaExportHandle {
  const coordinator = useMemo(
    () =>
      new MediaExportCoordinator({
        chooseExportPath: api.mediaFiles.chooseExportPath,
        exportAsset: api.assets.exportAssetToFile,
        exportBlob: api.assets.exportBlobToFile,
        formatError: (cause) => formatApiError(cause, "library", "另存为失败，请重试"),
      }),
    [],
  );
  const state = useSyncExternalStore(coordinator.subscribe, coordinator.getSnapshot);
  return { coordinator, state };
}
