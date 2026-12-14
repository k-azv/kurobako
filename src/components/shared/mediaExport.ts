import { useMemo } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { api, formatApiError } from "@/api/client";
import { activeMessages } from "@/lib/i18n";

type MediaExportSource =
  | { readonly kind: "asset"; readonly id: string }
  | { readonly kind: "blob"; readonly id: string };

interface MediaExportRequest {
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

type MediaExportOutcome = "busy" | "cancelled" | "saved" | "failed";

export interface MediaExportDependencies {
  chooseExportPath: (suggestedName: string) => Promise<string>;
  exportAsset: (assetID: string, targetPath: string) => Promise<void>;
  exportBlob: (blobID: string, targetPath: string) => Promise<void>;
  formatError: (cause: unknown) => string;
}

export interface MediaExportController {
  readonly store: StoreApi<{ readonly snapshot: MediaExportSnapshot }>;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => MediaExportSnapshot;
  isBusy: () => boolean;
  start: (request: MediaExportRequest) => Promise<MediaExportOutcome>;
  fail: (message: string, fileName?: string) => void;
}

export function createMediaExportController(
  dependencies: MediaExportDependencies,
): MediaExportController {
  const store = createStore<{ readonly snapshot: MediaExportSnapshot }>(() => ({
    snapshot: { status: "idle" },
  }));
  let inFlight = false;

  const publish = (snapshot: MediaExportSnapshot): void => {
    store.setState({ snapshot });
  };

  const fail = (message: string, fileName?: string): void => {
    if (inFlight) return;
    publish({
      status: "failed",
      message,
      ...(fileName ? { fileName } : {}),
    });
  };

  const start = async (request: MediaExportRequest): Promise<MediaExportOutcome> => {
    if (inFlight) return "busy";
    if (!request.source.id) {
      fail(activeMessages().sharedMediaExportNotReady(), request.suggestedName);
      return "failed";
    }

    inFlight = true;
    const source = { ...request.source };
    const initialFileName = request.suggestedName || "media.bin";
    publish({ status: "choosing", source, fileName: initialFileName });

    let target: string;
    try {
      target = await dependencies.chooseExportPath(initialFileName);
    } catch (cause) {
      safeRestoreFocus(request.restoreFocus);
      publish({
        status: "failed",
        message: dependencies.formatError(cause),
        fileName: initialFileName,
        source,
      });
      inFlight = false;
      return "failed";
    }

    safeRestoreFocus(request.restoreFocus);
    if (!target) {
      inFlight = false;
      publish({ status: "idle" });
      return "cancelled";
    }

    const fileName = baseName(target) || initialFileName;
    publish({ status: "writing", source, fileName, path: target });
    try {
      if (source.kind === "asset") {
        await dependencies.exportAsset(source.id, target);
      } else {
        await dependencies.exportBlob(source.id, target);
      }
      publish({ status: "saved", receipt: { source, fileName, path: target } });
      return "saved";
    } catch (cause) {
      publish({
        status: "failed",
        message: dependencies.formatError(cause),
        fileName,
        source,
        path: target,
      });
      return "failed";
    } finally {
      inFlight = false;
    }
  };

  return {
    store,
    subscribe: (listener) => store.subscribe(() => listener()),
    getSnapshot: () => store.getState().snapshot,
    isBusy: () => inFlight,
    start,
    fail,
  };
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
  controller: MediaExportController;
  state: MediaExportSnapshot;
}

export function useMediaExport(): MediaExportHandle {
  const controller = useMemo(
    () =>
      createMediaExportController({
        chooseExportPath: api.mediaFiles.chooseExportPath,
        exportAsset: api.assets.exportAssetToFile,
        exportBlob: api.assets.exportBlobToFile,
        formatError: (cause) =>
          formatApiError(cause, "library", activeMessages().sharedMediaExportFailedRetry()),
      }),
    [],
  );
  const state = useStore(controller.store, (entry) => entry.snapshot);
  return { controller, state };
}
