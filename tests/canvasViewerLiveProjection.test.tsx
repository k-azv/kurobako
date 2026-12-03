import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import type { ViewerMedia } from "@/features/media/MediaViewer";
import type { MediaPreview, NodeVersion } from "@/mygo";

let MediaViewer: typeof import("@/features/media/MediaViewer").MediaViewer;
let projectViewerMedia: typeof import("@/features/canvas/canvasViewerProjection").projectViewerMedia;
let projectViewerVersions: typeof import("@/features/canvas/canvasViewerProjection").projectViewerVersions;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ MediaViewer } = await import("@/features/media/MediaViewer"));
  ({ projectViewerMedia, projectViewerVersions } = await import(
    "@/features/canvas/canvasViewerProjection"
  ));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function preview(versionNumber: number): MediaPreview {
  return {
    duration_ms: 0,
    fps: 0,
    name: `版本 ${versionNumber}`,
    mime_type: "image/png",
    media_url: `/versions/${versionNumber}.png`,
    size_bytes: 1,
    width: 640,
    height: 360,
    has_metadata: true,
  };
}

function version(id: string, versionNumber: number): NodeVersion {
  return {
    id,
    project_id: "project",
    node_id: "node",
    task_id: `task-${id}`,
    version_number: versionNumber,
    output_asset_id: `asset-${id}`,
    created_at: versionNumber,
    selected: false,
    media: preview(versionNumber),
  };
}

function canvasNode(
  versionCount: number,
  selectedVersionID: string,
  taskLocked: boolean,
): CanvasFlowNode {
  return {
    id: "node",
    type: "image",
    position: { x: 0, y: 0 },
    data: {
      name: "镜头 A",
      currentAssetID: `asset-${selectedVersionID}`,
      media: preview(Number(selectedVersionID.slice(1))),
      revision: 1,
      versionCount,
      selectedVersionID,
      taskLocked,
    },
  };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
}

async function press(target: HTMLElement, key: string) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await settle();
}

function byTestID(testID: string) {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

describe("canvas viewer live projection", () => {
  test("keeps the preview fixed while task completion updates selection, lock, and versions", async () => {
    const twoVersions = [version("v1", 1), version("v2", 2)];
    const threeVersions = [...twoVersions, version("v3", 3)];
    const initialNode = canvasNode(2, "v2", true);
    const initial = projectViewerMedia(
      {
        nodeID: "node",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: preview(1),
        versionID: "v1",
        selectedVersionID: "v2",
        versions: twoVersions,
        taskLocked: true,
      },
      [initialNode],
    )!;
    const { createRoot } = await import("react-dom/client");
    const container = document.body.appendChild(document.createElement("div"));
    let root: Root | undefined = createRoot(container);
    const render = async (value: ViewerMedia) => {
      await act(async () =>
        root!.render(
          <MediaViewer
            value={value}
            close={() => {}}
            exportMedia={() => {}}
            exportState={{ status: "idle" }}
            versionSwitchFlow={{
              onRequestSwitchVersion: async () => ({ apply: null }),
              onPreviewVersionConfig: async () => ({
                basis: { revision: 0, wires: [] },
                preview: null,
              }),
              onRetryVersionConfig: async () => ({ status: "applied", message: "" }),
              onRetryVersionCanvasReload: async () => ({ status: "applied", message: "" }),
            }}
          />,
        ),
      );
      await settle();
    };
    try {
      await render(initial);
      expect(byTestID("viewer-version-status")?.textContent).toContain("V1 / 共 2 版");
      expect(Boolean(byTestID("viewer-use-version"))).toBe(false);

      const completed = projectViewerVersions(
        projectViewerMedia(initial, [canvasNode(3, "v3", false)])!,
        "node",
        threeVersions,
      )!;
      await render(completed);

      expect(byTestID("viewer-version-status")?.textContent).toContain("V1 / 共 3 版");
      expect(byTestID("media-viewer-stage")?.textContent).not.toContain("版本 3");
      expect(Boolean(byTestID("viewer-use-version"))).toBe(true);

      await press(byTestID("media-viewer-stage")!, "ArrowRight");
      await press(byTestID("media-viewer-stage")!, "ArrowRight");
      expect(byTestID("viewer-version-status")?.textContent).toContain("V3 / 共 3 版");
      expect(byTestID("viewer-version-selected")?.textContent).toContain("当前选用");
      expect(Boolean(byTestID("viewer-use-version"))).toBe(false);
    } finally {
      await act(async () => root?.unmount());
      root = undefined;
      container.remove();
    }
  });
});
