import { useEffect } from "react";
import { MotionConfig } from "motion/react";
import { ensureMediaOrigin } from "@/features/media/mediaOrigin";
import { hasDraggedFiles } from "@/features/media/mediaAssets";
import { installDesktopContextMenuFallback } from "@/lib/desktopContextMenu";
import { installFocusModalityTracking } from "@/lib/focusModality";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import { ProjectHome } from "@/features/projects/ProjectHome";

export function App(): React.JSX.Element {
  useEffect(() => {
    void ensureMediaOrigin().catch(() => {});
  }, []);

  useEffect(() => installDesktopContextMenuFallback(), []);

  useEffect(() => installFocusModalityTracking(), []);

  useEffect(() => {
    const preventNavigation = (event: DragEvent) => {
      if (hasDraggedFiles(event.dataTransfer)) {
        event.preventDefault();
      }
    };
    window.addEventListener("dragenter", preventNavigation, true);
    window.addEventListener("dragover", preventNavigation, true);
    window.addEventListener("drop", preventNavigation, true);
    return () => {
      window.removeEventListener("dragenter", preventNavigation, true);
      window.removeEventListener("dragover", preventNavigation, true);
      window.removeEventListener("drop", preventNavigation, true);
    };
  }, []);

  return (
    <MotionConfig reducedMotion="user">
      <ProviderManagerProvider>
        <ProjectHome />
      </ProviderManagerProvider>
    </MotionConfig>
  );
}
