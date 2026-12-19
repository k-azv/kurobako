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
import { InputWell } from "@/components/ui/input-well";
import {
  ContextMenu,
  MenuItem,
  menuPointAnchor,
  menuRectAnchor,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import { cn } from "@/lib/utils";
import { api, formatApiError, type Project } from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { enterKeyboardFocusModality } from "@/lib/focusModality";
import { formatDateTime, formatRelativeTime } from "@/lib/formatters";
import { activeMessages, useLocale } from "@/lib/i18n";
import {
  filterProjects,
  loadProjectSortMode,
  projectMatchesSearch,
  saveProjectSortMode,
  sortProjects,
  type ProjectSortMode,
} from "./projectListModel";
import { renderProjectHeader, renderProjectCreateDialog } from "./projectHomeToolbar";

type RenameDraft = {
  id: string;
  initialValue: string;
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
  const { messages, locale } = useLocale();
  const home = useProjects(onOpenProject);
  const [uncontrolledSearchQuery, setUncontrolledSearchQuery] = useState("");
  const searchQuery = controlledSearchQuery ?? uncontrolledSearchQuery;
  const setSearchQuery = onSearchQueryChange ?? setUncontrolledSearchQuery;
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [sortMode, setSortMode] = useState<ProjectSortMode>(loadProjectSortMode);
  const changeSortMode = useCallback((mode: ProjectSortMode) => {
    setSortMode(mode);
    saveProjectSortMode(mode);
  }, []);
  const visibleProjects = useMemo(
    () => sortProjects(filterProjects(home.projects, searchQuery), sortMode, locale),
    [home.projects, searchQuery, sortMode, locale],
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
    focusSearch: (shouldRestore = () => true) => {
      requestAnimationFrame(() => {
        if (shouldRestore()) {
          searchInputRef.current?.focus({ preventScroll: true });
        }
      });
    },
  });
  const { projects, cardMenu, createOpen, error } = home;

  const menuProject = cardMenu
    ? projects.find((project) => project.id === cardMenu.projectID)
    : undefined;

  return (
    <main className="mx-auto min-h-screen w-[min(1240px,calc(100%-68px))] pt-7 pb-16 max-[760px]:w-[min(calc(100%-28px),620px)] max-[760px]:pt-[18px]">
      {renderProjectHeader({
        beginCreate: home.beginCreate,
        searchQuery,
        setSearchQuery,
        clearSearch,
        searchInputRef,
        sortMode,
        setSortMode: changeSortMode,
        messages,
      })}

      {error && !createOpen ? (
        <p
          data-testid="project-list-error"
          className="mb-4 rounded-sm border border-status-failed-border bg-status-failed-soft px-3 py-2.5 text-xs leading-relaxed text-status-failed"
        >
          {error}
        </p>
      ) : null}

      <section
        className="grid grid-cols-[repeat(auto-fill,minmax(210px,1fr))] content-start gap-3.5"
        data-testid="project-list"
        aria-label={messages.projectsListAriaLabel()}
      >
        {home.loading ? (
          <div className="col-span-full flex min-h-[280px] items-center justify-center gap-3 text-center text-[13px] text-ink-muted">
            <LoaderCircle className="spin" size={18} />
            {messages.projectsLoading()}
          </div>
        ) : null}

        {!home.loading && home.hasLoadedProjects && projects.length === 0 ? (
          <div className="col-span-full grid min-h-[280px] place-items-center content-center gap-3 text-center text-ink-muted">
            <Layers3 size={26} strokeWidth={1.4} />
            <p className="m-0 text-sm font-semibold text-ink-secondary">
              {messages.projectsEmptyTitle()}
            </p>
            <Button type="button" variant="secondary" size="md" onClick={home.beginCreate}>
              {messages.projectsNewProject()}
            </Button>
          </div>
        ) : null}

        {!home.loading &&
        projects.length > 0 &&
        visibleProjects.length === 0 &&
        searchQuery.trim() ? (
          <div
            className="col-span-full grid min-h-[240px] place-items-center content-center gap-3 text-center text-ink-muted"
            data-testid="project-filter-empty"
            role="status"
          >
            <Search size={26} strokeWidth={1.4} />
            <p className="m-0 text-sm font-semibold text-ink-secondary">
              {messages.projectsSearchEmptyTitle()}
            </p>
            <Button type="button" variant="secondary" size="md" onClick={clearSearch}>
              {messages.projectsClearSearch()}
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

      {renderProjectCreateDialog({ ...home, messages })}
    </main>
  );
}

interface ProjectCardProps {
  project: Project;
  opening: boolean;
  cards: ReturnType<typeof useProjectCardActions>;
}

function ProjectCard({ project, opening, cards }: ProjectCardProps): ReactElement {
  const { messages } = useLocale();
  const renaming = cards.renameDraft?.id === project.id;
  const counts = messages.projectsCardMeta(
    messages.projectsNodeCount(project.node_count),
    messages.projectsAssetCount(project.asset_count),
  );
  const updatedTitle = `${messages.projectsCardUpdatedTitle(formatDateTime(project.updated_at))}\n${messages.projectsCardCreatedTitle(formatDateTime(project.created_at))}`;
  return (
    <article
      className="group relative min-w-0 cursor-pointer overflow-hidden rounded-lg bg-elevated text-left shadow-aperture-resting transition-[transform,box-shadow] duration-200 ease-optical hover:-translate-y-0.5 hover:shadow-aperture-focused"
      data-project-card={project.id}
      data-testid={`project-card-${project.id}`}
      aria-busy={opening}
      onContextMenu={(event) => cards.openCardContextMenu(event, project)}
    >
      <button
        className="absolute inset-0 z-[1] cursor-pointer rounded-lg border-0 bg-transparent p-0"
        data-media-focus="inset"
        data-testid={`open-project-${project.id}`}
        type="button"
        aria-label={messages.projectsOpenCardAriaLabel(project.name)}
        title={project.name}
        onClick={() => cards.openCard(project)}
        onKeyDown={(event) => cards.openCardMenuWithKeyboard(event, project)}
      />

      <ProjectCover project={project} />

      <div className="flex flex-col gap-1.5 px-4 pt-4 pb-3.5">
        <div className="flex min-h-[18px] min-w-0 items-center gap-1.5">
          {renaming ? (
            <InputWell
              ref={cards.renameInputRef}
              radius="xs"
              size="sm"
              className="relative z-[2] h-6 flex-1 border-border-strong px-[7px] text-[13px] font-semibold focus-within:border-border-emphasis"
              data-testid={`rename-project-input-${project.id}`}
              value={cards.renameDraft?.value ?? ""}
              maxLength={120}
              autoFocus
              aria-label={messages.projectsRenameInputAriaLabel(project.name)}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) =>
                cards.setRenameDraft((current) =>
                  current && current.id === project.id
                    ? { ...current, value: event.target.value }
                    : { id: project.id, initialValue: project.name, value: event.target.value },
                )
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
            <span
              className="min-w-0 flex-1 truncate text-[13px] leading-[1.35] font-semibold text-ink-primary"
              data-testid="project-card-title"
              title={project.name}
            >
              {project.name}
            </span>
          )}
          {renaming ? null : (
            <button
              className="relative z-[2] grid size-[18px] flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted opacity-65 transition-[background-color,color,opacity] duration-150 ease-optical group-hover:opacity-100 hover:bg-interactive-hover hover:text-ink-primary focus:opacity-100"
              data-testid={`rename-project-${project.id}`}
              type="button"
              aria-label={messages.projectsRenameButtonAriaLabel(project.name)}
              title={messages.projectsRenameButtonTitle()}
              onClick={() => cards.beginRename(project)}
            >
              <Pencil size={12} />
            </button>
          )}
        </div>
        <div className="flex flex-col gap-0.5" data-testid="project-card-meta">
          <div
            className="truncate font-mono text-[11px] leading-[1.35] text-ink-muted tabular-nums"
            data-testid="project-card-counts"
          >
            {counts}
          </div>
          <div
            className="truncate text-[11px] leading-[1.35] text-ink-muted"
            data-testid="project-card-updated"
            title={updatedTitle}
          >
            {messages.projectsCardUpdatedAt(formatRelativeTime(project.updated_at))}
          </div>
        </div>
      </div>

      {opening ? (
        <span
          className="absolute inset-0 z-[3] grid place-items-center bg-canvas/40 text-ink-primary"
          style={{ backdropFilter: "blur(var(--blur-subtle))" }}
          aria-hidden="true"
        >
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
  const { messages } = useLocale();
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
      ariaLabel={messages.projectsCardMenuAriaLabel(project.name)}
    >
      <MenuItem
        testID="project-context-open"
        icon={<FolderOpen size={15} />}
        onClick={() => runAction(() => onOpen(project.id))}
      >
        {messages.sharedActionOpen()}
      </MenuItem>
      <MenuItem
        testID="project-context-rename"
        icon={<Pencil size={15} />}
        onClick={() => runAction(() => onRename(project))}
      >
        {messages.sharedActionRename()}
      </MenuItem>
    </ContextMenu>
  );
}

type CoverStage = "thumbnail" | "media" | "placeholder";

function initialCoverStage(project: Project): CoverStage {
  if (project.cover_thumbnail_url) return "thumbnail";
  if (project.cover_media_url) return "media";
  return "placeholder";
}

function ProjectCover({ project }: { project: Project }): ReactElement {
  const coverKey = `${project.cover_thumbnail_url ?? ""}|${project.cover_media_url}|${project.cover_media_kind ?? ""}`;
  return <ProjectCoverContent key={coverKey} project={project} />;
}

function ProjectCoverContent({ project }: { project: Project }): ReactElement {
  const [stage, setStage] = useState<CoverStage>(() => initialCoverStage(project));
  const baseClass = "block aspect-video w-full bg-base object-cover";
  if (stage === "thumbnail" && project.cover_thumbnail_url) {
    return (
      <img
        className={baseClass}
        data-testid="project-card-cover"
        src={project.cover_thumbnail_url}
        alt=""
        decoding="async"
        loading="lazy"
        onError={() => setStage(project.cover_media_url ? "media" : "placeholder")}
      />
    );
  }
  if (stage === "media" && project.cover_media_url) {
    if (project.cover_media_kind === "video") {
      return (
        <video
          className={baseClass}
          data-testid="project-card-cover"
          src={project.cover_media_url}
          muted
          playsInline
          preload="metadata"
          aria-hidden="true"
          onError={() => setStage("placeholder")}
        />
      );
    }
    return (
      <img
        className={baseClass}
        data-testid="project-card-cover"
        src={project.cover_media_url}
        alt=""
        decoding="async"
        loading="lazy"
        onError={() => setStage("placeholder")}
      />
    );
  }
  return (
    <div
      className={cn(baseClass, "relative grid place-items-center bg-sunken")}
      data-testid="project-card-cover"
      data-placeholder="true"
      aria-hidden="true"
    >
      <span className="size-[42px] rounded-full border border-border-strong ring-1 ring-inset ring-rim-resting" />
    </div>
  );
}

function restoreCardFocus(
  target: HTMLElement | null,
  shouldRestore: () => boolean = () => true,
): void {
  requestAnimationFrame(() => {
    if (shouldRestore() && target?.isConnected) {
      target.focus({ preventScroll: true });
    }
  });
}

interface UseProjectCardActionsOptions {
  updateProjectInCache: (renamed: Project) => void;
  setError: (error: unknown | null) => void;
  open: (id: string) => Promise<void>;
  setCardMenu: Dispatch<SetStateAction<ProjectCardMenuState | null>>;
  searchQuery: string;
  focusSearch: (shouldRestore?: () => boolean) => void;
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
  const renameSessionRef = useRef(0);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;

  const beginRename = (project: Project) => {
    renameSessionRef.current += 1;
    renameCancelled.current = false;
    renameRestoreFocus.current = false;
    setRenameDraft({ id: project.id, initialValue: project.name, value: project.name });
  };

  const commitRename = async (project: Project, nextName: string, restoreFocus: boolean) => {
    const session = renameSessionRef.current;
    const shouldRestore = () => renameSessionRef.current === session;
    const openButton = cardOpenButton(renameInputRef.current);
    if (renameCancelled.current) {
      renameCancelled.current = false;
      setRenameDraft(null);
      return;
    }
    const initialValue = renameDraft?.id === project.id ? renameDraft.initialValue : project.name;
    const trimmed = nextName.trim();
    if (!trimmed || trimmed === initialValue.trim()) {
      setRenameDraft(null);
      if (restoreFocus) restoreCardFocus(openButton, shouldRestore);
      return;
    }
    try {
      const renamed = await api.projects.renameProject(project.id, trimmed);
      updateProjectInCache(renamed);
      if (!shouldRestore()) {
        return;
      }
      setError(null);
      const currentSearchQuery = searchQueryRef.current;
      if (currentSearchQuery.trim() && !projectMatchesSearch(renamed.name, currentSearchQuery)) {
        focusSearch(shouldRestore);
      } else if (restoreFocus) {
        restoreCardFocus(openButton, shouldRestore);
      }
    } catch (cause) {
      if (shouldRestore()) {
        setError(cause);
        requestAnimationFrame(() => {
          if (shouldRestore()) {
            renameInputRef.current?.focus({ preventScroll: true });
          }
        });
      }
      return;
    }
    setRenameDraft(null);
  };

  const cancelRename = () => {
    const session = renameSessionRef.current;
    const openButton = cardOpenButton(renameInputRef.current);
    renameCancelled.current = true;
    setRenameDraft(null);
    restoreCardFocus(openButton, () => renameSessionRef.current === session);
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
      returnFocus: event.currentTarget.querySelector<HTMLElement>(
        `[data-testid="open-project-${project.id}"]`,
      ),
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
  return (
    input
      ?.closest("[data-project-card]")
      ?.querySelector<HTMLElement>('[data-testid^="open-project-"]') ?? null
  );
}

function useProjects(onOpenProject?: (project: Project) => void) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [openingID, setOpeningID] = useState<string | null>(null);
  const [cardMenu, setCardMenu] = useState<ProjectCardMenuState | null>(null);
  const [actionError, setActionError] = useState<unknown | null>(null);

  const projectsQuery = useQuery({
    queryKey: queryKeys.projects.list(),
    queryFn: () => api.projects.listProjects(),
  });

  const projects = projectsQuery.data ?? [];
  const hasLoadedProjects = projectsQuery.isSuccess;
  const loading = projectsQuery.isPending;
  const errorFallback = activeMessages().sharedErrorOperationFailed();
  let error = "";
  if (actionError !== null) {
    error = formatApiError(actionError, "general", errorFallback);
  } else if (projectsQuery.isError) {
    error = formatApiError(projectsQuery.error, "general", errorFallback);
  }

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
      setActionError(null);
      queryClient.setQueryData<Project>(queryKeys.projects.detail(project.id), project);
      queryClient.setQueryData<Project[]>(queryKeys.projects.list(), (current) =>
        current ? [project, ...current.filter((item) => item.id !== project.id)] : [project],
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.list() });
      onOpenProject?.(project);
    } catch (cause) {
      setActionError(cause);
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
      setActionError(null);
      onOpenProject?.(project);
    } catch (cause) {
      setActionError(cause);
    } finally {
      setOpeningID(null);
    }
  };

  function beginCreate() {
    setName("");
    setActionError(null);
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
