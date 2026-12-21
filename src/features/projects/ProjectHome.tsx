import type { Dispatch, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CircleAlert, Layers3, LoaderCircle, Search, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { menuPointAnchor, menuRectAnchor } from "@/components/ui/menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { api, formatApiError, type Project } from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { activeMessages, useLocale } from "@/lib/i18n";
import { hasBlockingOverlay, isTextEntryTarget } from "@/lib/uiTargets";
import { DeleteProjectDialog } from "./DeleteProjectDialog";
import {
  ProjectCard,
  ProjectCardMenu,
  type ProjectCardMenuState,
  type RenameDraft,
} from "./ProjectCard";
import {
  deriveProjectSections,
  isProjectPinned,
  loadProjectSortMode,
  projectMatchesSearch,
  saveProjectSortMode,
  type ProjectSortMode,
} from "./projectListModel";
import { renderProjectHeader, renderProjectCreateDialog } from "./projectHomeToolbar";

const PROJECT_GRID_CLASS =
  "grid grid-cols-[repeat(auto-fill,minmax(228px,1fr))] content-start gap-4";
const DUPLICATE_TOAST_DURATION_MS = 6000;
const RELATIVE_TIME_TICK_MS = 60_000;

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
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);
  const [reclaimWarning, setReclaimWarning] = useState(false);
  const [duplicateToast, setDuplicateToast] = useState<{ id: string; name: string } | null>(null);
  const [pendingDuplicateFocusID, setPendingDuplicateFocusID] = useState<string | null>(null);
  const [, setRelativeTimeTick] = useState(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => {
      setRelativeTimeTick((tick) => tick + 1);
    }, RELATIVE_TIME_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!duplicateToast) return;
    const timer = window.setTimeout(() => {
      setDuplicateToast(null);
    }, DUPLICATE_TOAST_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [duplicateToast]);
  const sections = useMemo(
    () => deriveProjectSections(home.projects, searchQuery, sortMode, locale),
    [home.projects, searchQuery, sortMode, locale],
  );
  useEffect(() => {
    if (!pendingDuplicateFocusID) return;
    if (hasBlockingOverlay() || isTextEntryTarget(document.activeElement)) {
      setPendingDuplicateFocusID(null);
      return;
    }
    const target = document.querySelector<HTMLElement>(
      `[data-testid="open-project-${pendingDuplicateFocusID}"]`,
    );
    if (!target) {
      const existing = home.projects.find((item) => item.id === pendingDuplicateFocusID);
      if (existing && !projectMatchesSearch(existing.name, searchQuery)) {
        setPendingDuplicateFocusID(null);
      }
      return;
    }
    target.focus({ preventScroll: true });
    setPendingDuplicateFocusID(null);
  }, [pendingDuplicateFocusID, sections, home.projects, searchQuery]);
  const clearSearch = useCallback(() => {
    setSearchQuery("");
    searchInputRef.current?.focus({ preventScroll: true });
  }, [setSearchQuery]);
  const cards = useProjectCardActions({
    updateProjectInCache: home.updateProjectInCache,
    updateProjectPinnedInCache: home.updateProjectPinnedInCache,
    addDuplicatedProjectToCache: home.addDuplicatedProjectToCache,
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
    requestDelete: (project) => setDeleteTarget(project),
    isMounted: () => mountedRef.current,
    onDuplicated: (duplicated, latestSearchQuery) => {
      if (!mountedRef.current) return;
      if (latestSearchQuery.trim() && !projectMatchesSearch(duplicated.name, latestSearchQuery)) {
        setSearchQuery("");
      }
      setDuplicateToast({ id: duplicated.id, name: duplicated.name });
      setPendingDuplicateFocusID(duplicated.id);
    },
  });
  const { projects, cardMenu, createOpen, error } = home;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (isTextEntryTarget(event.target) || hasBlockingOverlay()) return;
      if (!isProjectSearchShortcut(event)) return;
      event.preventDefault();
      const input = searchInputRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      input.select();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const handleProjectDeleted = (project: Project, outcome: { reclaimFailed: boolean }) => {
    const nextFocusID = adjacentProjectFocusID(
      [...sections.pinned, ...sections.unpinned].map((candidate) => candidate.id),
      project.id,
    );
    home.removeProject(project.id);
    setDeleteTarget(null);
    if (duplicateToast?.id === project.id) setDuplicateToast(null);
    if (outcome.reclaimFailed) setReclaimWarning(true);
    focusTestIDNextFrame(
      nextFocusID ? `open-project-${nextFocusID}` : null,
      undefined,
      searchInputRef.current,
    );
  };

  const menuProject = cardMenu
    ? projects.find((project) => project.id === cardMenu.projectID)
    : undefined;
  // 每次渲染读取当前时间，60 秒 tick 仅触发重渲染，避免新卡片沿用过期时间基准
  const relativeTimeNow = Date.now();

  return (
    <TooltipProvider delay={320}>
      <main className="mx-auto min-h-screen w-[min(1240px,calc(100%-56px))] pt-7 pb-16 max-[920px]:w-[calc(100%-32px)] max-[920px]:pt-5 max-[760px]:w-[min(calc(100%-28px),620px)] max-[760px]:pt-[18px]">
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

        {reclaimWarning ? (
          <div
            className="mb-4 flex items-center gap-2.5 rounded-sm border border-status-warning-border bg-status-warning-soft px-3 py-2.5 text-xs leading-relaxed text-status-warning"
            data-testid="project-reclaim-warning"
            role="status"
          >
            <CircleAlert className="flex-none" size={14} aria-hidden="true" />
            <span className="min-w-0 flex-1">{messages.errProjectReclaimFailed()}</span>
            <button
              className="grid size-6 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-status-warning transition-colors duration-150 ease-optical hover:bg-status-warning/15 hover:text-ink-primary"
              data-testid="project-reclaim-warning-dismiss"
              type="button"
              aria-label={messages.projectsReclaimWarningDismissAriaLabel()}
              onClick={() => setReclaimWarning(false)}
            >
              <XIcon size={13} />
            </button>
          </div>
        ) : null}

        {error && !createOpen ? (
          <p
            data-testid="project-list-error"
            className="mb-4 rounded-sm border border-status-failed-border bg-status-failed-soft px-3 py-2.5 text-xs leading-relaxed text-status-failed"
          >
            {error}
          </p>
        ) : null}

        <section
          className="flex flex-col gap-7"
          data-testid="project-list"
          aria-label={messages.projectsListAriaLabel()}
        >
          {home.loading ? (
            <div className="flex flex-col gap-5" role="status" aria-live="polite">
              <div className={PROJECT_GRID_CLASS} aria-hidden="true">
                {[0, 1, 2].map((index) => (
                  <div
                    key={index}
                    className="overflow-hidden rounded-lg border border-border-subtle bg-panel"
                  >
                    <div className="aspect-video w-full border-b border-border-subtle bg-base" />
                    <div className="flex flex-col gap-2 px-3.5 py-3">
                      <div className="h-3.5 w-3/5 rounded-xs bg-interactive-hover" />
                      <div className="h-2.5 w-2/5 rounded-xs bg-interactive-rest" />
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-center gap-2 text-xs text-ink-muted">
                <LoaderCircle className="spin" size={14} aria-hidden="true" />
                <span>{messages.projectsLoading()}</span>
              </div>
            </div>
          ) : null}

          {!home.loading && home.hasLoadedProjects && projects.length === 0 ? (
            <div className="grid min-h-[300px] place-items-center content-center gap-3.5 rounded-lg border border-border-subtle bg-sunken/60 px-6 text-center text-ink-muted">
              <span
                className="grid size-11 place-items-center rounded-md border border-border-subtle bg-panel text-ink-secondary shadow-rim-highlight"
                aria-hidden="true"
              >
                <Layers3 size={20} strokeWidth={1.6} />
              </span>
              <p className="m-0 text-sm font-semibold text-ink-primary">
                {messages.projectsEmptyTitle()}
              </p>
              <Button type="button" variant="primary" size="md" onClick={home.beginCreate}>
                {messages.projectsNewProject()}
              </Button>
            </div>
          ) : null}

          {!home.loading &&
          projects.length > 0 &&
          sections.totalVisible === 0 &&
          searchQuery.trim() ? (
            <div
              className="grid min-h-[260px] place-items-center content-center gap-3.5 rounded-lg border border-border-subtle bg-sunken/60 px-6 text-center text-ink-muted"
              data-testid="project-filter-empty"
              role="status"
            >
              <span
                className="grid size-11 place-items-center rounded-md border border-border-subtle bg-panel text-ink-secondary shadow-rim-highlight"
                aria-hidden="true"
              >
                <Search size={20} strokeWidth={1.6} />
              </span>
              <p className="m-0 text-sm font-semibold text-ink-primary">
                {messages.projectsSearchEmptyTitle()}
              </p>
              <Button type="button" variant="secondary" size="md" onClick={clearSearch}>
                {messages.projectsClearSearch()}
              </Button>
            </div>
          ) : null}

          {sections.pinned.length > 0 ? (
            <section
              className="flex flex-col gap-3.5"
              data-testid="project-section-pinned"
              aria-labelledby="project-section-pinned-heading"
            >
              <header className="flex items-center gap-2.5">
                <h2
                  id="project-section-pinned-heading"
                  className="m-0 text-xs leading-[1.35] font-semibold tracking-[0.02em] text-ink-primary"
                  data-testid="project-section-pinned-heading"
                >
                  {messages.projectsSectionPinned()}
                </h2>
                <span
                  className="rounded-xs bg-interactive-rest px-1.5 py-px font-mono text-[11px] leading-[1.35] font-medium text-ink-secondary tabular-nums"
                  aria-hidden="true"
                >
                  {sections.pinned.length}
                </span>
                <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
              </header>
              <div className={PROJECT_GRID_CLASS}>
                {sections.pinned.map((project) => (
                  <ProjectCard
                    key={project.id}
                    project={project}
                    now={relativeTimeNow}
                    opening={home.openingID === project.id}
                    menuOpen={cardMenu?.projectID === project.id}
                    actions={cards}
                  />
                ))}
              </div>
            </section>
          ) : null}

          {sections.unpinned.length > 0 ? (
            <section
              className="flex flex-col gap-3.5"
              data-testid="project-section-unpinned"
              aria-labelledby={
                sections.pinned.length > 0 ? "project-section-all-heading" : undefined
              }
            >
              {sections.pinned.length > 0 ? (
                <header className="flex items-center gap-2.5">
                  <h2
                    id="project-section-all-heading"
                    className="m-0 text-xs leading-[1.35] font-semibold tracking-[0.02em] text-ink-primary"
                    data-testid="project-section-all-heading"
                  >
                    {messages.projectsSectionAll()}
                  </h2>
                  <span
                    className="rounded-xs bg-interactive-rest px-1.5 py-px font-mono text-[11px] leading-[1.35] font-medium text-ink-secondary tabular-nums"
                    aria-hidden="true"
                  >
                    {sections.unpinned.length}
                  </span>
                  <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
                </header>
              ) : null}
              <div className={PROJECT_GRID_CLASS}>
                {sections.unpinned.map((project) => (
                  <ProjectCard
                    key={project.id}
                    project={project}
                    now={relativeTimeNow}
                    opening={home.openingID === project.id}
                    menuOpen={cardMenu?.projectID === project.id}
                    actions={cards}
                  />
                ))}
              </div>
            </section>
          ) : null}
        </section>

        {cardMenu && menuProject ? (
          <ProjectCardMenu
            menu={cardMenu}
            project={menuProject}
            duplicating={cards.duplicatingIDs.has(menuProject.id)}
            onClose={() => home.setCardMenu(null)}
            onOpen={(projectID) => {
              void home.open(projectID);
            }}
            onTogglePin={(project) => {
              void cards.togglePin(project, "open");
            }}
            onRename={cards.beginRename}
            onDuplicate={(project) => {
              void cards.duplicate(project);
            }}
            onDelete={(project) => {
              home.setCardMenu(null);
              setDeleteTarget(project);
            }}
          />
        ) : null}

        {duplicateToast ? (
          <div
            className="ui-feedback-toast fixed bottom-5 left-1/2 z-50 flex w-max max-w-[min(520px,calc(100vw-32px))] -translate-x-1/2 items-center gap-2.5 rounded-md border border-border-subtle bg-elevated py-2 pr-2 pl-3 text-xs font-medium text-ink-primary shadow-hud-pill ring-1 ring-inset ring-rim-highlight"
            data-testid="project-duplicate-toast"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            <span
              className="grid size-5 flex-none place-items-center rounded-xs bg-status-done-soft text-status-done"
              aria-hidden="true"
            >
              <Check size={12} />
            </span>
            <span className="min-w-0 flex-1 truncate">
              {messages.projectsDuplicateToast(duplicateToast.name)}
            </span>
            <Button
              className="h-7 flex-none border border-border-strong bg-well px-3 text-[11px] font-semibold text-ink-primary shadow-none hover:not-disabled:bg-interactive-active"
              data-testid="project-duplicate-toast-open"
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                const targetID = duplicateToast.id;
                setDuplicateToast(null);
                void home.open(targetID);
              }}
            >
              {messages.sharedActionOpen()}
            </Button>
            <Tooltip>
              <TooltipTrigger
                delay={300}
                render={
                  <Button
                    className="size-6 flex-none rounded-xs bg-transparent p-0 text-ink-muted shadow-none hover:not-disabled:bg-interactive-hover hover:not-disabled:text-ink-primary"
                    data-testid="project-duplicate-toast-dismiss"
                    type="button"
                    variant="icon"
                    size="sm"
                    aria-label={messages.projectsDuplicateToastDismissAriaLabel()}
                    onClick={() => setDuplicateToast(null)}
                  >
                    <XIcon size={13} aria-hidden="true" />
                  </Button>
                }
              />
              <TooltipContent side="top" sideOffset={6}>
                {messages.sharedActionClose()}
              </TooltipContent>
            </Tooltip>
          </div>
        ) : null}

        <DeleteProjectDialog
          project={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onOpenProject={(project) => {
            void home.open(project.id);
          }}
          onDeleted={handleProjectDeleted}
        />

        {renderProjectCreateDialog({ ...home, messages })}
      </main>
    </TooltipProvider>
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

function focusTestIDNextFrame(
  testID: string | null,
  shouldFocus: () => boolean = () => true,
  fallback: HTMLElement | null = null,
): void {
  requestAnimationFrame(() => {
    if (!shouldFocus()) return;
    const target = testID ? document.querySelector<HTMLElement>(`[data-testid="${testID}"]`) : null;
    (target ?? fallback)?.focus({ preventScroll: true });
  });
}

interface UseProjectCardActionsOptions {
  updateProjectInCache: (renamed: Project) => void;
  updateProjectPinnedInCache: (updated: Project) => void;
  addDuplicatedProjectToCache: (duplicated: Project) => void;
  setError: (error: unknown | null) => void;
  open: (id: string) => Promise<void>;
  setCardMenu: Dispatch<SetStateAction<ProjectCardMenuState | null>>;
  searchQuery: string;
  focusSearch: (shouldRestore?: () => boolean) => void;
  requestDelete: (project: Project) => void;
  isMounted: () => boolean;
  onDuplicated: (duplicated: Project, latestSearchQuery: string) => void;
}

function useProjectCardActions({
  updateProjectInCache,
  updateProjectPinnedInCache,
  addDuplicatedProjectToCache,
  setError,
  open,
  setCardMenu,
  searchQuery,
  focusSearch,
  requestDelete,
  isMounted,
  onDuplicated,
}: UseProjectCardActionsOptions) {
  const [renameDraft, setRenameDraft] = useState<RenameDraft | null>(null);
  const renameCancelled = useRef(false);
  const renameRestoreFocus = useRef(false);
  const renameSessionRef = useRef(0);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const pinningIDsRef = useRef<Set<string>>(new Set());
  const duplicatingIDsRef = useRef<Set<string>>(new Set());
  const [duplicatingIDs, setDuplicatingIDs] = useState<ReadonlySet<string>>(() => new Set());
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

  const togglePin = async (project: Project, focusTarget: "pin" | "open") => {
    if (pinningIDsRef.current.has(project.id)) return;
    pinningIDsRef.current.add(project.id);
    const shouldRestoreFocus = () => {
      const active = document.activeElement;
      return (
        !active ||
        active === document.body ||
        active.closest(`[data-project-card="${project.id}"]`) !== null
      );
    };
    const restoreAfterMove = shouldRestoreFocus();
    try {
      const updated = await api.projects.setProjectPinned(project.id, !isProjectPinned(project));
      updateProjectPinnedInCache(updated);
      setError(null);
      if (restoreAfterMove) {
        focusTestIDNextFrame(
          focusTarget === "pin" ? `project-card-pin-${project.id}` : `open-project-${project.id}`,
          shouldRestoreFocus,
        );
      }
    } catch (cause) {
      setError(cause);
    } finally {
      pinningIDsRef.current.delete(project.id);
    }
  };

  const duplicate = async (project: Project) => {
    if (duplicatingIDsRef.current.has(project.id)) return;
    duplicatingIDsRef.current.add(project.id);
    setDuplicatingIDs(new Set(duplicatingIDsRef.current));
    try {
      const duplicated = await api.projects.duplicateProject(project.id);
      addDuplicatedProjectToCache(duplicated);
      if (isMounted()) {
        setError(null);
        onDuplicated(duplicated, searchQueryRef.current);
      }
    } catch (cause) {
      if (isMounted()) {
        setError(cause);
        focusTestIDNextFrame(
          `open-project-${project.id}`,
          () => isMounted() && !hasBlockingOverlay() && !isTextEntryTarget(document.activeElement),
        );
      }
    } finally {
      duplicatingIDsRef.current.delete(project.id);
      if (isMounted()) {
        setDuplicatingIDs(new Set(duplicatingIDsRef.current));
      }
    }
  };

  const openCard = (project: Project) => {
    void open(project.id);
  };

  const openCardMenuFromMore = (event: MouseEvent<HTMLButtonElement>, project: Project) => {
    event.stopPropagation();
    const trigger = event.currentTarget;
    setCardMenu((current) =>
      current?.projectID === project.id
        ? null
        : {
            projectID: project.id,
            anchor: menuRectAnchor(trigger.getBoundingClientRect()),
            returnFocus: trigger,
          },
    );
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

  const handleCardKeyDown = (event: ReactKeyboardEvent<HTMLElement>, project: Project) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (isTextEntryTarget(event.target)) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      if (shouldPreserveNativeContextMenuForKeyboard(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      const trigger = event.target instanceof HTMLElement ? event.target : null;
      const anchorElement = trigger ?? event.currentTarget;
      setCardMenu({
        projectID: project.id,
        anchor: menuRectAnchor(anchorElement.getBoundingClientRect()),
        returnFocus:
          trigger ?? anchorElement.querySelector<HTMLElement>('[data-testid^="open-project-"]'),
      });
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "F2") {
      event.preventDefault();
      event.stopPropagation();
      beginRename(project);
      return;
    }
    if (event.key === "Delete") {
      event.preventDefault();
      event.stopPropagation();
      requestDelete(project);
    }
  };

  return {
    renameDraft,
    setRenameDraft,
    renameRestoreFocus,
    renameInputRef,
    openCard,
    openCardContextMenu,
    handleCardKeyDown,
    openCardMenuFromMore,
    togglePin,
    duplicate,
    duplicatingIDs,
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

function adjacentProjectFocusID(projectIDs: readonly string[], deletedID: string): string | null {
  const index = projectIDs.indexOf(deletedID);
  if (index < 0) return null;
  return projectIDs[index + 1] ?? projectIDs[index - 1] ?? null;
}

function isProjectSearchShortcut(event: KeyboardEvent): boolean {
  const key = event.key.toLowerCase();
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
    return key === "k";
  }
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  return event.key === "/";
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

  const patchProjectInCache = useCallback(
    (incoming: Project, applyPatch: (candidate: Project) => Project) => {
      queryClient.setQueryData<Project[]>(queryKeys.projects.list(), (current) =>
        current
          ? current.map((candidate) =>
              candidate.id === incoming.id ? applyPatch(candidate) : candidate,
            )
          : [incoming],
      );
      queryClient.setQueryData<Project>(queryKeys.projects.detail(incoming.id), (current) =>
        current ? applyPatch(current) : incoming,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.list() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(incoming.id) });
    },
    [queryClient],
  );

  const updateProjectInCache = useCallback(
    (renamed: Project) => {
      // 仅修补已缓存条目的名称，避免迟到重命名响应覆盖事件触发重查后已更新的封面与计数，并重新失效核对权威摘要
      patchProjectInCache(renamed, (candidate) => ({ ...candidate, name: renamed.name }));
    },
    [patchProjectInCache],
  );

  const updateProjectPinnedInCache = useCallback(
    (updated: Project) => {
      // 仅修补 pinned_at，避免置顶响应覆盖事件刷新后的封面与计数，再重新失效核对权威排序
      patchProjectInCache(updated, (candidate) => {
        if (updated.pinned_at !== undefined) {
          return { ...candidate, pinned_at: updated.pinned_at };
        }
        const next = { ...candidate };
        delete next.pinned_at;
        return next;
      });
    },
    [patchProjectInCache],
  );

  const addDuplicatedProjectToCache = useCallback(
    (duplicated: Project) => {
      queryClient.setQueryData<Project>(queryKeys.projects.detail(duplicated.id), duplicated);
      queryClient.setQueryData<Project[]>(queryKeys.projects.list(), (current) => {
        if (!current) return [duplicated];
        if (current.some((item) => item.id === duplicated.id)) return current;
        return [duplicated, ...current];
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.list() });
    },
    [queryClient],
  );

  const removeProject = useCallback(
    (projectID: string) => {
      queryClient.setQueryData<Project[]>(queryKeys.projects.list(), (current) =>
        current ? current.filter((project) => project.id !== projectID) : current,
      );
      queryClient.removeQueries({ queryKey: queryKeys.projects.detail(projectID) });
      queryClient.removeQueries({ queryKey: queryKeys.projects.summary(projectID) });
      queryClient.removeQueries({ queryKey: queryKeys.tasks.project(projectID) });
      queryClient.removeQueries({ queryKey: queryKeys.library.list("project", projectID) });
      queryClient.removeQueries({ queryKey: queryKeys.library.projectAssets(projectID) });
      queryClient.removeQueries({ queryKey: queryKeys.library.mediaItems(projectID) });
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
    updateProjectPinnedInCache,
    addDuplicatedProjectToCache,
    removeProject,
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
