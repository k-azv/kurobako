import { createElement } from "react";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { Workspace } from "@/features/workspace/Workspace";
import type { CanvasNode, NodeConfig, Project, TaskSummary, Viewport } from "@/mygo";
import { registerCleanup } from "../setup";
import { render, type RenderedView } from "./dom";
import { makeConfig, makeProject } from "./factories";

export interface FakeMygoRuntime {
  call: (method: string, ...args: unknown[]) => Promise<unknown>;
  on: (event: string, listener: (payload: unknown) => void) => () => void;
}

export interface WorkspaceBackendOptions {
  project?: Project;
  nodes?: CanvasNode[];
  tasks?: TaskSummary[];
  configs?: Record<string, NodeConfig>;
  handle?: (method: string, args: unknown[]) => unknown | Promise<unknown>;
}

export function createWorkspaceBackend(options: WorkspaceBackendOptions = {}) {
  const project = options.project ?? makeProject();
  const nodes = options.nodes ?? [];
  const tasks = options.tasks ?? [];
  const configs = options.configs ?? {};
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
          return {
            project: structuredClone(project),
            nodes: structuredClone(nodes),
            groups: [],
          };
        case "Projects.GetCanvasPositions":
        case "Projects.GetCanvasLayouts":
          return [];
        case "Projects.UpdateViewport":
          return { viewport: structuredClone(args[1] as Viewport) };
        case "Generation.GetProjectTasksSnapshot": {
          const cloned = structuredClone(tasks);
          return { list_tasks: cloned, node_latest_tasks: cloned };
        }
        case "Generation.ListBatchTasks":
          return structuredClone(tasks.filter((item) => item.batch_id === args[0]));
        case "Generation.AttachTextTaskStream":
          return {
            attached: false,
            task_id: String(args[0]),
            node_id: "",
            phase: "closed",
            snapshot_seq: 0,
            text: "",
            reasoning: "",
            started_at: 0,
          };
        case "Generation.ListModels":
          return [];
        case "Generation.GetProvidersState":
          return { status: "ready", providers: [] };
        case "Generation.GetRegistryCatalog":
          return { presets: [], builtin_media_models: [], media_protocols: [], llm_protocols: [] };
        case "Assets.RegisterMediaOrigin":
          return undefined;
        case "Nodes.GetNode": {
          const found = nodes.find((entry) => entry.node.id === args[0])?.node;
          if (!found) throw new Error(`node not found: ${String(args[0])}`);
          return structuredClone(found);
        }
        case "Nodes.GetNodeConfig":
          return structuredClone(configs[String(args[0])] ?? makeConfig());
        case "Nodes.PreviewConfigOverwrite": {
          const config = configs[String(args[0])] ?? makeConfig();
          const target = args[1] as { kind?: string; version_id?: string } | undefined;
          const versionMatch = /(\d+)$/.exec(target?.version_id ?? "");
          const versionNumber = versionMatch ? Number(versionMatch[1]) : 1;
          const summary = {
            provider_id: config.provider_id,
            provider_name: config.provider_name,
            model_id: config.model_id,
            model_display_name: config.model_id,
            model_status: config.model_id ? "available" : "",
            input_mode: config.input_mode,
          };
          return {
            needs_confirm:
              config.prompt.length > 0 ||
              config.references.some((slot) => slot.kind === "independent_asset"),
            basis: { revision: config.revision, wire_signature: "[]" },
            source_kind: target?.kind ?? "version",
            ...(target?.kind === "saved_prompt"
              ? { source_name: "测试提示词" }
              : { version_number: versionNumber }),
            before_model: summary,
            after_model: summary,
            model_changed: false,
            prompt_before: config.prompt,
            prompt_after: config.prompt,
            prompt_changed: false,
            changed_parameter_keys: [],
            preserved_wire_count: config.references.filter(
              (slot) => slot.kind === "node_reference",
            ).length,
            replaced: [],
            added: [],
            skipped: [],
          };
        }
        case "Undo.State":
          return { project_id: project.id, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 };
        case "Undo.Undo":
        case "Undo.Redo":
        case "Undo.UndoCommand":
          return {
            applied: false,
            state: {
              project_id: project.id,
              can_undo: false,
              depth: 0,
              can_redo: false,
              redo_depth: 0,
            },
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
      createElement(SettingsModalProvider, null, createElement(Workspace, { project, onBack })),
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
