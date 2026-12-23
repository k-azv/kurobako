import { act } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import { createStore } from "zustand/vanilla";
import type { CanvasOverlaySlotProps } from "@/components/shared/workspaceContracts";
import { Canvas } from "@/features/canvas/Canvas";
import { canvasStore } from "@/features/canvas/canvasStore";
import {
  MultiSelectionContext,
  VersionSelectorContext,
  type ExpandedVersionStoreState,
} from "@/features/canvas/contexts";
import { VersionSelector } from "@/features/canvas/nodes/VersionSelector";
import { isValidVersionDropPoint } from "@/features/canvas/useVersionDragBranch";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode, CreateCanvasNodeFromVersionResult, NodeVersion } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, dispatchPointer, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import {
  makeCanvasNode,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { installFakeClock } from "./helpers/fakeTimers";
import { registerCleanup } from "./setup";

afterEach(() => {
  resetLocaleForTest();
});

const PANE_RECT: DOMRect = {
  x: 0,
  y: 0,
  left: 0,
  top: 0,
  right: 1200,
  bottom: 800,
  width: 1200,
  height: 800,
  toJSON: () => ({}),
};

function stubPaneGeometry(target: HTMLElement | null) {
  if (!target) return () => {};
  const original = target.getBoundingClientRect;
  target.getBoundingClientRect = () => PANE_RECT;
  return () => {
    target.getBoundingClientRect = original;
  };
}

function stubElementsFromPoint(resolve: (clientX: number, clientY: number) => Element[]) {
  const doc = document as Document & {
    elementsFromPoint?: (clientX: number, clientY: number) => Element[];
  };
  const original = doc.elementsFromPoint;
  doc.elementsFromPoint = (clientX: number, clientY: number) => resolve(clientX, clientY);
  return () => {
    if (original === undefined) Reflect.deleteProperty(doc, "elementsFromPoint");
    else doc.elementsFromPoint = original;
  };
}

function mountDragCanvas(options: {
  nodes: CanvasNode[];
  versions: NodeVersion[];
  lockedNodeIDs?: ReadonlySet<string>;
  onBranch?: (args: {
    projectID: string;
    sourceNodeID: string;
    versionID: string;
    x: number;
    y: number;
  }) => Promise<CreateCanvasNodeFromVersionResult>;
}) {
  const project = makeProject({ viewport: { x: 0, y: 0, zoom: 1 } });
  const canvasNodes = options.nodes.map((entry) => structuredClone(entry));
  const branchCalls: Array<{
    projectID: string;
    sourceNodeID: string;
    versionID: string;
    x: number;
    y: number;
  }> = [];
  const moveCalls: Array<{ x: number; y: number; zoom: number }> = [];
  const viewerOpenCalls: string[] = [];
  let lastViewerID: string | null = null;
  let createdCount = 0;

  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      if (method === "Nodes.ListNodeVersions") {
        return structuredClone(options.versions);
      }
      if (method === "Projects.GetCanvas") {
        return { project: structuredClone(project), nodes: structuredClone(canvasNodes) };
      }
      if (method === "Projects.CreateCanvasNodeFromVersion") {
        const call = {
          projectID: String(args[0]),
          sourceNodeID: String(args[1]),
          versionID: String(args[2]),
          x: Number(args[3]),
          y: Number(args[4]),
        };
        branchCalls.push(call);
        let result: CreateCanvasNodeFromVersionResult;
        if (options.onBranch) {
          result = await options.onBranch(call);
        } else {
          createdCount += 1;
          const version = options.versions.find((entry) => entry.id === call.versionID)!;
          const source = canvasNodes.find((entry) => entry.node.id === call.sourceNodeID)!;
          result = {
            node: makeCanvasNode({
              node: makeNode({
                id: `branch-${createdCount}`,
                type: source.node.type,
                name: `${source.node.name} V${version.version_number}`,
                name_is_auto: true,
                type_locked: true,
                media: version.media,
                current_asset_id: version.output_asset_id,
                version_count: 0,
                selected_version_id: "",
              }),
              x: call.x,
              y: call.y,
              width: 224,
              height: 126,
            }),
            config_restored: true,
            skipped_removed_count: 0,
            skipped_removed_names: [],
            skipped_unwired_text_count: 0,
            skipped_unwired_text_names: [],
          };
        }
        canvasNodes.push(structuredClone(result.node));
        return result;
      }
      return undefined;
    },
  });

  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = backend.mygo;
  registerCleanup(() => {
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });

  let slot: CanvasOverlaySlotProps | null = null;
  const viewPromise = render(
    <Canvas
      projectID={project.id}
      viewport={project.viewport}
      taskView={deriveProjectTaskView([], options.lockedNodeIDs ?? new Set())}
      pendingTaskActions={{}}
      taskActionErrors={{}}
      taskActionNotices={{}}
      onTaskAction={() => {}}
      onDismissTaskActionError={() => {}}
      onMove={(_event, next) => {
        moveCalls.push(next);
      }}
      onNodeProjectionChange={() => {}}
      onCanvasReadStateChange={() => {}}
      onFocusNode={() => {}}
      renderOverlays={(nextSlot) => {
        slot = nextSlot;
        const nextViewerID = nextSlot.viewer?.versionID ?? null;
        if (nextViewerID && nextViewerID !== lastViewerID) {
          viewerOpenCalls.push(nextViewerID);
        }
        lastViewerID = nextViewerID;
        return null;
      }}
    >
      {null}
    </Canvas>,
  );

  return {
    branchCalls,
    moveCalls,
    viewerOpenCalls,
    getSlot: () => slot!,
    ready: async () => {
      const view = await viewPromise;
      await waitFor(
        () =>
          Boolean(slot) &&
          options.nodes.every((entry) =>
            Boolean(document.querySelector(`[data-id="${entry.node.id}"]`)),
          ),
        "drag canvas ready",
      );
      const canvasRoot = view.container.querySelector<HTMLElement>(".ticket-canvas");
      const pane = view.container.querySelector<HTMLElement>(".react-flow__pane");
      registerCleanup(stubPaneGeometry(canvasRoot));
      registerCleanup(stubPaneGeometry(pane));
      return { view, canvasRoot: canvasRoot!, pane: pane! };
    },
  };
}

async function pointerClick(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  });
}

function makeVersionContext(
  expandedNodeID: string | null,
  onStartVersionDrag: () => void,
) {
  const expandedStore = createStore<ExpandedVersionStoreState>(() => ({ expandedNodeID }));
  return {
    expandedStore,
    setExpandedNodeID: (next: string | null) => expandedStore.setState({ expandedNodeID: next }),
    onRequestSwitchVersion: async () => ({ apply: null }),
    onPreviewVersionConfig: async () => ({
      basis: { revision: 0, wire_signature: "[]" },
      preview: null,
    }),
    onApplyVersionConfig: async () => ({ status: "applied" as const, message: "" }),
    onBranchVersion: async () => ({ status: "failed" as const, message: "" }),
    onStartVersionDrag,
    onDeleteVersion: async () => ({ remaining: [], collapsed: true }),
    onRetryVersionConfig: async () => ({ status: "write-failed" as const, message: "" }),
    onRetryVersionCanvasReload: async () => ({ status: "reload-failed" as const, message: "" }),
    onOpenVersionViewer: () => {},
    onVersionListChange: () => {},
    onAudioDrawerResize: () => {},
  };
}

async function attemptNoGhostDrag(
  view: { queryTestID: (id: string) => HTMLElement | null },
  target: HTMLElement,
  pointerId: number,
  button = 0,
): Promise<void> {
  await dispatchPointer(target, "pointerdown", { button, pointerId, clientX: 10, clientY: 10 });
  await dispatchPointer(window, "pointermove", { pointerId, clientX: 60, clientY: 60 });
  expect(view.queryTestID("version-drag-ghost")).toBeNull();
  await dispatchPointer(window, "pointerup", { pointerId, clientX: 60, clientY: 60 });
}

describe("version direct drag branch to canvas", () => {
  test("preserves click switch within 5px and activates portrait ghost drag past 5px with centered drop, silent clean feedback, and open selector", async () => {
    setLocaleForTest("zh-Hans");
    const landscapeMedia = makeMediaPreview({
      width: 1600,
      height: 900,
      media_url: "/landscape-v1.png",
      name: "landscape-v1.png",
    });
    const portraitMedia = makeMediaPreview({
      width: 900,
      height: 1600,
      media_url: "/portrait-v2.png",
      name: "portrait-v2.png",
    });
    const squareMedia = makeMediaPreview({
      width: 1000,
      height: 1000,
      media_url: "/square-v3.png",
      name: "square-v3.png",
    });
    const versions: NodeVersion[] = [
      makeVersion({
        id: "v1",
        node_id: "src-1",
        version_number: 1,
        output_asset_id: "a-v1",
        selected: true,
        media: landscapeMedia,
      }),
      makeVersion({
        id: "v2",
        node_id: "src-1",
        version_number: 2,
        output_asset_id: "a-v2",
        selected: false,
        media: portraitMedia,
      }),
      makeVersion({
        id: "v3",
        node_id: "src-1",
        version_number: 3,
        output_asset_id: "a-v3",
        selected: false,
        media: squareMedia,
      }),
    ];
    const sourceNode = makeCanvasNode({
      node: makeNode({
        id: "src-1",
        type: "image",
        name: "分镜一",
        media: landscapeMedia,
        current_asset_id: "a-v1",
        version_count: 3,
        selected_version_id: "v1",
      }),
      x: 100,
      y: 100,
      width: 224,
      height: 126,
    });
    const otherNode = makeCanvasNode({
      node: makeNode({
        id: "other-1",
        type: "image",
        name: "目标位节点",
        media: landscapeMedia,
        current_asset_id: "a-other",
        version_count: 1,
        selected_version_id: "",
      }),
      x: 500,
      y: 260,
      width: 224,
      height: 126,
    });

    const harness = mountDragCanvas({ nodes: [sourceNode, otherNode], versions });
    const { view, pane } = await harness.ready();
    registerCleanup(stubElementsFromPoint(() => [pane]));

    await click(view.byTestID("version-trigger-src-1"));
    await waitFor(
      () => Boolean(view.container.querySelector('[data-version-id="v2"]')),
      "strip expanded",
    );
    const v2Thumb = view.container.querySelector<HTMLElement>(
      '[data-version-id="v2"] .version-thumbnail-select',
    )!;
    const v3Thumb = view.container.querySelector<HTMLElement>(
      '[data-version-id="v3"] .version-thumbnail-select',
    )!;

    // 移动 <= 5px 不激活拖出态，完整保留单击 600ms 切换确认与双击大查看器
    const clock = installFakeClock();
    await dispatchPointer(v2Thumb, "pointerdown", { button: 0, pointerId: 1, clientX: 50, clientY: 50 });
    await dispatchPointer(window, "pointermove", { pointerId: 1, clientX: 53, clientY: 54 });
    expect(view.queryTestID("version-drag-ghost")).toBeNull();
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: 1, clientX: 53, clientY: 54 });
    await pointerClick(v2Thumb);
    await clock.advance(500);
    expect(view.queryTestID("version-switch-dialog")).toBeNull();
    await clock.advance(150);
    await waitFor(() => Boolean(view.queryTestID("version-switch-dialog")), "switch dialog after <=5px click");
    await pressKey(document.activeElement ?? window, "Escape");
    await waitFor(() => !view.queryTestID("version-switch-dialog"), "switch dialog closed");

    // 移动 <= 5px 后双击仍打开大查看器预览
    await dispatchPointer(v2Thumb, "pointerdown", { button: 0, pointerId: 11, clientX: 50, clientY: 50 });
    await dispatchPointer(window, "pointermove", { pointerId: 11, clientX: 52, clientY: 51 });
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: 11, clientX: 52, clientY: 51 });
    await act(async () => {
      v2Thumb.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, detail: 2 }));
    });
    expect(harness.viewerOpenCalls).toEqual(["v2"]);
    await act(async () => {
      harness.getSlot().setViewer(null);
    });
    harness.viewerOpenCalls.length = 0;

    // 超过 5px 激活拖出：取消待触发 600ms 切换计时器、渲染暗室幽灵卡、吞掉松手 click/dblclick
    await pointerClick(v2Thumb);
    await dispatchPointer(v2Thumb, "pointerdown", { button: 0, pointerId: 2, clientX: 50, clientY: 50 });
    await dispatchPointer(window, "pointermove", { pointerId: 2, clientX: 56, clientY: 50 });

    const ghost = view.byTestID("version-drag-ghost");
    expect(ghost.getAttribute("data-version-drag-ghost")).toBe("true");
    expect(ghost.textContent).toContain("V2");
    expect(ghost.querySelector("img")).not.toBeNull();
    expect(view.queryTestID("version-context-menu")).toBeNull();

    // 释放在其他已有节点上方仍判定为有效画布落点并居中偏移（9:16 竖图）
    const otherCard = document.querySelector<HTMLElement>('[data-canvas-main-card="other-1"]')!;
    stubElementsFromPoint(() => [ghost, otherCard, pane]);
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 2, clientX: 600, clientY: 320 }));
      v2Thumb.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      v2Thumb.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, detail: 2 }));
    });
    await clock.advance(700);
    await waitFor(() => harness.branchCalls.length === 1, "portrait branch created");

    const portraitHeight = 224 * (1600 / 900);
    expect(harness.branchCalls[0]).toMatchObject({ sourceNodeID: "src-1", versionID: "v2" });
    expect(harness.branchCalls[0]!.x).toBeCloseTo(600 - 112, 5);
    expect(harness.branchCalls[0]!.y).toBeCloseTo(320 - portraitHeight / 2, 5);
    expect(view.queryTestID("version-drag-ghost")).toBeNull();
    expect(view.queryTestID("version-switch-dialog")).toBeNull();
    expect(harness.viewerOpenCalls).toEqual([]);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(view.queryTestID("version-strip-src-1")).not.toBeNull();
    expect(harness.moveCalls).toEqual([]);

    // 连续拖出 V3（方图）前先打开版本右键菜单，确认激活拖出自动关闭右键菜单且原选择器保持开启
    await act(async () => {
      v3Thumb.closest("[data-version-id]")!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }),
      );
    });
    await waitFor(() => Boolean(view.queryTestID("version-context-menu")), "context menu open");
    stubElementsFromPoint(() => [pane]);
    await flushMicrotasks(1);
    await dispatchPointer(v3Thumb, "pointerdown", { button: 0, pointerId: 3, clientX: 60, clientY: 60 });
    await dispatchPointer(window, "pointermove", { pointerId: 3, clientX: 80, clientY: 90 });
    expect(view.queryTestID("version-context-menu")).toBeNull();
    expect(view.byTestID("version-drag-ghost").textContent).toContain("V3");
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: 3, clientX: 700, clientY: 400 });
    await waitFor(() => harness.branchCalls.length === 2, "square branch created");
    expect(harness.branchCalls[1]!.x).toBeCloseTo(700 - 112, 5);
    expect(harness.branchCalls[1]!.y).toBeCloseTo(400 - 112, 5);
    expect(canvasStore.getState().toolMode).toBe("select");
  });

  test("drags audio drawer rows (including selected & task-locked) with waveform ghost, centered 224x64 drop, and caveat notice", async () => {
    setLocaleForTest("zh-Hans");
    const audioMedia = makeMediaPreview({
      mime_type: "audio/mpeg",
      media_url: "/audio-v2.mp3",
      width: 0,
      height: 0,
      duration_ms: 4000,
    });
    const versions: NodeVersion[] = [
      makeVersion({
        id: "av1",
        node_id: "aud-1",
        version_number: 1,
        output_asset_id: "aa1",
        selected: true,
        media: audioMedia,
      }),
      makeVersion({
        id: "av2",
        node_id: "aud-1",
        version_number: 2,
        output_asset_id: "aa2",
        selected: false,
        media: audioMedia,
      }),
    ];
    const audioNode = makeCanvasNode({
      node: makeNode({
        id: "aud-1",
        type: "audio",
        name: "旁白",
        media: audioMedia,
        current_asset_id: "aa1",
        version_count: 2,
        selected_version_id: "av1",
      }),
      x: 40,
      y: 40,
      width: 224,
      height: 64,
    });

    const harness = mountDragCanvas({
      nodes: [audioNode],
      versions,
      lockedNodeIDs: new Set(["aud-1"]),
      onBranch: async (call) => ({
        node: makeCanvasNode({
          node: makeNode({
            id: "aud-branch-1",
            type: "audio",
            name: "旁白 V1",
            name_is_auto: true,
            type_locked: true,
            media: audioMedia,
            current_asset_id: "aa1",
            version_count: 0,
            selected_version_id: "",
          }),
          x: call.x,
          y: call.y,
          width: 224,
          height: 64,
        }),
        config_restored: false,
        config_fallback_reason: "metadata_missing",
        skipped_removed_count: 0,
        skipped_removed_names: [],
        skipped_unwired_text_count: 0,
        skipped_unwired_text_names: [],
      }),
    });
    const { view, pane } = await harness.ready();
    registerCleanup(stubElementsFromPoint(() => [pane]));

    await click(view.byTestID("version-trigger-aud-1"));
    await waitFor(
      () => Boolean(view.container.querySelector('[data-version-id="av1"]')),
      "audio drawer expanded",
    );
    const av1Row = view.container.querySelector<HTMLElement>('[data-version-id="av1"]')!;

    // 当前选用版本 + 任务锁定态仍允许拖出音频行并展示波形幽灵卡
    await dispatchPointer(av1Row, "pointerdown", {
      button: 0,
      pointerId: 10,
      clientX: 30,
      clientY: 30,
    });
    await dispatchPointer(window, "pointermove", { pointerId: 10, clientX: 36, clientY: 30 });
    const ghost = view.byTestID("version-drag-ghost");
    expect(ghost.textContent).toContain("V1");
    expect(ghost.querySelector("img")).toBeNull();
    expect(ghost.querySelectorAll(".rounded-micro").length).toBe(12);

    await dispatchPointer(window, "pointerup", { pointerId: 10, clientX: 400, clientY: 200 });
    await waitFor(() => harness.branchCalls.length === 1, "audio branch created");
    expect(harness.branchCalls[0]).toMatchObject({
      sourceNodeID: "aud-1",
      versionID: "av1",
      x: 400 - 112,
      y: 200 - 32,
    });
    expect(view.queryTestID("audio-version-drawer-aud-1")).not.toBeNull();

    // 默认配置回退时复用画布底部可点击轻提示
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "fallback notice shown");
    const notice = view.byTestID("canvas-notice");
    expect(notice.tagName).toBe("BUTTON");
    expect(notice.textContent).toBe("已将 V1 拉出为独立节点「旁白 V1」（元数据缺失，已使用默认配置）");
  });

  test("gates out micro-buttons, non-primary button, hand/space modes, missing media, and multi-selection lock", async () => {
    const media = makeMediaPreview({
      width: 1600,
      height: 900,
      media_url: "/img.png",
      name: "img.png",
    });
    const audioMedia = makeMediaPreview({
      mime_type: "audio/mpeg",
      media_url: "/aud.mp3",
      width: 0,
      height: 0,
      duration_ms: 3000,
    });
    const imgVersions: NodeVersion[] = [
      makeVersion({ id: "iv1", node_id: "img-1", version_number: 1, selected: true, media }),
      makeVersion({ id: "iv2", node_id: "img-1", version_number: 2, selected: false, media }),
    ];
    const audVersions: NodeVersion[] = [
      makeVersion({
        id: "av1",
        node_id: "aud-1",
        version_number: 1,
        selected: true,
        media: audioMedia,
      }),
      makeVersion({
        id: "av2",
        node_id: "aud-1",
        version_number: 2,
        selected: false,
        media: audioMedia,
      }),
    ];
    const harness = mountDragCanvas({
      nodes: [
        makeCanvasNode({
          node: makeNode({
            id: "img-1",
            type: "image",
            name: "图",
            media,
            version_count: 2,
            selected_version_id: "iv1",
          }),
        }),
      ],
      versions: imgVersions,
    });
    const { view } = await harness.ready();
    await click(view.byTestID("version-trigger-img-1"));
    await waitFor(
      () => Boolean(view.container.querySelector('[data-version-id="iv2"]')),
      "img strip ready",
    );

    const v2Thumb = view.container.querySelector<HTMLElement>(
      '[data-version-id="iv2"] .version-thumbnail-select',
    )!;
    const applyBtn = view.byTestID("version-apply-iv2");
    const deleteBtn = view.byTestID("version-delete-iv2");
    const collapseBtn = view.byTestID("version-collapse-img-1");

    for (const [index, target] of [applyBtn, deleteBtn, collapseBtn].entries()) {
      await attemptNoGhostDrag(view, target, 20 + index);
    }

    // 右键按下、hand 模式与 Space 准模式均不触发拖出
    await attemptNoGhostDrag(view, v2Thumb, 29, 2);

    await act(async () => canvasStore.getState().setToolMode("hand"));
    await attemptNoGhostDrag(view, v2Thumb, 30);

    await act(async () => {
      canvasStore.getState().setToolMode("select");
      canvasStore.getState().setSpacePanActive(true);
    });
    await attemptNoGhostDrag(view, v2Thumb, 31);
    await act(async () => canvasStore.getState().setSpacePanActive(false));
    await view.unmount();

    // 音频播放微按钮不触发拖出，且多选锁定时 VersionSelector 拒绝调用 onStartVersionDrag
    let dragStartCount = 0;
    const audBackend = createWorkspaceBackend({
      project: makeProject(),
      nodes: [],
      handle: async (method) => {
        if (method === "Nodes.ListNodeVersions") return audVersions;
        return undefined;
      },
    });
    const globals = globalThis as Record<string, unknown>;
    const prevMygo = globals.mygo;
    globals.mygo = audBackend.mygo;
    registerCleanup(() => {
      if (prevMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = prevMygo;
    });
    const audView = await render(
      <MultiSelectionContext value={new Set(["aud-1", "other"])}>
        <VersionSelectorContext value={makeVersionContext("aud-1", () => (dragStartCount += 1))}>
          <VersionSelector
            nodeID="aud-1"
            kind="audio"
            versionCount={2}
            selectedVersionID="av1"
            taskLocked={false}
            placement="audio"
          />
        </VersionSelectorContext>
      </MultiSelectionContext>,
    );
    await waitFor(
      () => Boolean(audView.queryTestID("version-audio-play-av2")),
      "audio play button mounted",
    );
    await dispatchPointer(audView.byTestID("version-audio-play-av2"), "pointerdown", {
      button: 0,
      pointerId: 40,
      clientX: 10,
      clientY: 10,
    });
    const av2Row = audView.container.querySelector<HTMLElement>('[data-version-id="av2"]')!;
    await dispatchPointer(av2Row, "pointerdown", { button: 0, pointerId: 41, clientX: 10, clientY: 10 });
    expect(dragStartCount).toBe(0);
    await audView.unmount();

    // 图片/视频内联版本条展开飞行过渡期间（data-transitioning="true"）不触发拖出
    let transitionDragStarts = 0;
    const imgBackend = createWorkspaceBackend({
      project: makeProject(),
      nodes: [],
      handle: async (method) => {
        if (method === "Nodes.ListNodeVersions") return imgVersions;
        return undefined;
      },
    });
    globals.mygo = imgBackend.mygo;
    const originalOffsetWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetWidth",
    );
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains("version-strip")) return 120;
        return originalOffsetWidth?.get ? originalOffsetWidth.get.call(this) : 0;
      },
    });
    try {
      const transitionView = await render(
        <VersionSelectorContext value={makeVersionContext(null, () => (transitionDragStarts += 1))}>
          <VersionSelector
            nodeID="img-1"
            kind="image"
            versionCount={2}
            selectedVersionID="iv1"
            taskLocked={false}
          />
        </VersionSelectorContext>,
      );
      await click(transitionView.byTestID("version-trigger-img-1"));
      await waitFor(
        () =>
          transitionView.queryTestID("version-strip-img-1")?.getAttribute("data-transitioning") ===
          "true",
        "inline strip transitioning",
      );
      const transitioningThumb = transitionView.container.querySelector<HTMLElement>(
        '[data-version-id="iv2"] .version-thumbnail-select',
      )!;
      await dispatchPointer(transitioningThumb, "pointerdown", {
        button: 0,
        pointerId: 42,
        clientX: 10,
        clientY: 10,
      });
      expect(transitionDragStarts).toBe(0);
    } finally {
      if (originalOffsetWidth) {
        Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalOffsetWidth);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "offsetWidth");
      }
    }
  });

  test("rejects drops outside pane or over blocking chrome/overlays/selectors", async () => {
    const media = makeMediaPreview({
      width: 1600,
      height: 900,
      media_url: "/img.png",
      name: "img.png",
    });
    const versions: NodeVersion[] = [
      makeVersion({ id: "v1", node_id: "src-1", version_number: 1, selected: true, media }),
      makeVersion({ id: "v2", node_id: "src-1", version_number: 2, selected: false, media }),
    ];
    const harness = mountDragCanvas({
      nodes: [
        makeCanvasNode({
          node: makeNode({
            id: "src-1",
            type: "image",
            name: "图",
            media,
            version_count: 2,
            selected_version_id: "v1",
          }),
        }),
      ],
      versions,
    });
    const { view, canvasRoot, pane } = await harness.ready();

    const blockingSelectors = [
      ["div", { "data-version-selector": "true" }],
      ["div", { class: "node-configuration" }],
      ["div", { class: "canvas-toolbar" }],
      ["div", { class: "canvas-view-controls" }],
      ["div", { class: "workspace-top-hud" }],
      ["button", { "data-testid": "workspace-settings-button" }],
      ["div", { class: "canvas-search-bar" }],
      ["div", { class: "ui-menu-popup" }],
      ["div", { class: "canvas-bottom-feedback" }],
      ["div", { role: "dialog" }],
      ["div", { role: "menu" }],
      ["div", { class: "ui-popover" }],
      ["div", { class: "ui-select-popup" }],
      ["div", { class: "ui-combobox-popup" }],
      ["div", { class: "library-backdrop" }],
      ["div", { class: "media-viewer" }],
      ["div", { class: "text-editor-window" }],
      ["div", { class: "version-dialog-viewport" }],
    ] as const;

    const cleanupElements: HTMLElement[] = [];
    registerCleanup(() => {
      for (const el of cleanupElements) el.remove();
    });

    for (const [tag, attrs] of blockingSelectors) {
      const el = document.createElement(tag);
      for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
      canvasRoot.appendChild(el);
      cleanupElements.push(el);
      const restore = stubElementsFromPoint(() => [el, pane]);
      expect(isValidVersionDropPoint(canvasRoot, 200, 200)).toBe(false);
      restore();
      el.remove();
    }

    // 落在 .react-flow__pane 矩形之外无效
    const restorePane = stubElementsFromPoint(() => [pane]);
    expect(isValidVersionDropPoint(canvasRoot, 1300, 200)).toBe(false);
    expect(isValidVersionDropPoint(canvasRoot, 200, -10)).toBe(false);

    // 通过真实拖拽释放到版本选择器上时静默取消且零写入
    await click(view.byTestID("version-trigger-src-1"));
    await waitFor(
      () => Boolean(view.container.querySelector('[data-version-id="v2"]')),
      "strip ready",
    );
    const v2Thumb = view.container.querySelector<HTMLElement>(
      '[data-version-id="v2"] .version-thumbnail-select',
    )!;
    const selector = v2Thumb.closest<HTMLElement>("[data-version-selector]")!;
    stubElementsFromPoint(() => [selector, pane]);
    await dispatchPointer(v2Thumb, "pointerdown", {
      button: 0,
      pointerId: 50,
      clientX: 40,
      clientY: 40,
    });
    await dispatchPointer(window, "pointermove", { pointerId: 50, clientX: 80, clientY: 80 });
    expect(view.queryTestID("version-drag-ghost")).not.toBeNull();
    await dispatchPointer(window, "pointerup", { pointerId: 50, clientX: 80, clientY: 80 });
    expect(view.queryTestID("version-drag-ghost")).toBeNull();
    expect(harness.branchCalls).toEqual([]);
    restorePane();
  });

  test("arbitrates Escape and Space in real Canvas capture phase, suppresses post-cancel clicks, and cancels on blur/pointercancel/hand/unmount", async () => {
    setLocaleForTest("zh-Hans");
    const media = makeMediaPreview({
      width: 1600,
      height: 900,
      media_url: "/img.png",
      name: "img.png",
    });
    const audioMedia = makeMediaPreview({
      mime_type: "audio/mpeg",
      media_url: "/aud.mp3",
      width: 0,
      height: 0,
      duration_ms: 5000,
    });
    const imgVersions: NodeVersion[] = [
      makeVersion({ id: "v1", node_id: "src-1", version_number: 1, selected: true, media }),
      makeVersion({ id: "v2", node_id: "src-1", version_number: 2, selected: false, media }),
    ];
    const harness = mountDragCanvas({
      nodes: [
        makeCanvasNode({
          node: makeNode({
            id: "src-1",
            type: "image",
            name: "图",
            media,
            version_count: 2,
            selected_version_id: "v1",
          }),
        }),
      ],
      versions: imgVersions,
    });
    const { view, canvasRoot, pane } = await harness.ready();
    registerCleanup(stubElementsFromPoint(() => [pane]));
    const clock = installFakeClock();

    await act(async () => harness.getSlot().setConfigurationNode("src-1"));
    await click(view.byTestID("version-trigger-src-1"));
    await waitFor(
      () => Boolean(view.container.querySelector('[data-version-id="v2"]')),
      "strip ready",
    );
    const v2Thumb = view.container.querySelector<HTMLElement>(
      '[data-version-id="v2"] .version-thumbnail-select',
    )!;

    // 1. 拖出期间按 Escape：仅静默取消拖出，原版本选择器与生成面板保持打开；移回原缩略图松手不误弹确认框或查看器
    await dispatchPointer(v2Thumb, "pointerdown", {
      button: 0,
      pointerId: 60,
      clientX: 40,
      clientY: 40,
    });
    await dispatchPointer(window, "pointermove", { pointerId: 60, clientX: 80, clientY: 80 });
    expect(view.queryTestID("version-drag-ghost")).not.toBeNull();
    let escapeBubbleReached = false;
    const onEscapeBubble = () => {
      escapeBubbleReached = true;
    };
    canvasRoot.addEventListener("keydown", onEscapeBubble);
    await pressKey(v2Thumb, "Escape");
    canvasRoot.removeEventListener("keydown", onEscapeBubble);
    expect(escapeBubbleReached).toBe(false);
    expect(view.queryTestID("version-drag-ghost")).toBeNull();
    expect(harness.getSlot().configurationNode).toBe("src-1");
    expect(view.queryTestID("version-strip-src-1")).not.toBeNull();

    // 指针仍在按住状态移回原缩略图松手 + 合成 click / dblclick
    await dispatchPointer(window, "pointermove", { pointerId: 60, clientX: 40, clientY: 40 });
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 60, clientX: 40, clientY: 40 }));
      v2Thumb.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      v2Thumb.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, detail: 2 }));
    });
    await clock.advance(700);
    expect(view.queryTestID("version-switch-dialog")).toBeNull();
    expect(harness.viewerOpenCalls).toEqual([]);
    expect(harness.branchCalls).toEqual([]);

    // 2. 缩略图持焦时拖出按 Space：仅取消拖出，不触发抓手准模式，松手不误弹
    await flushMicrotasks(1);
    await act(async () => v2Thumb.focus());
    await dispatchPointer(v2Thumb, "pointerdown", {
      button: 0,
      pointerId: 61,
      clientX: 40,
      clientY: 40,
    });
    await dispatchPointer(window, "pointermove", { pointerId: 61, clientX: 80, clientY: 80 });
    await pressKey(v2Thumb, " ");
    expect(view.queryTestID("version-drag-ghost")).toBeNull();
    expect(canvasStore.getState().spacePanActive).toBe(false);
    expect(canvasRoot.dataset.canvasTool).toBe("select");
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 61, clientX: 40, clientY: 40 }));
      v2Thumb.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await clock.advance(700);
    expect(view.queryTestID("version-switch-dialog")).toBeNull();

    // 3. blur / pointercancel / 工具模式切 hand 均静默取消且零写入；切 hand 取消后松手同样吞掉 click
    await flushMicrotasks(1);
    await dispatchPointer(v2Thumb, "pointerdown", {
      button: 0,
      pointerId: 62,
      clientX: 40,
      clientY: 40,
    });
    await dispatchPointer(window, "pointermove", { pointerId: 62, clientX: 80, clientY: 80 });
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(view.queryTestID("version-drag-ghost")).toBeNull();

    await dispatchPointer(v2Thumb, "pointerdown", {
      button: 0,
      pointerId: 63,
      clientX: 40,
      clientY: 40,
    });
    await dispatchPointer(window, "pointermove", { pointerId: 63, clientX: 80, clientY: 80 });
    await dispatchPointer(window, "pointercancel", { pointerId: 63 });
    expect(view.queryTestID("version-drag-ghost")).toBeNull();

    await flushMicrotasks(1);
    await dispatchPointer(v2Thumb, "pointerdown", {
      button: 0,
      pointerId: 64,
      clientX: 40,
      clientY: 40,
    });
    await dispatchPointer(window, "pointermove", { pointerId: 64, clientX: 80, clientY: 80 });
    await act(async () => canvasStore.getState().setToolMode("hand"));
    expect(view.queryTestID("version-drag-ghost")).toBeNull();
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 64, clientX: 40, clientY: 40 }));
      v2Thumb.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await clock.advance(700);
    expect(view.queryTestID("version-switch-dialog")).toBeNull();
    expect(harness.branchCalls).toEqual([]);

    // 释放于无效区域（无 dblclick）后下一个宏任务必须解除点击抑制，避免吞掉后续程序化或无障碍 click
    await dispatchPointer(v2Thumb, "pointerdown", {
      button: 0,
      pointerId: 65,
      clientX: 40,
      clientY: 40,
    });
    await dispatchPointer(window, "pointermove", { pointerId: 65, clientX: 80, clientY: 80 });
    await dispatchPointer(window, "pointerup", { pointerId: 65, clientX: 40, clientY: 40 });
    await flushMicrotasks(1);
    let followUpClickCount = 0;
    const followUp = () => {
      followUpClickCount += 1;
    };
    canvasRoot.addEventListener("click", followUp);
    await act(async () => {
      canvasRoot.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    canvasRoot.removeEventListener("click", followUp);
    expect(followUpClickCount).toBe(1);

    // 非拖出态按 Escape 仍正常关闭画布层（版本选择器 + 生成面板），按 Space 进入抓手准模式
    await act(async () => canvasStore.getState().setToolMode("select"));
    await flushMicrotasks(1);
    await pressKey(canvasRoot, "Escape");
    await waitFor(
      () => !view.queryTestID("version-strip-src-1") && harness.getSlot().configurationNode === null,
      "non-drag Escape closes canvas layer",
    );
    await pressKey(window, " ");
    expect(canvasStore.getState().spacePanActive).toBe(true);
    await act(async () => canvasStore.getState().setSpacePanActive(false));
    await view.unmount();

    // 4. 音频行持焦期间拖出按 Space：不穿透也不误触 AudioVersionTrackFrame.onKeyDown 切换确认；非拖出态 Space 仍触发切换
    const audVersions: NodeVersion[] = [
      makeVersion({
        id: "av1",
        node_id: "aud-1",
        version_number: 1,
        selected: true,
        media: audioMedia,
      }),
      makeVersion({
        id: "av2",
        node_id: "aud-1",
        version_number: 2,
        selected: false,
        media: audioMedia,
      }),
    ];
    const audHarness = mountDragCanvas({
      nodes: [
        makeCanvasNode({
          node: makeNode({
            id: "aud-1",
            type: "audio",
            name: "音轨",
            media: audioMedia,
            version_count: 2,
            selected_version_id: "av1",
          }),
          x: 20,
          y: 20,
          width: 224,
          height: 64,
        }),
      ],
      versions: audVersions,
    });
    const { view: audView, pane: audPane } = await audHarness.ready();
    stubElementsFromPoint(() => [audPane]);
    await click(audView.byTestID("version-trigger-aud-1"));
    await waitFor(
      () => Boolean(audView.container.querySelector('[data-version-id="av2"]')),
      "audio drawer open",
    );
    const av2Row = audView.container.querySelector<HTMLElement>('[data-version-id="av2"]')!;
    await act(async () => av2Row.focus());
    await dispatchPointer(av2Row, "pointerdown", {
      button: 0,
      pointerId: 70,
      clientX: 40,
      clientY: 40,
    });
    await dispatchPointer(window, "pointermove", { pointerId: 70, clientX: 80, clientY: 80 });
    expect(audView.queryTestID("version-drag-ghost")).not.toBeNull();
    await pressKey(av2Row, " ");
    expect(audView.queryTestID("version-drag-ghost")).toBeNull();
    expect(audView.queryTestID("version-switch-dialog")).toBeNull();
    expect(canvasStore.getState().spacePanActive).toBe(false);
    await dispatchPointer(window, "pointerup", { pointerId: 70, clientX: 40, clientY: 40 });
    await act(async () => {
      av2Row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await clock.advance(700);
    expect(audView.queryTestID("version-switch-dialog")).toBeNull();

    // 非拖出态音频行持焦按 Space 仍正常进入切换确认
    await flushMicrotasks(1);
    await pressKey(av2Row, " ");
    await waitFor(
      () => Boolean(audView.queryTestID("version-switch-dialog")),
      "non-drag Space switches audio version",
    );
    await pressKey(document.activeElement ?? window, "Escape");
    await waitFor(() => !audView.queryTestID("version-switch-dialog"), "audio dialog closed");

    // 卸载时清理活跃拖出状态，不抛出异常也不写入
    await dispatchPointer(av2Row, "pointerdown", {
      button: 0,
      pointerId: 71,
      clientX: 40,
      clientY: 40,
    });
    await dispatchPointer(window, "pointermove", { pointerId: 71, clientX: 80, clientY: 80 });
    expect(audView.queryTestID("version-drag-ghost")).not.toBeNull();
    await audView.unmount();
    expect(audView.queryTestID("version-drag-ghost")).toBeNull();
    expect(audHarness.branchCalls).toEqual([]);
  });
});
