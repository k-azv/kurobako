import type { Dispatch, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { Layers3, LoaderCircle, Pencil, Search } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { menuPointAnchor, menuRectAnchor } from "@/components/ui/menu";
import { events, Projects, type Project } from "@/mygo";
import { Workspace } from "@/features/workspace/Workspace";
import { ProjectCardMenu, type ProjectCardMenuState } from "@/features/projects/ProjectCardMenu";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { renderProjectHeader, renderProjectCreateDialog } from "./projectHomeToolbar";

type RenameDraft = {
  id: string;
  value: string;
};

export function ProjectHome(): React.JSX.Element {
  const home = useProjects();
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const visibleProjects = useMemo(
    () => filterProjects(home.projects, searchQuery),
    [home.projects, searchQuery],
  );
  const clearSearch = useCallback(() => {
    setSearchQuery("");
    searchInputRef.current?.focus({ preventScroll: true });
  }, []);
  const cards = useProjectCardActions({
    setProjects: home.setProjects,
    setError: home.setError,
    open: home.open,
    setCardMenu: home.setCardMenu,
    searchQuery,
    focusSearch: () => {
      requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }));
    },
  });
  const { openProject, projects, cardMenu, createOpen, error } = home;

  if (openProject) {
    return <Workspace key={openProject.id} project={openProject} onBack={home.returnToProjects} />;
  }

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

      {renderProjectGrid({
        projects: visibleProjects,
        totalProjectCount: projects.length,
        searchQuery,
        loading: home.loading,
        openingID: home.openingID,
        beginCreate: home.beginCreate,
        clearSearch,
        cards,
      })}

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

function ProjectCover({ project }: { project: Project }) {
  const coverThumbnail = (project as Project & { cover_thumbnail_url?: string })
    .cover_thumbnail_url;
  if (!project.cover_media_url && !coverThumbnail) {
    return <div className="project-card-cover project-card-cover-placeholder" aria-hidden="true" />;
  }
  if (project.cover_media_kind === "video") {
    if (coverThumbnail) {
      return (
        <img
          className="project-card-cover"
          src={coverThumbnail}
          alt=""
          decoding="async"
          loading="lazy"
        />
      );
    }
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
      src={coverThumbnail || project.cover_media_url}
      alt=""
      decoding="async"
      loading="lazy"
    />
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "操作失败，请重试";
}

function restoreCardFocus(target: HTMLElement | null) {
  requestAnimationFrame(() => {
    if (target?.isConnected) {
      target.focus({ preventScroll: true });
    }
  });
}

interface RenderProjectGridProps {
  loading: boolean;
  projects: Project[];
  totalProjectCount: number;
  searchQuery: string;
  beginCreate: () => void;
  clearSearch: () => void;
  openingID: string | null;
  cards: ReturnType<typeof useProjectCardActions>;
}
function renderProjectGrid({
  loading,
  projects,
  totalProjectCount,
  searchQuery,
  beginCreate,
  clearSearch,
  openingID,
  cards,
}: RenderProjectGridProps) {
  return (
    <section className="project-grid" data-testid="project-list" aria-label="项目列表">
      {loading ? (
        <div className="project-loading">
          <LoaderCircle className="spin" size={18} />
          正在读取项目
        </div>
      ) : null}

      {!loading && totalProjectCount === 0 ? (
        <div className="project-empty">
          <Layers3 size={26} strokeWidth={1.4} />
          <p>还没有项目</p>
          <Button type="button" variant="secondary" size="md" onClick={beginCreate}>
            新建项目
          </Button>
        </div>
      ) : null}

      {!loading && totalProjectCount > 0 && projects.length === 0 && searchQuery.trim() ? (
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

      {projects.map((project) => {
        const renaming = cards.renameDraft?.id === project.id;
        return (
          <article
            key={project.id}
            className="project-card"
            data-testid={`project-card-${project.id}`}
            aria-busy={openingID === project.id}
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
                {renderProjectName(project, cards, renaming)}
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

            {openingID === project.id ? (
              <span className="project-card-loading" aria-hidden="true">
                <LoaderCircle className="spin" size={18} />
              </span>
            ) : null}
          </article>
        );
      })}
    </section>
  );
}

interface UseProjectCardActionsOptions {
  setProjects: Dispatch<SetStateAction<Project[]>>;
  setError: (message: string) => void;
  open: (id: string) => Promise<void>;
  setCardMenu: Dispatch<SetStateAction<ProjectCardMenuState | null>>;
  searchQuery: string;
  focusSearch: () => void;
}
function useProjectCardActions({
  setProjects,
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
      const renamed = await Projects.renameProject(project.id, trimmed);
      setProjects((current) =>
        current.map((candidate) => (candidate.id === renamed.id ? renamed : candidate)),
      );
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
    renameCancelled,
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

function useProjects() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [openProject, setOpenProject] = useState<Project | null>(null);
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [openingID, setOpeningID] = useState<string | null>(null);
  const [cardMenu, setCardMenu] = useState<ProjectCardMenuState | null>(null);
  const [error, setError] = useState("");

  const refresh = useCallback(async (showLoading = false) => {
    if (showLoading) {
      setLoading(true);
    }
    try {
      setProjects(await Projects.listProjects());
      setError("");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      if (showLoading) {
        setLoading(false);
      }
    }
  }, []);

  const isHomeVisible = openProject === null;
  const initialLoadDone = useRef(false);

  useEffect(() => {
    if (!isHomeVisible) return;
    const showLoading = !initialLoadDone.current;
    initialLoadDone.current = true;
    void refresh(showLoading);
    return events.resourceChanged.on((change) => {
      if (change.resource === "project") {
        void refresh();
      }
    });
  }, [isHomeVisible, refresh]);

  const createProject = async (event: FormEvent) => {
    event.preventDefault();
    const projectName = name.trim();
    if (creating || !projectName) {
      return;
    }
    setCreating(true);
    try {
      const project = await Projects.createProject(projectName);
      setName("");
      setCreateOpen(false);
      setOpenProject(project);
      await refresh();
    } catch (cause) {
      setError(errorMessage(cause));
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
      const project = await Projects.getProject(id);
      setCardMenu(null);
      setOpenProject(project);
      setError("");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setOpeningID(null);
    }
  };
  function returnToProjects() {
    setCardMenu(null);
    setOpenProject(null);
  }

  function beginCreate() {
    setName("");
    setError("");
    setCreateOpen(true);
  }

  return {
    projects,
    setProjects,
    openProject,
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
    setError,
    open,
    createProject,
    returnToProjects,
    beginCreate,
  };
}

function renderProjectName(
  project: Project,
  cards: ReturnType<typeof useProjectCardActions>,
  renaming: boolean,
) {
  const {
    renameInputRef,
    renameDraft,
    setRenameDraft,
    renameRestoreFocus,
    commitRename,
    cancelRename,
  } = cards;
  return renaming ? (
    <input
      ref={renameInputRef}
      className="project-card-rename-input"
      data-testid={`rename-project-input-${project.id}`}
      value={renameDraft?.value ?? ""}
      maxLength={120}
      autoFocus
      aria-label={`项目名称 ${project.name}`}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) =>
        setRenameDraft({
          id: project.id,
          value: event.target.value,
        })
      }
      onBlur={(event) => {
        const restoreFocus = renameRestoreFocus.current;
        renameRestoreFocus.current = false;
        void commitRename(project, event.currentTarget.value, restoreFocus);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          renameRestoreFocus.current = true;
          event.currentTarget.blur();
        }
        if (event.key === "Escape") {
          event.preventDefault();
          cancelRename();
        }
      }}
    />
  ) : (
    <span className="project-card-title" title={project.name}>
      {project.name}
    </span>
  );
}
