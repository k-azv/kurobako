import { createElement } from "react";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import { Workspace } from "@/features/workspace/Workspace";
import type { CanvasNode, NodeDraft, Project, TaskSummary, Viewport } from "@/mygo";
import { registerCleanup } from "../setup";
import { render, type RenderedView } from "./dom";
import { makeDraft, makeProject } from "./factories";

export interface FakeMygoRuntime {
  call: (method: string, ...args: unknown[]) => Promise<unknown>;
  on: (event: string, listener: (payload: unknown) => void) => () => void;
}

export interface WorkspaceBackendOptions {
  project?: Project;
  nodes?: CanvasNode[];
  tasks?: TaskSummary[];
  drafts?: Record<string, NodeDraft>;
  handle?: (method: string, args: unknown[]) => unknown | Promise<unknown>;
}

export function createWorkspaceBackend(options: WorkspaceBackendOptions = {}) {
  const project = options.project ?? makeProject();
  const nodes = options.nodes ?? [];
  const tasks = options.tasks ?? [];
  const drafts = options.drafts ?? {};
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const mygo: FakeMygoRuntime = {
    call: async (method: string, ...args: unknown[]) => {
      calls.push({ method, args });
      if (options.handle) {
        const handled = await options.handle(method, args);
        if (handled !== undefined) return handled;
      }
      switch (method) {
        case "Projects.GetCanvas":
          return { project: structuredClone(project), nodes: structuredClone(nodes) };
        case "Projects.GetCanvasPositions":
          return [];
        case "Projects.UpdateViewport":
          return { viewport: structuredClone(args[1] as Viewport) };
        case "Generation.ListProjectTasks":
          return structuredClone(tasks);
        case "Generation.ListModels":
          return [];
        case "Assets.RegisterMediaOrigin":
          return undefined;
        case "Nodes.GetNode": {
          const found = nodes.find((entry) => entry.node.id === args[0])?.node;
          if (!found) throw new Error(`node not found: ${String(args[0])}`);
          return structuredClone(found);
        }
        case "Nodes.GetNodeDraft":
          return structuredClone(drafts[String(args[0])] ?? makeDraft());
        case "Nodes.ValidateNodeDraft":
        case "Nodes.ValidateNodeConfig":
          return { valid: true, errors: [], warnings: [] };
        case "Undo.Undo":
        case "Undo.UndoNodeConfig":
        case "Undo.UndoCommand":
          return {
            applied: false,
            state: { project_id: project.id, can_undo: false, depth: 0 },
          };
        default:
          throw new Error(`unexpected call ${method}`);
      }
    },
    on: (event: string, listener: (payload: unknown) => void) => {
      const bucket = listeners.get(event) ?? new Set<(payload: unknown) => void>();
      bucket.add(listener);
      listeners.set(event, bucket);
      return () => {
        bucket.delete(listener);
      };
    },
  };

  return {
    project,
    mygo,
    calls,
    emit: (event: string, payload: unknown) => {
      for (const listener of Array.from(listeners.get(event) ?? [])) listener(payload);
    },
  };
}

export async function mountWorkspace(options: {
  mygo: FakeMygoRuntime;
  project?: Project;
  onBack?: () => void;
}): Promise<RenderedView> {
  const project = options.project ?? makeProject();
  const onBack = options.onBack ?? (() => {});
  const globals = Object.assign(globalThis, { mygo: options.mygo });
  const restoreMygo = () => {
    if ((globals as { mygo?: unknown }).mygo === options.mygo) {
      Reflect.deleteProperty(globals, "mygo");
    }
  };
  const unregisterMygo = registerCleanup(restoreMygo);
  let view: RenderedView;
  try {
    view = await render(
      createElement(ProviderManagerProvider, null, createElement(Workspace, { project, onBack })),
    );
  } catch (cause) {
    unregisterMygo();
    restoreMygo();
    throw cause;
  }
  const originalUnmount = view.unmount;
  return {
    ...view,
    unmount: async () => {
      try {
        await originalUnmount();
      } finally {
        unregisterMygo();
        restoreMygo();
      }
    },
  };
}
