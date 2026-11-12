import { Canvas } from "./Canvas";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Panel,
  useReactFlow,
  type Viewport as FlowViewport,
} from "@xyflow/react";
import {
  ArrowLeft,
  Check,
  CircleAlert,
  LoaderCircle,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
} from "lucide-react";
import { events, Projects, type Project, type Viewport } from "./mygo";

type SaveStatus = "pending" | "saved" | "error";

declare global {
  interface Window {
    kurobakoFlushPending?: () => Promise<void>;
  }
}

export function Workspace({
  project,
  onBack,
}: {
  project: Project;
  onBack: () => void;
}) {
  const [name, setName] = useState(project.name);
  const [viewport, setViewport] = useState<Viewport>(project.viewport);
  const [status, setStatus] = useState<SaveStatus>("saved");
  const [saveError, setSaveError] = useState("");
  const [leaving, setLeaving] = useState(false);

  const canvasFlush = useRef<() => Promise<void>>(async () => {});
  const nameRef = useRef(project.name);
  const viewportRef = useRef(project.viewport);
  const persisted = useRef({
    name: project.name,
    viewport: project.viewport,
  });
  const revision = useRef(0);
  const savedRevision = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSave = useRef<Promise<boolean> | null>(null);
  const rerun = useRef(false);
  const applyViewportRef = useRef<((next: Viewport) => void) | null>(null);

  const saveSnapshot = useCallback(async () => {
    const currentRevision = revision.current;
    const nextName = nameRef.current;
    const nextViewport = viewportRef.current;
    setStatus("pending");

    try {
      if (nextName !== persisted.current.name) {
        const renamed = await Projects.renameProject(project.id, nextName);
        persisted.current.name = renamed.name;
        if (nameRef.current === nextName) {
          nameRef.current = renamed.name;
          setName(renamed.name);
        }
      }
      if (!sameViewport(nextViewport, persisted.current.viewport)) {
        const updated = await Projects.updateViewport(project.id, nextViewport);
        persisted.current.viewport = updated.viewport;
      }
      if (
        nameRef.current !== persisted.current.name ||
        !sameViewport(viewportRef.current, persisted.current.viewport)
      ) {
        rerun.current = true;
      }
      savedRevision.current = currentRevision;
      setSaveError("");
      setStatus(
        revision.current === currentRevision && !rerun.current
          ? "saved"
          : "pending",
      );
      return true;
    } catch (cause) {
      setSaveError(errorMessage(cause));
      setStatus("error");
      return false;
    }
  }, [project.id]);

  const flushNow = useCallback(async (): Promise<boolean> => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    while (true) {
      if (activeSave.current) {
        rerun.current = true;
      }
      const save = activeSave.current ?? saveSnapshot();
      activeSave.current = save;
      const saved = await save;
      if (activeSave.current === save) {
        activeSave.current = null;
      }
      if (!saved) {
        return false;
      }
      if (!rerun.current && revision.current === savedRevision.current) {
        return true;
      }
      rerun.current = false;
    }
  }, [saveSnapshot]);

  const markDirty = useCallback(() => {
    revision.current += 1;
    setStatus("pending");
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
    }
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      void flushNow();
    }, 420);
  }, [flushNow]);

  useEffect(() => {
    return events.resourceChanged.on((change) => {
      if (change.resource !== "project" || change.id !== project.id) {
        return;
      }
      if (
        activeSave.current ||
        saveTimer.current ||
        revision.current !== savedRevision.current
      ) {
        return;
      }
      void Projects.getProject(project.id).then((latest) => {
        if (
          activeSave.current ||
          saveTimer.current ||
          revision.current !== savedRevision.current
        ) {
          return;
        }
        if (latest.name !== persisted.current.name) {
          persisted.current.name = latest.name;
          nameRef.current = latest.name;
          setName(latest.name);
        }
        if (!sameViewport(latest.viewport, persisted.current.viewport)) {
          persisted.current.viewport = latest.viewport;
          viewportRef.current = latest.viewport;
          setViewport(latest.viewport);
          applyViewportRef.current?.(latest.viewport);
        }
      });
    });
  }, [project.id]);

  useEffect(() => {
    window.kurobakoFlushPending = async () => {
      try {
        await canvasFlush.current();
        const saved = await flushNow();
        if (!saved) {
          throw new Error("项目仍有未保存的变更");
        }
      } catch (cause) {
        setSaveError(errorMessage(cause));
        setStatus("error");
        throw cause;
      }
    };
    return () => {
      delete window.kurobakoFlushPending;
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
      }
    };
  }, [flushNow]);

  const commitName = () => {
    if (nameRef.current !== persisted.current.name) {
      void flushNow();
    }
  };

  const move = (_event: MouseEvent | TouchEvent | null, next: FlowViewport) => {
    if (sameViewport(next, viewportRef.current)) {
      return;
    }
    const value = { x: next.x, y: next.y, zoom: next.zoom };
    viewportRef.current = value;
    setViewport(value);
    markDirty();
  };

  const back = async () => {
    setLeaving(true);
    try {
      await canvasFlush.current();
      const saved = await flushNow();
      if (saved) {
        onBack();
      }
    } catch (cause) {
      setSaveError(errorMessage(cause));
      setStatus("error");
    } finally {
      setLeaving(false);
    }
  };

  return (
    <main
      className="workspace"
      data-testid="workspace"
      data-project-id={project.id}
      data-viewport-x={viewport.x.toFixed(4)}
      data-viewport-y={viewport.y.toFixed(4)}
      data-viewport-zoom={viewport.zoom.toFixed(4)}
    >
      <header className="workspace-bar">
        <button
          className="icon-button"
          data-testid="back-to-projects"
          type="button"
          onClick={() => void back()}
          disabled={leaving}
          aria-label="返回项目列表"
          title="返回项目列表"
        >
          {leaving ? (
            <LoaderCircle className="spin" size={18} />
          ) : (
            <ArrowLeft size={18} />
          )}
        </button>

        <div className="project-title-edit">
          <Pencil size={14} strokeWidth={1.8} aria-hidden="true" />
          <input
            data-testid="project-name"
            aria-label="项目名称"
            value={name}
            onChange={(event) => {
              const next = event.target.value;
              setName(next);
              nameRef.current = next;
              markDirty();
            }}
            onBlur={commitName}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.currentTarget.blur();
              }
            }}
            maxLength={120}
          />
        </div>

        <span className="toolbar-spacer" />

        <span className="zoom-readout" data-testid="zoom-level">
          {Math.round(viewport.zoom * 100)}%
        </span>

        <div
          className="save-status"
          data-testid="save-status"
          data-state={status}
          aria-live="polite"
        >
          {status === "pending" ? (
            <>
              <LoaderCircle className="spin" size={15} />
              待保存
            </>
          ) : null}
          {status === "saved" ? (
            <>
              <Check size={15} />
              已保存
            </>
          ) : null}
          {status === "error" ? (
            <>
              <CircleAlert size={15} />
              <span title={saveError}>保存失败</span>
              <button
                data-testid="retry-save"
                type="button"
                onClick={() => void flushNow()}
              >
                <RotateCcw size={13} />
                重试
              </button>
            </>
          ) : null}
        </div>
      </header>

      <section className="canvas-frame">
        <Canvas
          projectID={project.id}
          viewport={project.viewport}
          onMove={move}
          registerFlush={(fn) => {
            canvasFlush.current = fn;
          }}
        >
          <CanvasZoomControls
            onRegisterViewportSync={(fn) => {
              applyViewportRef.current = fn;
            }}
          />
        </Canvas>
        <div className="canvas-edge-label" aria-hidden="true">
          无限画布
        </div>
      </section>
    </main>
  );
}

function CanvasZoomControls({
  onRegisterViewportSync,
}: {
  onRegisterViewportSync: (fn: (next: Viewport) => void) => void;
}) {
  const { zoomIn, zoomOut, setViewport } = useReactFlow();
  useEffect(() => {
    onRegisterViewportSync((next) => {
      void setViewport(next);
    });
  }, [onRegisterViewportSync, setViewport]);
  return (
    <Panel position="bottom-right" className="canvas-zoom-controls">
      <button
        type="button"
        data-testid="zoom-out"
        onClick={() => void zoomOut()}
        aria-label="缩小"
        title="缩小"
      >
        <Minus size={16} />
      </button>
      <button
        type="button"
        data-testid="zoom-in"
        onClick={() => void zoomIn()}
        aria-label="放大"
        title="放大"
      >
        <Plus size={16} />
      </button>
    </Panel>
  );
}

function sameViewport(first: Viewport | FlowViewport, second: Viewport | FlowViewport) {
  return (
    Math.abs(first.x - second.x) < 0.001 &&
    Math.abs(first.y - second.y) < 0.001 &&
    Math.abs(first.zoom - second.zoom) < 0.0001
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "保存失败，请重试";
}
