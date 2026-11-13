import { useCallback, useEffect, useState } from "react";
import {
  ArrowUpRight,
  FolderOpen,
  Layers3,
  LoaderCircle,
  Plus,
} from "./components/ui/icons";
import { Button } from "./components/ui/button";
import { events, Projects, type Project } from "./mygo";
import { Workspace } from "./Workspace";

export function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [openProject, setOpenProject] = useState<Project | null>(null);
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [openingID, setOpeningID] = useState<string | null>(null);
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

  useEffect(() => {
    void refresh(true);
    return events.resourceChanged.on((change) => {
      if (change.resource === "project") {
        void refresh();
      }
    });
  }, [refresh]);

  const createProject = async (event: React.FormEvent) => {
    event.preventDefault();
    if (creating) {
      return;
    }
    setCreating(true);
    try {
      const project = await Projects.createProject(name);
      setName("");
      setOpenProject(project);
      await refresh();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setCreating(false);
    }
  };

  const open = async (id: string) => {
    setOpeningID(id);
    try {
      setOpenProject(await Projects.getProject(id));
      setError("");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setOpeningID(null);
    }
  };

  const renderProjects = () => {
    if (loading) {
      return (
        <div className="loading-row">
          <LoaderCircle className="spin" size={18} />
          正在读取项目
        </div>
      );
    }
    if (projects.length === 0) {
      return (
        <div className="empty-projects">
          <Layers3 size={28} strokeWidth={1.4} />
          <p>还没有项目</p>
          <span>从左侧创建第一块画布</span>
        </div>
      );
    }
    return (
      <div className="project-list" data-testid="project-list">
        {projects.map((project, index) => (
          <button
            className="project-row"
            data-testid={`project-card-${project.id}`}
            type="button"
            key={project.id}
            onClick={() => void open(project.id)}
            disabled={openingID !== null}
          >
            <span className="project-index">
              {String(index + 1).padStart(2, "0")}
            </span>
            <span className="project-row-copy">
              <strong>{project.name}</strong>
              <small>
                视口 {Math.round(project.viewport.zoom * 100)}% ·{" "}
                {Math.round(project.viewport.x)},{" "}
                {Math.round(project.viewport.y)}
              </small>
            </span>
            {openingID === project.id ? (
              <LoaderCircle className="spin" size={17} />
            ) : (
              <ArrowUpRight size={18} />
            )}
          </button>
        ))}
      </div>
    );
  };

  if (openProject) {
    return (
      <Workspace
        key={openProject.id}
        project={openProject}
        onBack={() => {
          setOpenProject(null);
          void refresh();
        }}
      />
    );
  }

  return (
    <main className="project-home">
      <header className="brand-bar">
        <div className="brand-mark" aria-hidden="true">
          <Layers3 size={18} strokeWidth={1.8} />
        </div>
        <span className="brand-name">Kurobako</span>
        <span className="brand-context">本地创作工作区</span>
      </header>

      <section className="project-intro">
        <p className="eyebrow">
          <FolderOpen size={13} strokeWidth={1.8} />
          Projects
        </p>
        <h1>把创作放回画布</h1>
        <p className="intro-copy">
          项目保存在本机，进入无限画布组织素材、节点与生成记录
        </p>
      </section>

      <section className="project-layout">
        <form className="create-panel" onSubmit={createProject}>
          <div className="panel-heading">
            <span className="panel-icon">
              <Plus size={17} strokeWidth={1.9} />
            </span>
            <div>
              <h2>新建项目</h2>
              <p>为这一块画布命名</p>
            </div>
          </div>
          <label className="field-label" htmlFor="project-name-input">
            项目名称
          </label>
          <input
            id="project-name-input"
            data-testid="create-project-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：第一幕"
            maxLength={120}
            autoFocus
          />
          <Button
            className="create-submit"
            data-testid="create-project-submit"
            type="submit"
            variant="primary"
            size="lg"
            disabled={creating}
          >
            {creating ? (
              <LoaderCircle className="spin" size={17} />
            ) : (
              <ArrowUpRight size={17} />
            )}
            创建并进入画布
          </Button>
        </form>

        <section className="projects-panel" aria-labelledby="projects-title">
          <div className="panel-heading list-heading">
            <span className="panel-icon">
              <FolderOpen size={17} strokeWidth={1.8} />
            </span>
            <div>
              <h2 id="projects-title">最近项目</h2>
              <p>{projects.length} 个本地项目</p>
            </div>
          </div>

          {error ? <p className="inline-error">{error}</p> : null}

          {renderProjects()}
        </section>
      </section>
    </main>
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "操作失败，请重试";
}
