import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { Layers3, LoaderCircle, Pencil } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { menuPointAnchor, menuRectAnchor } from "@/components/ui/menu";
import { ensureMediaOrigin } from "@/features/media/mediaOrigin";
import { hasDraggedFiles } from "@/features/media/mediaAssets";
import { events, Projects, type Project } from "./mygo";
import { Workspace } from "@/features/workspace/Workspace";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import { ProjectCardMenu, type ProjectCardMenuState } from "@/features/projects/ProjectCardMenu";
import {
  installDesktopContextMenuFallback,
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import {
  renderProjectHeader,
  renderProjectCreateDialog,
} from "./features/projects/projectHomeToolbar";

type RenameDraft = {
  id: string;
  value: string;
};

export function App(): React.JSX.Element {
  return (
    <ProviderManagerProvider>
      <AppShell />
    </ProviderManagerProvider>
  );
}

function AppShell() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [openProject, setOpenProject] = useState<Project | null>(null);
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [openingID, setOpeningID] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<RenameDraft | null>(null);
  const [cardMenu, setCardMenu] = useState<ProjectCardMenuState | null>(null);
  const [error, setError] = useState("");
  const renameCancelled = useRef(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const { open, refresh, createProject } = useProjects({
    setLoading,
    setProjects,
    setError,
    errorMessage,
    name,
    creating,
    setCreating,
    setName,
    setCreateOpen,
    setOpenProject,
    openingID,
    setOpeningID,
    setCardMenu,
  });

  const { openCard, openCardContextMenu, openCardWithKeyboard, commitRename, beginRename } =
    useProjectCardActions({
      renameCancelled,
      setRenameDraft,
      setProjects,
      setError,
      errorMessage,
      renameInputRef,
      isProjectCardControl,
      open,
      setCardMenu,
    });

  if (openProject) {
    return (
      <Workspace
        key={openProject.id}
        project={openProject}
        onBack={() => {
          setCardMenu(null);
          setOpenProject(null);
          void refresh();
        }}
      />
    );
  }

  const menuProject = cardMenu
    ? projects.find((project) => project.id === cardMenu.projectID)
    : undefined;

  return (
    <main className="project-home">
      {renderProjectHeader(setName, setError, setCreateOpen)}

      {error && !createOpen ? <p className="inline-error">{error}</p> : null}

      {renderProjectGrid({
        loading,
        projects,
        setName,
        setError,
        setCreateOpen,
        renameDraft,
        openingID,
        openCard,
        openCardContextMenu,
        openCardWithKeyboard,
        ProjectCover,
        renameInputRef,
        setRenameDraft,
        commitRename,
        renameCancelled,
        beginRename,
      })}

      {cardMenu && menuProject ? (
        <ProjectCardMenu
          menu={cardMenu}
          project={menuProject}
          onClose={() => setCardMenu(null)}
          onOpen={(projectID) => {
            void open(projectID);
          }}
          onRename={beginRename}
        />
      ) : null}

      {renderProjectCreateDialog({
        createOpen,
        setCreateOpen,
        createProject,
        name,
        setName,
        error,
        creating,
      })}
    </main>
  );
}

function ProjectCover({ project }: { project: Project }) {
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
  return <img className="project-card-cover" src={project.cover_media_url} alt="" loading="lazy" />;
}

function isProjectCardControl(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest("button,input,textarea,select,a"));
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "操作失败，请重试";
}

interface RenderProjectGridProps {
  loading: boolean;
  projects: Project[];
  setName: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string>>;
  setCreateOpen: Dispatch<SetStateAction<boolean>>;
  renameDraft: RenameDraft | null;
  openingID: string | null;
  openCard: (event: MouseEvent, project: Project) => void;
  openCardContextMenu: (event: MouseEvent<HTMLElement>, project: Project) => void;
  openCardWithKeyboard: (event: KeyboardEvent<HTMLElement>, project: Project) => void;
  ProjectCover: ({ project }: { project: Project }) => React.JSX.Element;
  renameInputRef: RefObject<HTMLInputElement | null>;
  setRenameDraft: Dispatch<SetStateAction<RenameDraft | null>>;
  commitRename: (project: Project, nextName: string) => Promise<void>;
  renameCancelled: RefObject<boolean>;
  beginRename: (project: Project) => void;
}

function renderProjectGrid({
  loading,
  projects,
  setName,
  setError,
  setCreateOpen,
  renameDraft,
  openingID,
  openCard,
  openCardContextMenu,
  openCardWithKeyboard,
  ProjectCover,
  renameInputRef,
  setRenameDraft,
  commitRename,
  renameCancelled,
  beginRename,
}: RenderProjectGridProps) {
  return (
    <section className="project-grid" data-testid="project-list" aria-label="项目列表">
      {loading ? (
        <div className="project-loading">
          <LoaderCircle className="spin" size={18} />
          正在读取项目
        </div>
      ) : null}

      {!loading && projects.length === 0 ? (
        <div className="project-empty">
          <Layers3 size={26} strokeWidth={1.4} />
          <p>还没有项目</p>
          <Button
            type="button"
            variant="secondary"
            size="md"
            onClick={() => {
              setName("");
              setError("");
              setCreateOpen(true);
            }}
          >
            新建项目
          </Button>
        </div>
      ) : null}

      {projects.map((project) => {
        const renaming = renameDraft?.id === project.id;
        return (
          <article
            key={project.id}
            className="project-card"
            data-testid={`project-card-${project.id}`}
            role="button"
            tabIndex={0}
            aria-busy={openingID === project.id}
            onClick={(event) => openCard(event, project)}
            onContextMenu={(event) => openCardContextMenu(event, project)}
            onKeyDown={(event) => openCardWithKeyboard(event, project)}
          >
            <ProjectCover project={project} />

            <div className="project-card-body">
              <div className="project-card-title-row">
                {renderProjectRenameInput({
                  renaming,
                  renameInputRef,
                  project,
                  renameDraft,
                  setRenameDraft,
                  commitRename,
                  renameCancelled,
                })}
                {renaming ? null : (
                  <button
                    className="project-card-rename"
                    data-testid={`rename-project-${project.id}`}
                    type="button"
                    aria-label={`重命名项目 ${project.name}`}
                    title="重命名项目"
                    onClick={(event) => {
                      event.stopPropagation();
                      beginRename(project);
                    }}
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
  renameCancelled: RefObject<boolean>;
  setRenameDraft: Dispatch<SetStateAction<RenameDraft | null>>;
  setProjects: Dispatch<SetStateAction<Project[]>>;
  setError: Dispatch<SetStateAction<string>>;
  errorMessage: (error: unknown) => string;
  renameInputRef: RefObject<HTMLInputElement | null>;
  isProjectCardControl: (target: EventTarget | null) => boolean;
  open: (id: string) => Promise<void>;
  setCardMenu: Dispatch<SetStateAction<ProjectCardMenuState | null>>;
}

function useProjectCardActions({
  renameCancelled,
  setRenameDraft,
  setProjects,
  setError,
  errorMessage,
  renameInputRef,
  isProjectCardControl,
  open,
  setCardMenu,
}: UseProjectCardActionsOptions) {
  const beginRename = (project: Project) => {
    renameCancelled.current = false;
    setRenameDraft({ id: project.id, value: project.name });
  };

  const commitRename = async (project: Project, nextName: string) => {
    if (renameCancelled.current) {
      renameCancelled.current = false;
      setRenameDraft(null);
      return;
    }
    const trimmed = nextName.trim();
    if (!trimmed || trimmed === project.name) {
      setRenameDraft(null);
      return;
    }
    try {
      const renamed = await Projects.renameProject(project.id, trimmed);
      setProjects((current) =>
        current.map((candidate) => (candidate.id === renamed.id ? renamed : candidate)),
      );
      setError("");
    } catch (cause) {
      setError(errorMessage(cause));
      requestAnimationFrame(() => {
        renameInputRef.current?.focus({ preventScroll: true });
      });
      return;
    }
    setRenameDraft(null);
  };

  const openCard = (event: MouseEvent, project: Project) => {
    if (isProjectCardControl(event.target)) return;
    void open(project.id);
  };

  const openCardContextMenu = (event: MouseEvent<HTMLElement>, project: Project) => {
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    setCardMenu({
      projectID: project.id,
      anchor: menuPointAnchor(event.clientX, event.clientY),
      returnFocus: event.currentTarget,
    });
  };

  const openCardWithKeyboard = (event: KeyboardEvent<HTMLElement>, project: Project) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      if (shouldPreserveNativeContextMenuForKeyboard(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      setCardMenu({
        projectID: project.id,
        anchor: menuRectAnchor(event.currentTarget.getBoundingClientRect()),
        returnFocus: event.currentTarget,
      });
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    void open(project.id);
  };
  return { openCard, openCardContextMenu, openCardWithKeyboard, commitRename, beginRename };
}

interface UseProjectsOptions {
  setLoading: Dispatch<SetStateAction<boolean>>;
  setProjects: Dispatch<SetStateAction<Project[]>>;
  setError: Dispatch<SetStateAction<string>>;
  errorMessage: (error: unknown) => string;
  name: string;
  creating: boolean;
  setCreating: Dispatch<SetStateAction<boolean>>;
  setName: Dispatch<SetStateAction<string>>;
  setCreateOpen: Dispatch<SetStateAction<boolean>>;
  setOpenProject: Dispatch<SetStateAction<Project | null>>;
  openingID: string | null;
  setOpeningID: Dispatch<SetStateAction<string | null>>;
  setCardMenu: Dispatch<SetStateAction<ProjectCardMenuState | null>>;
}

function useProjects({
  setLoading,
  setProjects,
  setError,
  errorMessage,
  name,
  creating,
  setCreating,
  setName,
  setCreateOpen,
  setOpenProject,
  openingID,
  setOpeningID,
  setCardMenu,
}: UseProjectsOptions) {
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

  useEffect(() => {
    void refresh(true);
    return events.resourceChanged.on((change) => {
      if (change.resource === "project") {
        void refresh();
      }
    });
  }, [refresh]);

  useEffect(() => {
    void ensureMediaOrigin().catch(() => {});
  }, []);

  useEffect(() => installDesktopContextMenuFallback(), []);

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
  return { open, refresh, createProject };
}

interface RenderProjectRenameInputProps {
  renaming: boolean;
  renameInputRef: RefObject<HTMLInputElement | null>;
  project: Project;
  renameDraft: RenameDraft | null;
  setRenameDraft: Dispatch<SetStateAction<RenameDraft | null>>;
  commitRename: (project: Project, nextName: string) => Promise<void>;
  renameCancelled: RefObject<boolean>;
}

function renderProjectRenameInput({
  renaming,
  renameInputRef,
  project,
  renameDraft,
  setRenameDraft,
  commitRename,
  renameCancelled,
}: RenderProjectRenameInputProps) {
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
        void commitRename(project, event.currentTarget.value);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
        if (event.key === "Escape") {
          event.preventDefault();
          renameCancelled.current = true;
          setRenameDraft(null);
        }
      }}
    />
  ) : (
    <span className="project-card-title" title={project.name}>
      {project.name}
    </span>
  );
}
