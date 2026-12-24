import { act } from "react";
import type { CanvasGroup, CanvasNode, Node, NodeVersion, Position, UndoResult } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./coordinators";
import { pressKey, setInput, waitFor, type RenderedView } from "./dom";
import { makeCanvasNode, makeNode, makeProject } from "./factories";

export const project = makeProject({ name: "画布节点搜索" });

export function baseNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: makeNode({ id: "node-low", name: "雨夜-镜头3", type: "image" }),
      x: 80,
      y: 400,
      z_index: 1,
    }),
    makeCanvasNode({
      node: makeNode({ id: "node-other", name: "晴天参考", type: "image" }),
      x: 520,
      y: 400,
      z_index: 2,
    }),
    makeCanvasNode({
      node: makeNode({ id: "node-side", name: "雨夜-镜头2", type: "image" }),
      x: 520,
      y: 100,
      z_index: 3,
    }),
    makeCanvasNode({
      node: makeNode({ id: "node-top", name: "雨夜-镜头1", type: "image" }),
      x: 80,
      y: 100,
      z_index: 4,
    }),
  ];
}

interface MountOptions {
  nodes?: CanvasNode[];
  groups?: CanvasGroup[];
  versions?: NodeVersion[];
  undoResult?: () => UndoResult | undefined;
}

export async function mountSearchWorkspace(options: MountOptions = {}) {
  let canvasNodes = options.nodes ?? baseNodes();
  let canvasGroups = options.groups ?? [];
  const versions = options.versions ?? [];
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      if (method === "Projects.GetCanvas") {
        return {
          project: structuredClone(project),
          nodes: structuredClone(canvasNodes),
          groups: structuredClone(canvasGroups),
        };
      }
      if (method === "Nodes.GetNode") {
        const found = canvasNodes.find((entry) => entry.node.id === String(args[0]))?.node;
        if (!found) throw new Error(`node not found: ${String(args[0])}`);
        return structuredClone(found);
      }
      if (method === "Nodes.RenameNode") {
        const nodeID = String(args[0]);
        const trimmed = String(args[1]).trim();
        let updated: Node | null = null;
        canvasNodes = canvasNodes.map((entry) => {
          if (entry.node.id !== nodeID) return entry;
          updated = { ...entry.node, name: trimmed || "图片节点", name_is_auto: trimmed === "" };
          return { ...entry, node: updated };
        });
        if (!updated) throw new Error(`node not found: ${nodeID}`);
        return structuredClone(updated);
      }
      if (method === "Nodes.ListNodeVersions") return structuredClone(versions);
      if (method === "Library.ListLibrary")
        return { folders: [], asset_items: [], prompts: [], design_sheets: [] };
      if (method === "Assets.ListProjectAssets") return [];
      if (method === "App.GetLocaleSettings") {
        return {
          chosen_locale: "zh-Hans",
          effective_locale: "zh-Hans",
          supported_locales: [{ tag: "zh-Hans", autonym: "简体中文" }],
        };
      }
      if (method === "Projects.UpdateNodePositions") {
        const positions = args[1] as Position[];
        canvasNodes = canvasNodes.map((entry) => {
          const position = positions.find((candidate) => candidate.id === entry.node.id);
          if (!position) return entry;
          return { ...entry, x: position.x, y: position.y, z_index: position.z_index };
        });
        return [];
      }
      if (method === "Undo.Undo") {
        return structuredClone(
          options.undoResult?.() ?? {
            applied: false,
            state: { project_id: project.id, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
          },
        );
      }
      return undefined;
    },
  });
  const view = await mountWorkspace({ mygo: backend.mygo, project });
  await waitFor(() => Boolean(document.querySelector(".react-flow__node")), "canvas nodes");
  return {
    view,
    backend,
    replaceNodes: (next: CanvasNode[]) => {
      canvasNodes = next;
    },
    currentNodes: () => canvasNodes,
    replaceGroups: (next: CanvasGroup[]) => {
      canvasGroups = next;
    },
    currentGroups: () => canvasGroups,
  };
}

export function canvasElement(view: RenderedView): HTMLElement {
  const element = view.container.querySelector<HTMLElement>(".ticket-canvas");
  if (!element) throw new Error("missing canvas");
  return element;
}

export function selectedNodeIDs(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node.selected"))
    .map((element) => element.dataset.id ?? "")
    .sort();
}

export function viewportOf(view: RenderedView): { x: number; y: number; zoom: number } {
  const workspace = view.byTestID("workspace");
  return {
    x: Number(workspace.dataset.viewportX),
    y: Number(workspace.dataset.viewportY),
    zoom: Number(workspace.dataset.viewportZoom),
  };
}

export function viewportTransform(view: RenderedView): string {
  const viewport = view.container.querySelector<HTMLElement>(".react-flow__viewport");
  if (!viewport) throw new Error("missing viewport element");
  return viewport.style.transform;
}

export function expectCenteredOn(
  view: RenderedView,
  nodeX: number,
  nodeY: number,
  width = 224,
  height = 126,
): void {
  const expectedX = 250 - (nodeX + width / 2);
  const expectedY = 250 - (nodeY + height / 2);
  const viewport = viewportOf(view);
  if (viewport.zoom !== 1) throw new Error(`unexpected zoom: ${viewport.zoom}`);
  if (Math.abs(viewport.x - expectedX) > 0.01 || Math.abs(viewport.y - expectedY) > 0.01) {
    throw new Error(`unexpected workspace viewport: ${JSON.stringify(viewport)}`);
  }
  const match = /^translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\) scale\(([\d.]+)\)$/.exec(
    viewportTransform(view),
  );
  if (
    !match ||
    Math.abs(Number(match[1]) - expectedX) > 0.01 ||
    Math.abs(Number(match[2]) - expectedY) > 0.01 ||
    Math.abs(Number(match[3]) - 1) > 0.001
  ) {
    throw new Error(`unexpected viewport transform: ${viewportTransform(view)}`);
  }
}

export async function panCanvasWithWheel(view: RenderedView, deltaY = 200): Promise<void> {
  const pane = view.container.querySelector<HTMLElement>(".react-flow__pane");
  if (!pane) throw new Error("missing flow pane");
  const before = viewportTransform(view);
  await act(async () => {
    pane.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY,
        clientX: 200,
        clientY: 200,
      }),
    );
  });
  await waitFor(() => viewportTransform(view) !== before, "wheel pans viewport");
}

export async function dispatchNativeInput(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function nodeAttribute(view: RenderedView, nodeID: string, name: string): string | null {
  return view.container
    .querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeID}"] .canvas-node`)
    ?.getAttribute(name) ?? null;
}

export async function pressCtrlF(target: EventTarget): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", {
    key: "f",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

export async function renameNodeViaUI(view: RenderedView, nodeID: string, name: string): Promise<void> {
  const label = view.byTestID(`node-name-label-floating-${nodeID}`);
  label.focus();
  await act(async () => {
    label.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  });
  const editor = view.byTestID<HTMLInputElement>(`node-name-input-floating-${nodeID}`);
  await waitFor(() => document.activeElement === editor, "rename input focus");
  await setInput(editor, name);
  await pressKey(editor, "Enter");
  await waitFor(
    () => view.queryTestID(`node-name-input-floating-${nodeID}`) === null,
    "rename commit",
  );
}
