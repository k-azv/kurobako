import type { CanvasOverlaySlotProps } from "@/components/shared/workspaceContracts";
import { Canvas, type CanvasProps } from "@/features/canvas/Canvas";
import { canvasStore } from "@/features/canvas/canvasStore";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode, Project } from "@/mygo";
import { createWorkspaceBackend } from "./coordinators";
import { render, waitFor } from "./dom";
import { makeProject } from "./factories";

function installWindowViewport(width: number, height: number): () => void {
  const widthDescriptor = Object.getOwnPropertyDescriptor(window, "innerWidth");
  const heightDescriptor = Object.getOwnPropertyDescriptor(window, "innerHeight");
  const originalWidth = window.innerWidth;
  const originalHeight = window.innerHeight;
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: height,
  });
  return () => {
    if (widthDescriptor) {
      Object.defineProperty(window, "innerWidth", widthDescriptor);
    } else {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: originalWidth,
      });
    }
    if (heightDescriptor) {
      Object.defineProperty(window, "innerHeight", heightDescriptor);
    } else {
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: originalHeight,
      });
    }
  };
}

function installMygoBackend(mygo: unknown): () => void {
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.mygo;
  globals.mygo = mygo;
  return () => {
    if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previous;
  };
}

function defaultCanvasProps(
  projectID: string,
  overrides: Partial<CanvasProps> = {},
): CanvasProps {
  return {
    projectID,
    viewport: { x: 0, y: 0, zoom: 1 },
    taskView: deriveProjectTaskView({ node_latest_tasks: [], list_tasks: [] }),
    pendingTaskActions: {},
    taskActionErrors: {},
    taskActionNotices: {},
    onTaskAction: () => {},
    onDismissTaskActionError: () => {},
    onMove: () => {},
    onNodeProjectionChange: () => {},
    onCanvasReadStateChange: () => {},
    onFocusNode: () => {},
    children: null,
    ...overrides,
  };
}

export interface CanvasHarnessOptions {
  project?: Project;
  nodes: CanvasNode[];
  width?: number;
  height?: number;
  mockCanvasRect?: boolean;
  canvasProps?: Partial<CanvasProps>;
  onOverlaySlot?: (slot: CanvasOverlaySlotProps) => void;
}

export async function renderCanvasHarness(options: CanvasHarnessOptions) {
  const cleanups: Array<() => void> = [];
  const width = options.width ?? 1280;
  const height = options.height ?? 860;
  cleanups.push(installWindowViewport(width, height));

  if (options.mockCanvasRect) {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalRectDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "getBoundingClientRect",
    );
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.classList.contains("ticket-canvas")) {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: width,
          bottom: height,
          width,
          height,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    };
    cleanups.push(() => {
      if (originalRectDesc) {
        Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", originalRectDesc);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "getBoundingClientRect");
      }
    });
  }

  const project = options.project ?? makeProject({ id: "proj-canvas-harness" });
  const backend = createWorkspaceBackend({
    project,
    nodes: options.nodes,
  });
  cleanups.push(installMygoBackend(backend.mygo));

  let latestSlot: CanvasOverlaySlotProps | null = null;
  const userRenderOverlays = options.canvasProps?.renderOverlays;
  const props = defaultCanvasProps(project.id, {
    ...options.canvasProps,
    renderOverlays: (slot) => {
      latestSlot = slot;
      options.onOverlaySlot?.(slot);
      return userRenderOverlays ? userRenderOverlays(slot) : null;
    },
  });

  const view = await render(<Canvas {...props} />);
  await waitFor(
    () => canvasStore.getState().nodes.length === options.nodes.length,
    "canvas harness nodes loaded",
  );

  return {
    view,
    backend,
    project,
    getOverlaySlot: (): CanvasOverlaySlotProps => {
      if (!latestSlot) throw new Error("Canvas overlay slot not captured yet");
      return latestSlot;
    },
    cleanup: () => {
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
    },
  };
}
