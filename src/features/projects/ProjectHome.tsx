import type { Dispatch, SetStateAction } from "react";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderOpen, Layers3, LoaderCircle, Pencil, Search } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  MenuItem,
  menuPointAnchor,
  menuRectAnchor,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import { api, type Project } from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { enterKeyboardFocusModality } from "@/lib/focusModality";
import { renderProjectHeader, renderProjectCreateDialog } from "./projectHomeToolbar";

type RenameDraft = {
  id: string;
  value: string;
};

type ProjectCardMenuState = {
  projectID: string;
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
};

export interface ProjectHomeProps {
  searchQuery?: string;
  onSearchQueryChange?: (value: string) => void;
  onOpenProject?: (project: Project) => void;
}

export function ProjectHome(props: ProjectHomeProps = {}): React.JSX.Element {
  return (
    <EnsureQueryClientProvider>
      <ProjectHomeContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function ProjectHomeContent({
  searchQuery: controlledSearchQuery,
  onSearchQueryChange,
  onOpenProject,
}: ProjectHomeProps): React.JSX.Element {
  const home = useProjects(onOpenProject);
  const [uncontrolledSearchQuery, setUncontrolledSearchQuery] = useState("");
  const searchQuery = controlledSearchQuery ?? uncontrolledSearchQuery;
  const setSearchQuery = onSearchQueryChange ?? setUncontrolledSearchQuery;
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const visibleProjects = useMemo(
    () => filterProjects(home.projects, searchQuery),
    [home.projects, searchQuery],
  );
  const clearSearch = useCallback(() => {
    setSearchQuery("");
    searchInputRef.current?.focus({ preventScroll: true });
  }, [setSearchQuery]);
  const cards = useProjectCardActions({
    updateProjectInCache: home.updateProjectInCache,
    setError: home.setError,
    open: home.open,
    setCardMenu: home.setCardMenu,
    searchQuery,
    focusSearch: () => {
      requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }));
    },
  });
  const { projects, cardMenu, createOpen, error } = home;

  const menuProject = cardMenu
    ? projects.find((project) => project.id === cardMenu.projectID)
    : undefined;

  return (
    <main className="project-home">
      {renderProjectHeader({
        beginCreate: home.beginCreate,
        searchQuery,
        setSearchQuery,
        clearSearch,
        searchInputRef,
      })}

      {error && !createOpen ? <p className="inline-error">{error}</p> : null}

      <section className="project-grid" data-testid="project-list" aria-label="项目列表">
        {home.loading ? (
          <div className="project-loading">
            <LoaderCircle className="spin" size={18} />
            正在读取项目
          </div>
        ) : null}

        {!home.loading && home.hasLoadedProjects && projects.length === 0 ? (
          <div className="project-empty">
            <Layers3 size={26} strokeWidth={1.4} />
            <p>还没有项目</p>
            <Button type="button" variant="secondary" size="md" onClick={home.beginCreate}>
              新建项目
            </Button>
          </div>
        ) : null}

        {!home.loading &&
        projects.length > 0 &&
        visibleProjects.length === 0 &&
        searchQuery.trim() ? (
          <div
            className="project-empty project-filter-empty"
            data-testid="project-filter-empty"
            role="status"
          >
            <Search size={26} strokeWidth={1.4} />
            <p>没有匹配的项目</p>
            <Button type="button" variant="secondary" size="md" onClick={clearSearch}>
              清空搜索
            </Button>
          </div>
        ) : null}

        {visibleProjects.map((project) => (
          <ProjectCard
            key={project.id}
            project={project}
            opening={home.openingID === project.id}
            cards={cards}
          />
        ))}
      </section>

      {cardMenu && menuProject ? (
        <ProjectCardMenu
          menu={cardMenu}
          project={menuProject}
          onClose={() => home.setCardMenu(null)}
          onOpen={(projectID) => {
            void home.open(projectID);
          }}
          onRename={cards.beginRename}
        />
      ) : null}

      {renderProjectCreateDialog(home)}
    </main>
  );
}

interface ProjectCardProps {
  project: Project;
  opening: boolean;
  cards: ReturnType<typeof useProjectCardActions>;
}

function ProjectCard({ project, opening, cards }: ProjectCardProps): ReactElement {
  const renaming = cards.renameDraft?.id === project.id;
  return (
    <article
      className="project-card"
      data-testid={`project-card-${project.id}`}
      aria-busy={opening}
      onContextMenu={(event) => cards.openCardContextMenu(event, project)}
    >
      <button
        className="project-card-open"
        data-testid={`open-project-${project.id}`}
        type="button"
        aria-label={`打开项目 ${project.name}`}
        title={project.name}
        onClick={() => cards.openCard(project)}
        onKeyDown={(event) => cards.openCardMenuWithKeyboard(event, project)}
      />

      <ProjectCover project={project} />

      <div className="project-card-body">
        <div className="project-card-title-row">
          {renaming ? (
            <input
              ref={cards.renameInputRef}
              className="project-card-rename-input"
              data-testid={`rename-project-input-${project.id}`}
              value={cards.renameDraft?.value ?? ""}
              maxLength={120}
              autoFocus
              aria-label={`项目名称 ${project.name}`}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) =>
                cards.setRenameDraft({
                  id: project.id,
                  value: event.target.value,
                })
              }
              onBlur={(event) => {
                const restoreFocus = cards.renameRestoreFocus.current;
                cards.renameRestoreFocus.current = false;
                void cards.commitRename(project, event.currentTarget.value, restoreFocus);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                  event.preventDefault();
                  enterKeyboardFocusModality();
                  cards.renameRestoreFocus.current = true;
                  event.currentTarget.blur();
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  cards.cancelRename();
                }
              }}
            />
          ) : (
            <span className="project-card-title" title={project.name}>
              {project.name}
            </span>
          )}
          {renaming ? null : (
            <button
              className="project-card-rename"
              data-testid={`rename-project-${project.id}`}
              type="button"
              aria-label={`重命名项目 ${project.name}`}
              title="重命名项目"
              onClick={() => cards.beginRename(project)}
            >
              <Pencil size={12} />
            </button>
          )}
        </div>
        <div className="project-card-meta">
          {project.node_count} 节点 · {project.asset_count} 素材
        </div>
      </div>

      {opening ? (
        <span className="project-card-loading" aria-hidden="true">
          <LoaderCircle className="spin" size={18} />
        </span>
      ) : null}
    </article>
  );
}

interface ProjectCardMenuProps {
  menu: ProjectCardMenuState;
  project: Project;
  onClose: () => void;
  onOpen: (projectID: string) => void;
  onRename: (project: Project) => void;
}

function ProjectCardMenu({
  menu,
  project,
  onClose,
  onOpen,
  onRename,
}: ProjectCardMenuProps): ReactElement {
  const focusReturn = useMenuFocusReturn({
    menuKey: menu,
    returnFocus: menu.returnFocus,
  });

  const runAction = (action: () => void) => {
    focusReturn.handoff();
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
      finalFocus={focusReturn.finalFocus}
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

function ProjectCover({ project }: { project: Project }): ReactElement {
  if (!project.cover_media_url) {
    return <div className="project-card-cover project-card-cover-placeholder" aria-hidden="true" />;
  }
  if (project.cover_media_kind === "video") {
    return (
      <video
        className="project-card-cover"
        src={project.cover_media_url}
        muted
        playsInline
        preload="metadata"
        aria-hidden="true"
      />
    );
  }
  return (
    <img
      className="project-card-cover"
      src={project.cover_media_url}
      alt=""
      decoding="async"
      loading="lazy"
    />
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "操作失败，请重试";
}

function restoreCardFocus(target: HTMLElement | null): void {
  requestAnimationFrame(() => {
    if (target?.isConnected) {
      target.focus({ preventScroll: true });
    }
  });
}

interface UseProjectCardActionsOptions {
  updateProjectInCache: (renamed: Project) => void;
  setError: (message: string) => void;
  open: (id: string) => Promise<void>;
  setCardMenu: Dispatch<SetStateAction<ProjectCardMenuState | null>>;
  searchQuery: string;
  focusSearch: () => void;
}

function useProjectCardActions({
  updateProjectInCache,
  setError,
  open,
  setCardMenu,
  searchQuery,
  focusSearch,
}: UseProjectCardActionsOptions) {
  const [renameDraft, setRenameDraft] = useState<RenameDraft | null>(null);
  const renameCancelled = useRef(false);
  const renameRestoreFocus = useRef(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const beginRename = (project: Project) => {
    renameCancelled.current = false;
    renameRestoreFocus.current = false;
    setRenameDraft({ id: project.id, value: project.name });
  };

  const commitRename = async (project: Project, nextName: string, restoreFocus: boolean) => {
    const openButton = cardOpenButton(renameInputRef.current);
    if (renameCancelled.current) {
      renameCancelled.current = false;
      setRenameDraft(null);
      return;
    }
    const trimmed = nextName.trim();
    if (!trimmed || trimmed === project.name) {
      setRenameDraft(null);
      if (restoreFocus) restoreCardFocus(openButton);
      return;
    }
    try {
      const renamed = await api.projects.renameProject(project.id, trimmed);
      updateProjectInCache(renamed);
      setError("");
      if (searchQuery.trim() && !projectMatchesSearch(renamed.name, searchQuery)) {
        focusSearch();
      } else if (restoreFocus) {
        restoreCardFocus(openButton);
      }
    } catch (cause) {
      setError(errorMessage(cause));
      requestAnimationFrame(() => {
        renameInputRef.current?.focus({ preventScroll: true });
      });
      return;
    }
    setRenameDraft(null);
  };

  const cancelRename = () => {
    const openButton = cardOpenButton(renameInputRef.current);
    renameCancelled.current = true;
    setRenameDraft(null);
    restoreCardFocus(openButton);
  };

  const openCard = (project: Project) => {
    void open(project.id);
  };

  const openCardContextMenu = (event: MouseEvent<HTMLElement>, project: Project) => {
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    setCardMenu({
      projectID: project.id,
      anchor: menuPointAnchor(event.clientX, event.clientY),
      returnFocus: event.currentTarget.querySelector<HTMLElement>(".project-card-open"),
    });
  };

  const openCardMenuWithKeyboard = (event: KeyboardEvent<HTMLButtonElement>, project: Project) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    if (shouldPreserveNativeContextMenuForKeyboard(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    setCardMenu({
      projectID: project.id,
      anchor: menuRectAnchor(event.currentTarget.getBoundingClientRect()),
      returnFocus: event.currentTarget,
    });
  };

  return {
    renameDraft,
    setRenameDraft,
    renameRestoreFocus,
    renameInputRef,
    openCard,
    openCardContextMenu,
    openCardMenuWithKeyboard,
    commitRename,
    cancelRename,
    beginRename,
  };
}

function cardOpenButton(input: HTMLInputElement | null): HTMLElement | null {
  return input?.closest(".project-card")?.querySelector<HTMLElement>(".project-card-open") ?? null;
}

function filterProjects(projects: Project[], query: string): Project[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return projects;
  return projects.filter((project) => projectMatchesSearch(project.name, normalized));
}

function projectMatchesSearch(name: string, query: string): boolean {
  return name.toLowerCase().includes(query.trim().toLowerCase());
}

function useProjects(onOpenProject?: (project: Project) => void) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [openingID, setOpeningID] = useState<string | null>(null);
  const [cardMenu, setCardMenu] = useState<ProjectCardMenuState | null>(null);
  const [actionError, setActionError] = useState("");

  const projectsQuery = useQuery({
    queryKey: queryKeys.projects.list(),
    queryFn: () => api.projects.listProjects(),
  });

  const projects = projectsQuery.data ?? [];
  const hasLoadedProjects = projectsQuery.isSuccess;
  const loading = projectsQuery.isPending;
  const error = actionError || (projectsQuery.isError ? errorMessage(projectsQuery.error) : "");

  const updateProjectInCache = useCallback(
    (renamed: Project) => {
      // 仅修补已缓存条目的名称，避免迟到重命名响应覆盖事件触发重查后已更新的封面与计数，并重新失效核对权威摘要
      queryClient.setQueryData<Project[]>(queryKeys.projects.list(), (current) =>
        current
          ? current.map((candidate) =>
              candidate.id === renamed.id ? { ...candidate, name: renamed.name } : candidate,
            )
          : [renamed],
      );
      queryClient.setQueryData<Project>(queryKeys.projects.detail(renamed.id), (current) =>
        current ? { ...current, name: renamed.name } : renamed,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.list() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(renamed.id) });
    },
    [queryClient],
  );

  const createProject = async (event: FormEvent) => {
    event.preventDefault();
    const projectName = name.trim();
    if (creating || !projectName) {
      return;
    }
    setCreating(true);
    try {
      const project = await api.projects.createProject(projectName);
      setName("");
      setCreateOpen(false);
      setActionError("");
      queryClient.setQueryData<Project>(queryKeys.projects.detail(project.id), project);
      queryClient.setQueryData<Project[]>(queryKeys.projects.list(), (current) =>
        current ? [project, ...current.filter((item) => item.id !== project.id)] : [project],
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.list() });
      onOpenProject?.(project);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setCreating(false);
    }
  };

  const open = async (id: string) => {
    if (openingID !== null) {
      return;
    }
    setOpeningID(id);
    try {
      const project = await api.projects.getProject(id);
      queryClient.setQueryData<Project>(queryKeys.projects.detail(project.id), project);
      setCardMenu(null);
      setActionError("");
      onOpenProject?.(project);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setOpeningID(null);
    }
  };

  function beginCreate() {
    setName("");
    setActionError("");
    setCreateOpen(true);
  }

  return {
    projects,
    hasLoadedProjects,
    updateProjectInCache,
    name,
    setName,
    loading,
    creating,
    createOpen,
    setCreateOpen,
    openingID,
    cardMenu,
    setCardMenu,
    error,
    setError: setActionError,
    open,
    createProject,
    beginCreate,
  };
}
