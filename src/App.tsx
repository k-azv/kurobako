import { useCallback, useEffect, useState } from "react";
import { MotionConfig } from "motion/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Project } from "@/api/client";
import { ProjectHome } from "@/features/projects/ProjectHome";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { Workspace } from "@/features/workspace/Workspace";
import { installDesktopContextMenuFallback } from "@/lib/desktopContextMenu";
import { installFocusModalityTracking } from "@/lib/focusModality";
import { hasDraggedFiles } from "@/lib/mediaAssets";
import { ensureMediaOrigin } from "@/lib/mediaOrigin";

export function App(): React.JSX.Element {
  const [openProject, setOpenProject] = useState<Project | null>(null);
  const [projectSearchQuery, setProjectSearchQuery] = useState("");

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

  const handleReturnToProjects = useCallback(() => {
    setOpenProject(null);
  }, []);

  return (
    <MotionConfig reducedMotion="user">
      <TooltipProvider delay={300} closeDelay={80}>
        <SettingsModalProvider>
          {openProject ? (
            <Workspace key={openProject.id} project={openProject} onBack={handleReturnToProjects} />
          ) : (
            <ProjectHome
              searchQuery={projectSearchQuery}
              onSearchQueryChange={setProjectSearchQuery}
              onOpenProject={setOpenProject}
            />
          )}
        </SettingsModalProvider>
      </TooltipProvider>
    </MotionConfig>
  );
}
