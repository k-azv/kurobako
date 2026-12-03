import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { CanvasSaveCoordinator } from "./canvasSaveCoordinator";
import type { TextEditorHandle } from "./TextEditor";

interface UseCanvasRuntimeRegistrationsOptions {
  registerFlush: (fn: () => Promise<void>) => void;
  textEditorRef: RefObject<TextEditorHandle | null>;
  saveCoordinator: CanvasSaveCoordinator;
}

export function useCanvasRuntimeRegistrations({
  registerFlush,
  textEditorRef,
  saveCoordinator,
}: UseCanvasRuntimeRegistrationsOptions): (flush: (() => void) | null) => void {
  const promptEditorFlush = useRef<(() => void) | null>(null);
  useEffect(() => {
    registerFlush(async () => {
      // 编辑器先提交仍在输入中的内容，保存协调器才能读取最新值
      promptEditorFlush.current?.();
      textEditorRef.current?.flushPendingComposition();
      await saveCoordinator.flushPending();
    });
  }, [registerFlush, textEditorRef, saveCoordinator]);
  return useCallback((flush: (() => void) | null) => {
    promptEditorFlush.current = flush;
  }, []);
}
