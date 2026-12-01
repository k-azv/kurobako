import { useEffect, useRef } from "react";
import { FolderOpen, Pencil } from "@/components/ui/icons";
import { ContextMenu, MenuItem, type MenuAnchor } from "@/components/ui/menu";
import type { Project } from "@/mygo";

export type ProjectCardMenuState = {
  projectID: string;
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
};

type ProjectCardMenuProps = {
  menu: ProjectCardMenuState;
  project: Project;
  onClose: () => void;
  onOpen: (projectID: string) => void;
  onRename: (project: Project) => void;
};

export function ProjectCardMenu({
  menu,
  project,
  onClose,
  onOpen,
  onRename,
}: ProjectCardMenuProps) {
  const suppressFocusReturn = useRef(false);

  useEffect(() => {
    suppressFocusReturn.current = false;
  }, [menu]);

  const runAction = (action: () => void) => {
    suppressFocusReturn.current = true;
    action();
  };

  return (
    <ContextMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      anchor={menu.anchor}
      align="start"
      side="bottom"
      sideOffset={8}
      finalFocus={() => (suppressFocusReturn.current ? false : (menu.returnFocus ?? true))}
      testID="project-card-menu"
      ariaLabel={`项目 ${project.name} 菜单`}
    >
      <MenuItem
        testID="project-context-open"
        icon={<FolderOpen size={15} />}
        onClick={() => runAction(() => onOpen(project.id))}
      >
        打开
      </MenuItem>
      <MenuItem
        testID="project-context-rename"
        icon={<Pencil size={15} />}
        onClick={() => runAction(() => onRename(project))}
      >
        重命名
      </MenuItem>
    </ContextMenu>
  );
}
