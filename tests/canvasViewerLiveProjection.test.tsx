import { describe, expect, test } from "bun:test";
import { MediaViewer, type ViewerMedia } from "@/features/media/MediaViewer";
import {
  projectCanvasNodes,
  sameCanvasNodeProjections,
} from "@/components/shared/workspaceContracts";
import { projectViewerMedia, projectViewerVersions } from "@/features/canvas/canvasProjectors";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { flushMicrotasks, pressKey, render } from "./helpers/dom";
import { makeMediaPreview, makeVersion } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const preview = (versionNumber: number, name = `版本 ${versionNumber}`) =>
  makeMediaPreview({
    name,
    media_url: `/versions/${versionNumber}.png`,
    size_bytes: 2048,
    width: 640,
    height: 360,
  });

const flowNode = (
  versionCount: number,
  selectedVersionID: string,
  taskLocked: boolean,
): CanvasFlowNode => ({
  id: "node",
  type: "image",
  position: { x: 0, y: 0 },
  data: {
    name: "镜头 A",
    currentAssetID: `asset-${selectedVersionID}`,
    media: preview(Number(selectedVersionID.slice(1))),
    layoutWidth: 224,
    layoutHeight: 126,
    revision: 1,
    versionCount,
    selectedVersionID,
    taskLocked,
  },
});

const viewerElement = (value: ViewerMedia) => (
  <MediaViewer
    value={value}
    close={() => {}}
    exportMedia={() => {}}
    exportState={{ status: "idle" }}
    versionSwitchFlow={{
      onRequestSwitchVersion: async () => ({ apply: null }),
      onPreviewVersionConfig: async () => ({ basis: { revision: 0, wire_signature: "[]" }, preview: null }),
      onRetryVersionConfig: async () => ({ status: "applied", message: "" }),
      onRetryVersionCanvasReload: async () => ({ status: "applied", message: "" }),
    }}
  />
);

describe("canvas node and viewer live projection", () => {
  test("projects live canvas identity data and ignores geometry-only changes", () => {
    const media = preview(1, "雨夜街道.png");
    const projection = projectCanvasNodes([
      { id: "node-scene", type: "image", data: { name: "雨夜街道", media } },
      { id: "node-empty", type: "video", data: { name: "镜头 03" } },
    ]);
    expect(projection.size).toBe(2);
    expect(projection.get("node-scene")).toEqual({ name: "雨夜街道", kind: "image", media });
    expect(projection.get("node-empty")).toEqual({ name: "镜头 03", kind: "video", media: null });

    const scene = preview(1, "场景.png");
    const prev = projectCanvasNodes([
      { id: "node-scene", type: "image", data: { name: "雨夜街道", media: scene } },
    ]);
    const dragged = projectCanvasNodes([
      {
        id: "node-scene",
        type: "image",
        data: { name: "雨夜街道", media: preview(1, "场景.png") },
      },
    ]);
    const renamed = projectCanvasNodes([
      { id: "node-scene", type: "image", data: { name: "站台远景", media: scene } },
    ]);
    expect(sameCanvasNodeProjections(prev, dragged)).toBe(true);
    expect(sameCanvasNodeProjections(prev, renamed)).toBe(false);
  });

  test("keeps viewer preview fixed while task completion updates selection, lock, and versions", async () => {
    const twoVersions = [1, 2].map((num) =>
      makeVersion({ id: `v${num}`, version_number: num, created_at: num, media: preview(num) }),
    );
    const threeVersions = [
      ...twoVersions,
      makeVersion({ id: "v3", version_number: 3, created_at: 3, media: preview(3) }),
    ];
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
      [flowNode(2, "v2", true)],
    )!;

    const view = await render(viewerElement(initial));
    await flushMicrotasks(2);
    expect(view.byTestID("viewer-version-status").textContent).toContain("V1 / 共 2 版");
    expect(view.queryTestID("viewer-use-version")).toBeNull();

    const completed = projectViewerVersions(
      projectViewerMedia(initial, [flowNode(3, "v3", false)])!,
      "node",
      threeVersions,
    )!;
    await view.rerender(viewerElement(completed));
    await flushMicrotasks(2);
    expect(view.byTestID("viewer-version-status").textContent).toContain("V1 / 共 3 版");
    expect(view.byTestID("media-viewer-stage").textContent).not.toContain("版本 3");
    expect(view.queryTestID("viewer-use-version")).not.toBeNull();

    await pressKey(view.byTestID("media-viewer-stage"), "ArrowRight");
    await pressKey(view.byTestID("media-viewer-stage"), "ArrowRight");
    await flushMicrotasks(2);
    expect(view.byTestID("viewer-version-status").textContent).toContain("V3 / 共 3 版");
    expect(view.byTestID("viewer-version-selected").textContent).toContain("当前选用");
    expect(view.queryTestID("viewer-use-version")).toBeNull();
  });
});
