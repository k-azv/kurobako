import { act, createRef } from "react";
import { useReactFlow, type ReactFlowInstance } from "@xyflow/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Canvas, type CanvasHandle } from "@/features/canvas/Canvas";
import { deriveProjectTaskView } from "@/lib/taskState";
import type {
  CanvasNode,
  CanvasPastePlacement,
  CopyCanvasSelectionResult,
  PasteCanvasResult,
  Project,
} from "@/mygo";
import { createWorkspaceBackend } from "./coordinators";
import { flushMicrotasks, render, waitFor } from "./dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeProject } from "./factories";
import { registerCleanup } from "../setup";

const emptyTaskView = deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] });

function FlowCapture({ flowRef }: { flowRef: { current: ReactFlowInstance | null } }): null {
  flowRef.current = useReactFlow();
  return null;
}

export function makeClipboardEvent(options: { file?: File }): {
  event: Event;
  wasPrevented: () => boolean;
} {
  const files: File[] = options.file ? [options.file] : [];
  const dataTransfer = {
    files,
    items: files.map((file) => ({
      kind: "file",
      type: file.type,
      getAsFile: () => file,
    })),
    types: files.length > 0 ? ["Files"] : [],
    getData: () => "",
  };
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    configurable: true,
    value: dataTransfer,
  });
  return {
    event,
    wasPrevented: () => event.defaultPrevented,
  };
}

export function installUploadFetch(responseID = "uploaded-node-1") {
  const uploads: Array<{ url: URL; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    uploads.push({ url: new URL(String(input)), body: init?.body });
    return {
      ok: true,
      json: async () => ({ node: { id: responseID } }),
      text: async () => "",
    } as unknown as Response;
  }) as typeof fetch;
  return uploads;
}

export function baseNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: makeNode({
        id: "src-img",
        name: "方图",
        type: "image",
        current_asset_id: "asset-img",
        media: makeMediaPreview({ width: 1000, height: 1000, name: "square.png" }),
      }),
      x: 100,
      y: 120,
      width: 224,
      height: 126,
      z_index: 1,
    }),
    makeCanvasNode({
      node: makeNode({
        id: "tgt-text",
        name: "剧本",
        type: "text",
        node_references: [
          { source_node_id: "src-img", source_type: "image", current_asset_id: "asset-img" },
        ],
      }),
      x: 420,
      y: 120,
      width: 224,
      height: 0,
      z_index: 2,
    }),
  ];
}

export function pastedNodesFixture(projectID: string, seq = 1): CanvasNode[] {
  const suffix = seq === 1 ? "" : `-${seq}`;
  const imgID = `copy${suffix}-img`;
  const textID = `copy${suffix}-text`;
  return [
    makeCanvasNode({
      node: makeNode({
        id: imgID,
        project_id: projectID,
        name: "方图 副本",
        type: "image",
        current_asset_id: "asset-img",
        media: makeMediaPreview({ width: 1000, height: 1000, name: "square.png" }),
      }),
      x: 136,
      y: 156,
      width: 224,
      height: 126,
      z_index: 3 + seq * 2,
    }),
    makeCanvasNode({
      node: makeNode({
        id: textID,
        project_id: projectID,
        name: "剧本 副本",
        type: "text",
        node_references: [
          { source_node_id: imgID, source_type: "image", current_asset_id: "asset-img" },
        ],
      }),
      x: 456,
      y: 156,
      width: 224,
      height: 0,
      z_index: 4 + seq * 2,
    }),
  ];
}

export function installDockLayoutMetrics(): () => Promise<void> {
  const originalResizeObserver = globalThis.ResizeObserver;
  const observers = new Set<{
    callback: ResizeObserverCallback;
    targets: Set<Element>;
  }>();
  globalThis.ResizeObserver = class {
    callback: ResizeObserverCallback;
    targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      observers.add(this);
    }
    observe(target: Element): void {
      this.targets.add(target);
    }
    unobserve(target: Element): void {
      this.targets.delete(target);
    }
    disconnect(): void {
      this.targets.clear();
      observers.delete(this);
    }
  } as typeof ResizeObserver;
  const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
  const originalOffsetHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "offsetHeight",
  );
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: Element) {
      if (this.classList.contains("react-flow") || this.classList.contains("ticket-canvas")) {
        return 1280;
      }
      if (this.classList.contains("react-flow__node")) return 224;
      if (this.classList.contains("react-flow__handle")) return 10;
      return typeof originalOffsetWidth?.get === "function"
        ? originalOffsetWidth.get.call(this)
        : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: Element) {
      if (this.classList.contains("react-flow") || this.classList.contains("ticket-canvas")) {
        return 800;
      }
      if (this.classList.contains("react-flow__node")) return 126;
      if (this.classList.contains("react-flow__handle")) return 10;
      return typeof originalOffsetHeight?.get === "function"
        ? originalOffsetHeight.get.call(this)
        : 0;
    },
  });
  registerCleanup(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    if (originalOffsetWidth) {
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalOffsetWidth);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth;
    }
    if (originalOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalOffsetHeight);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
    }
  });

  return async () => {
    for (let pass = 0; pass < 3; pass += 1) {
      await act(async () => {
        for (const observer of Array.from(observers)) {
          const targets = Array.from(observer.targets);
          if (targets.length === 0) continue;
          observer.callback(
            targets.map((target) => {
              const width = target.classList.contains("react-flow__handle") ? 10 : 224;
              const height = target.classList.contains("react-flow__handle") ? 10 : 126;
              const rect = {
                x: 0,
                y: 0,
                left: 0,
                top: 0,
                right: width,
                bottom: height,
                width,
                height,
                toJSON: () => ({}),
              };
              return {
                target,
                contentRect: rect,
                borderBoxSize: [{ inlineSize: width, blockSize: height }],
                contentBoxSize: [{ inlineSize: width, blockSize: height }],
                devicePixelContentBoxSize: [{ inlineSize: width, blockSize: height }],
              } as ResizeObserverEntry;
            }),
            observer as unknown as ResizeObserver,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  };
}

export interface MountClipboardOptions {
  project?: Project;
  nodes?: CanvasNode[];
  nativeToken?: string | "unavailable";
  clipboardMediaPaths?: string[];
  pasteResult?: PasteCanvasResult;
  pasteError?: Error;
  duplicateError?: Error;
  reloadErrorAfterPaste?: Error;
}

export async function mountClipboardCanvas(options: MountClipboardOptions = {}) {
  const project = options.project ?? makeProject({ id: "proj-1", name: "复制粘贴测试" });
  let currentNodes = structuredClone(options.nodes ?? baseNodes());
  let nativeToken = options.nativeToken ?? "tok-1";
  let copyError: Error | null = null;
  let copyCount = 0;
  let pasteCount = 0;
  const pasteCalls: Array<{ projectID: string; token: string; placement: CanvasPastePlacement }> =
    [];
  const copyCalls: Array<{ projectID: string; nodeIDs: string[] }> = [];
  const duplicateCalls: Array<{
    projectID: string;
    nodeIDs: string[];
    offsetX: number;
    offsetY: number;
  }> = [];
  const clearCalls: string[] = [];
  const createMediaCalls: Array<{ projectID: string; path: string; x: number; y: number }> = [];
  const replaceMediaCalls: Array<{ nodeID: string; path: string }> = [];
  let dupSeq = 0;
  let readTokenCalls = 0;
  let readMediaCalls = 0;
  let failNextReload = false;

  const backend = createWorkspaceBackend({
    project,
    nodes: currentNodes,
    handle: async (method, args) => {
      switch (method) {
        case "Projects.GetCanvas":
          if (failNextReload && options.reloadErrorAfterPaste) {
            failNextReload = false;
            throw options.reloadErrorAfterPaste;
          }
          return { project: structuredClone(project), nodes: structuredClone(currentNodes) };
        case "Projects.CopyCanvasSelection": {
          const projectID = String(args[0]);
          const nodeIDs = args[1] as string[];
          copyCalls.push({ projectID, nodeIDs });
          if (copyError) throw copyError;
          copyCount += 1;
          const token = `tok-${copyCount}`;
          if (nativeToken !== "unavailable") nativeToken = token;
          const result: CopyCanvasSelectionResult = {
            token,
            node_count: nodeIDs.length,
            primary_node_name:
              currentNodes.find((item) => item.node.id === nodeIDs[0])?.node.name ?? "",
            bounds: { x: 100, y: 120, width: 544, height: 224 },
          };
          return result;
        }
        case "Projects.PasteCanvasClipboard": {
          const projectID = String(args[0]);
          const token = String(args[1]);
          const placement = args[2] as CanvasPastePlacement;
          pasteCalls.push({ projectID, token, placement });
          if (options.pasteError) throw options.pasteError;
          pasteCount += 1;
          const result = options.pasteResult ?? {
            nodes: pastedNodesFixture(projectID, pasteCount),
            skipped_node_count: 0,
            skipped_asset_count: 0,
            skipped_reference_count: 0,
          };
          currentNodes = [...currentNodes, ...result.nodes];
          if (options.reloadErrorAfterPaste) failNextReload = true;
          return structuredClone(result);
        }
        case "Projects.DuplicateCanvasSelection": {
          const projectID = String(args[0]);
          const nodeIDs = args[1] as string[];
          const offsetX = Number(args[2]);
          const offsetY = Number(args[3]);
          duplicateCalls.push({ projectID, nodeIDs, offsetX, offsetY });
          if (options.duplicateError) throw options.duplicateError;
          dupSeq += 1;
          const result: PasteCanvasResult = {
            nodes: nodeIDs.map((sourceID, index) => {
              const source = currentNodes.find((entry) => entry.node.id === sourceID);
              const baseName = source?.node.name ?? sourceID;
              return makeCanvasNode({
                node: makeNode({
                  id: `dup-${dupSeq}-${sourceID}`,
                  project_id: projectID,
                  name: `${baseName} 副本`,
                  type: source?.node.type ?? "image",
                  current_asset_id: source?.node.current_asset_id ?? "",
                  media: source?.node.media,
                }),
                x: (source?.x ?? 100) + offsetX,
                y: (source?.y ?? 120) + offsetY,
                width: source?.width ?? 224,
                height: source?.height ?? 126,
                z_index: currentNodes.length + index + 1,
              });
            }),
            skipped_node_count: 0,
            skipped_asset_count: 0,
            skipped_reference_count: 0,
          };
          currentNodes = [...currentNodes, ...result.nodes];
          return structuredClone(result);
        }
        case "Projects.ClearCanvasClipboard":
          clearCalls.push(String(args[0]));
          return undefined;
        case "MediaFiles.ReadCanvasClipboardToken":
          readTokenCalls += 1;
          if (nativeToken === "unavailable") {
            throw new Error("unexpected call MediaFiles.ReadCanvasClipboardToken");
          }
          return nativeToken;
        case "MediaFiles.ReadClipboardMedia":
          readMediaCalls += 1;
          return options.clipboardMediaPaths ?? [];
        case "Projects.CreateCanvasNodeFromMediaFile":
          createMediaCalls.push({
            projectID: String(args[0]),
            path: String(args[1]),
            x: Number(args[2]),
            y: Number(args[3]),
          });
          return { node: { id: "external-media-node" } };
        case "Nodes.SetNodeMediaFromFile":
          replaceMediaCalls.push({ nodeID: String(args[0]), path: String(args[1]) });
          return undefined;
        case "Assets.ImageUploadURL":
          return "http://127.0.0.1:4567/upload?token=secret";
        case "Nodes.ListNodeVersions":
          return [];
        default:
          return undefined;
      }
    },
  });

  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = backend.mygo;
  registerCleanup(() => {
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });

  const canvasRef = createRef<CanvasHandle>();
  const flowRef: { current: ReactFlowInstance | null } = { current: null };
  const moves: unknown[] = [];
  const renderCanvas = (activeProjectID: string) => (
    <TooltipProvider>
      <Canvas
        ref={canvasRef}
        projectID={activeProjectID}
        viewport={project.viewport}
        taskView={emptyTaskView}
        pendingTaskActions={{}}
        taskActionErrors={{}}
        taskActionNotices={{}}
        onTaskAction={() => {}}
        onDismissTaskActionError={() => {}}
        onMove={(_event, next) => moves.push(next)}
        onNodeProjectionChange={() => {}}
        onCanvasReadStateChange={() => {}}
        onFocusNode={() => {}}
      >
        <FlowCapture flowRef={flowRef} />
      </Canvas>
    </TooltipProvider>
  );

  const view = await render(renderCanvas(project.id));
  await waitFor(() => Boolean(document.querySelector('[data-id="src-img"]')), "canvas mounted");

  return {
    project,
    view,
    canvasRef,
    flowRef,
    moves,
    pasteCalls,
    copyCalls,
    duplicateCalls,
    clearCalls,
    createMediaCalls,
    replaceMediaCalls,
    getReadTokenCalls: () => readTokenCalls,
    getReadMediaCalls: () => readMediaCalls,
    setNativeToken: (next: string | "unavailable") => {
      nativeToken = next;
    },
    setCopyError: (next: Error | null) => {
      copyError = next;
    },
    switchProject: async (nextProjectID: string) => {
      await view.rerender(renderCanvas(nextProjectID));
      await flushMicrotasks(4);
    },
  };
}
