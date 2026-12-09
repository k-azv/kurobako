import { useMemo, useSyncExternalStore } from "react";
import { api, formatApiError } from "@/api/client";
import { MediaExportCoordinator, type MediaExportSnapshot } from "./mediaExportCoordinator";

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
