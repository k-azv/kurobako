import { useMemo, useSyncExternalStore } from "react";
import { Assets, MediaFiles } from "@/mygo";
import { translateLibraryError } from "@/lib/errorMessages";
import { MediaExportCoordinator, type MediaExportSnapshot } from "./mediaExportCoordinator";

interface MediaExportHandle {
  coordinator: MediaExportCoordinator;
  state: MediaExportSnapshot;
}

export function useMediaExport(): MediaExportHandle {
  const coordinator = useMemo(
    () =>
      new MediaExportCoordinator({
        chooseExportPath: MediaFiles.chooseExportPath,
        exportAsset: Assets.exportAssetToFile,
        exportBlob: Assets.exportBlobToFile,
        formatError: (cause) => translateLibraryError(cause, "另存为失败，请重试"),
      }),
    [],
  );
  const state = useSyncExternalStore(coordinator.subscribe, coordinator.getSnapshot);
  return { coordinator, state };
}
