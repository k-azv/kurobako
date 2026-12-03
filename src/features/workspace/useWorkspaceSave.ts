import { WorkspaceSaveCoordinator, type WorkspaceSaveStatus } from "./workspaceSaveCoordinator";
import { Projects, type Project, type Viewport } from "@/mygo";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

declare global {
  interface Window {
    kurobakoFlushPending?: () => Promise<void>;
  }
}

interface UseWorkspaceSaveOptions {
  project: Project;
  onBack: () => void;
}

interface WorkspaceSaveState {
  saveCoordinator: WorkspaceSaveCoordinator;
  name: string;
  viewport: Viewport;
  status: WorkspaceSaveStatus;
  saveError: string;
  leaving: boolean;
  registerCanvasFlush: (flush: () => Promise<void>) => void;
  registerViewportSync: (fn: (next: Viewport) => void) => void;
}

function formatSaveError(error: unknown): string {
  return error instanceof Error ? error.message : "保存失败，请重试";
}

export function useWorkspaceSave({ project, onBack }: UseWorkspaceSaveOptions): WorkspaceSaveState {
  const canvasFlush = useRef<() => Promise<void>>(async () => {});
  const onBackRef = useRef(onBack);
  const applyViewportRef = useRef<((next: Viewport) => void) | null>(null);
  onBackRef.current = onBack;
  const saveCoordinator = useMemo(
    () =>
      new WorkspaceSaveCoordinator({
        projectID: project.id,
        initialName: project.name,
        initialViewport: project.viewport,
        renameProject: Projects.renameProject,
        updateViewport: Projects.updateViewport,
        flushCanvas: () => canvasFlush.current(),
        onBack: () => onBackRef.current(),
        onExternalViewport: (next) => applyViewportRef.current?.(next),
        formatError: formatSaveError,
      }),
    [project.id],
  );
  const { name, viewport, status, saveError, leaving } = useSyncExternalStore(
    saveCoordinator.subscribe,
    saveCoordinator.getSnapshot,
  );

  useEffect(() => {
    window.kurobakoFlushPending = () => saveCoordinator.flushForQuit();
    return () => {
      delete window.kurobakoFlushPending;
      saveCoordinator.dispose();
    };
  }, [saveCoordinator]);

  const registerCanvasFlush = useCallback((flush: () => Promise<void>) => {
    canvasFlush.current = flush;
  }, []);
  const registerViewportSync = useCallback((fn: (next: Viewport) => void) => {
    applyViewportRef.current = fn;
  }, []);
  return {
    saveCoordinator,
    name,
    viewport,
    status,
    saveError,
    leaving,
    registerCanvasFlush,
    registerViewportSync,
  };
}
