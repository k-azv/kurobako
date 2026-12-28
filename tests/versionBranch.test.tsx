import { act } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createBranchVersionFeedback,
  formatVersionBranchError,
  formatVersionBranchFeedback,
  formatVersionBranchReloadFailed,
  shouldShowBranchCanvasNotice,
} from "@/components/shared/versionBranchFeedback";
import type { CanvasOverlaySlotProps } from "@/components/shared/workspaceContracts";
import { Canvas } from "@/features/canvas/Canvas";
import {
  computeCenteredBranchDropPosition,
  computeRightSideBranchPosition,
  deriveVersionNodeSize,
  resolveCanvasObstacleBox,
} from "@/features/canvas/versionBranchPlacement";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode, CreateCanvasNodeFromVersionResult, NodeVersion } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import {
  makeCanvasNode,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { registerCleanup } from "./setup";

afterEach(() => {
  resetLocaleForTest();
});

function makeFlowNode(overrides: Partial<CanvasFlowNode> & { id: string }): CanvasFlowNode {
  return {
    type: "image",
    position: { x: 0, y: 0 },
    data: {
      name: overrides.id,
      currentAssetID: `asset-${overrides.id}`,
      media: null,
      layoutWidth: 224,
      layoutHeight: 126,
      revision: 1,
      versionCount: 2,
      selectedVersionID: "v1",
    },
    ...overrides,
  };
}

describe("version branch size derivation and placement", () => {
  test("derives fixed audio size, aspect-ratio media size, and 16:9 fallback", () => {
    expect(deriveVersionNodeSize("audio", makeMediaPreview({ width: 1000, height: 1000 }))).toEqual({
      width: 224,
      height: 64,
    });
    const portraitImageSize = deriveVersionNodeSize(
      "image",
      makeMediaPreview({ width: 1080, height: 1920 }),
    );
    expect(portraitImageSize.width).toBe(224);
    expect(portraitImageSize.height).toBeCloseTo(224 * (1920 / 1080), 10);
    expect(deriveVersionNodeSize("video", makeMediaPreview({ width: 1024, height: 1024 }))).toEqual({
      width: 224,
      height: 224,
    });
    expect(deriveVersionNodeSize("image", makeMediaPreview({ width: 0, height: 0 }))).toEqual({
      width: 224,
      height: 126,
    });
    expect(deriveVersionNodeSize("video", null)).toEqual({
      width: 224,
      height: 126,
    });
  });

  test("prefers measured bounds and falls back to derived media ratio over default 126px height", () => {
    const portraitMedia = makeMediaPreview({ width: 900, height: 1600 });
    const unmeasuredRecord = makeCanvasNode({
      node: makeNode({ id: "p-unmeasured", type: "image", media: portraitMedia }),
      x: 100,
      y: 40,
      width: 224,
      height: 126,
    });
    const unmeasuredNode = makeFlowNode({
      id: "p-unmeasured",
      type: "image",
      position: { x: 120, y: 50 },
      height: 126,
      data: {
        name: "p-unmeasured",
        currentAssetID: "a-1",
        media: portraitMedia,
        layoutWidth: 224,
        layoutHeight: 126,
        revision: 1,
        versionCount: 1,
        selectedVersionID: "",
      },
    });
    const unmeasuredBox = resolveCanvasObstacleBox(null, unmeasuredNode, unmeasuredRecord);
    expect(unmeasuredBox).toMatchObject({ x: 120, y: 50, width: 224 });
    expect(unmeasuredBox?.height).toBeCloseTo(224 * (1600 / 900), 10);

    const resizedAudioStaleMeasured = makeFlowNode({
      id: "p-measured",
      type: "audio",
      position: { x: 10, y: 20 },
      measured: { width: 224, height: 88 },
      data: {
        name: "p-measured",
        currentAssetID: "a-2",
        media: makeMediaPreview({ mime_type: "audio/mpeg", width: 0, height: 0 }),
        layoutWidth: 420,
        layoutHeight: 64,
        revision: 1,
        versionCount: 2,
        selectedVersionID: "v1",
      },
    });
    expect(resolveCanvasObstacleBox(null, resizedAudioStaleMeasured, undefined)).toEqual({
      x: 10,
      y: 20,
      width: 420,
      height: 88,
    });

    const unmeasuredAudioRecord = makeCanvasNode({
      node: makeNode({ id: "a-unmeasured", type: "audio", media: undefined }),
      x: 300,
      y: 60,
      width: 224,
      height: 126,
    });
    expect(resolveCanvasObstacleBox(null, undefined, unmeasuredAudioRecord)).toEqual({
      x: 300,
      y: 60,
      width: 224,
      height: 64,
    });
  });

  test("centers dropped version coordinates using derived target size", () => {
    expect(computeCenteredBranchDropPosition({ x: 500, y: 400 }, { width: 224, height: 398 })).toEqual({
      x: 388,
      y: 201,
    });
  });

  test("places right-side branches without overlap across portrait, square, obstacles, and repeated calls", () => {
    const source = { x: 100, y: 100, width: 224, height: 126 };
    const portrait = deriveVersionNodeSize("image", makeMediaPreview({ width: 900, height: 1600 }));
    const square = deriveVersionNodeSize("image", makeMediaPreview({ width: 1000, height: 1000 }));
    const existing = [source];

    // 第一版 9:16 竖图紧贴原节点右侧 36px，顶边对齐
    const first = computeRightSideBranchPosition(source, portrait, existing);
    expect(first).toEqual({ x: 360, y: 100 });
    existing.push({ ...first, ...portrait });

    // 第二版 9:16 竖图避让第一版真实竖图高度，而非默认 126px
    const second = computeRightSideBranchPosition(source, portrait, existing);
    expect(second.x).toBe(360);
    expect(second.y).toBeCloseTo(100 + portrait.height + 24, 5);
    existing.push({ ...second, ...portrait });

    // 右侧已有障碍占据首列 6 行外区域时，方图自动寻找无重叠空位
    const blocker = { x: 360, y: 100 + portrait.height * 2 + 48, width: 224, height: 260 };
    existing.push(blocker);
    const third = computeRightSideBranchPosition(source, square, existing);
    const thirdBox = { ...third, ...square };
    for (const box of existing) {
      const overlaps =
        thirdBox.x < box.x + box.width &&
        thirdBox.x + thirdBox.width > box.x &&
        thirdBox.y < box.y + box.height &&
        thirdBox.y + thirdBox.height > box.y;
      expect(overlaps).toBe(false);
    }

    // 连续拉出 7 个 16:9 节点会整齐换列且彼此无重叠
    const landscape = deriveVersionNodeSize("video", makeMediaPreview({ width: 1600, height: 900 }));
    const batchExisting = [source];
    const placed: Array<{ x: number; y: number; width: number; height: number }> = [];
    for (let index = 0; index < 7; index += 1) {
      const pos = computeRightSideBranchPosition(source, landscape, batchExisting);
      const box = { ...pos, ...landscape };
      for (const other of batchExisting) {
        const overlaps =
          box.x < other.x + other.width &&
          box.x + box.width > other.x &&
          box.y < other.y + other.height &&
          box.y + box.height > other.y;
        expect(overlaps).toBe(false);
      }
      batchExisting.push(box);
      placed.push(box);
    }
    expect(placed[0]).toMatchObject({ x: 360, y: 100 });
    expect(placed[6]).toMatchObject({ x: 360 + landscape.width + 36, y: 100 });

    // 候选网格被 1200x1200 放大障碍全部覆盖耗尽后，改取最右边界 + 36px 杜绝落入障碍内部
    const giantSource = { x: 0, y: 0, width: 224, height: 126 };
    const giantObstacle = { x: 260, y: 0, width: 1200, height: 1200 };
    const escaped = computeRightSideBranchPosition(giantSource, landscape, [
      giantSource,
      giantObstacle,
    ]);
    expect(escaped).toEqual({ x: 260 + 1200 + 36, y: 0 });
    expect(escaped.x).toBeGreaterThanOrEqual(giantObstacle.x + giantObstacle.width);
  });
});

describe("version branch feedback formatting and locale reactivity", () => {
  test("formats success, metadata fallback, skipped inputs, reload failure, and errors across locales", () => {
    const clean = createBranchVersionFeedback(
      {
        node: makeCanvasNode({ node: makeNode({ id: "b-1", name: "镜头一 V2" }) }),
        config_restored: true,
        skipped_removed_count: 0,
        skipped_removed_names: [],
        skipped_unwired_text_count: 0,
        skipped_unwired_text_names: [],
      },
      2,
      3200,
      1000,
    );
    expect(clean.expiresAt).toBe(4200);
    expect(shouldShowBranchCanvasNotice(clean, "drag")).toBe(false);
    expect(shouldShowBranchCanvasNotice(clean, "menu")).toBe(true);
    expect(shouldShowBranchCanvasNotice(clean, "viewer")).toBe(true);

    const skipped = createBranchVersionFeedback(
      {
        node: makeCanvasNode({ node: makeNode({ id: "b-2", name: "镜头一 V3" }) }),
        config_restored: true,
        skipped_removed_count: 1,
        skipped_removed_names: ["旧图.png"],
        skipped_unwired_text_count: 1,
        skipped_unwired_text_names: ["旁白"],
      },
      3,
      3200,
      1000,
    );
    expect(shouldShowBranchCanvasNotice(skipped, "drag")).toBe(true);

    const missing = createBranchVersionFeedback(
      {
        node: makeCanvasNode({ node: makeNode({ id: "b-3", name: "Shot V4" }) }),
        config_restored: false,
        config_fallback_reason: "metadata_missing",
        skipped_removed_count: 0,
        skipped_removed_names: [],
        skipped_unwired_text_count: 0,
        skipped_unwired_text_names: [],
      },
      4,
    );
    expect(shouldShowBranchCanvasNotice(missing, "drag")).toBe(true);

    setLocaleForTest("zh-Hans");
    expect(formatVersionBranchFeedback(clean)).toBe("已将 V2 拉出为独立节点「镜头一 V2」");
    expect(formatVersionBranchFeedback(skipped)).toBe(
      "已将 V3 拉出为独立节点「镜头一 V3」；已跳过 1 项已删除参考（旧图.png）、1 项未连线文本输入（旁白）",
    );
    expect(formatVersionBranchFeedback(missing)).toBe(
      "已将 V4 拉出为独立节点「Shot V4」；元数据缺失，已使用默认配置",
    );
    const blankSkipped = createBranchVersionFeedback(
      {
        node: makeCanvasNode({ node: makeNode({ id: "b-4", name: "镜头一 V5" }) }),
        config_restored: true,
        skipped_removed_count: 0,
        skipped_removed_names: [],
        skipped_unwired_text_count: 1,
        skipped_unwired_text_names: [""],
      },
      5,
    );
    expect(formatVersionBranchFeedback(blankSkipped)).toBe(
      "已将 V5 拉出为独立节点「镜头一 V5」；已跳过 1 项未连线文本输入",
    );
    expect(formatVersionBranchReloadFailed(clean, "超时")).toBe(
      "已将 V2 拉出为独立节点「镜头一 V2」，但画布刷新失败：超时",
    );
    expect(formatVersionBranchError(new Error('kurobako_err:{"code":"version_not_found"}'))).toBe(
      "生成版本不存在",
    );

    setLocaleForTest("en");
    expect(formatVersionBranchFeedback(clean)).toBe('Branched V2 to "镜头一 V2"');
    expect(formatVersionBranchFeedback(skipped)).toBe(
      'Branched V3 to "镜头一 V3"; Skipped 1 deleted reference (旧图.png) and 1 unlinked text input (旁白)',
    );
    expect(formatVersionBranchFeedback(missing)).toBe(
      'Branched V4 to "Shot V4"; metadata missing, used default config',
    );
    expect(formatVersionBranchFeedback(blankSkipped)).toBe(
      'Branched V5 to "镜头一 V5"; Skipped 1 unlinked text input',
    );
    expect(formatVersionBranchReloadFailed(clean, "timeout")).toBe(
      'Branched V2 to "镜头一 V2", but canvas refresh failed: timeout',
    );
    expect(formatVersionBranchError(new Error("unknown"))).toBe(
      "Failed to branch version to a new node",
    );
  });
});

function mountBranchCanvas(options: {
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
  failReloadAfterCreate?: boolean;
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
  let createdCount = 0;
  let shouldFailReload = false;

  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      if (method === "Nodes.ListNodeVersions") {
        return structuredClone(options.versions);
      }
      if (method === "Projects.GetCanvas") {
        if (shouldFailReload) {
          shouldFailReload = false;
          throw new Error("network down");
        }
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
        if (options.failReloadAfterCreate) shouldFailReload = true;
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
      taskView={deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] })}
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
        return null;
      }}
    >
      {null}
    </Canvas>,
  );

  return {
    branchCalls,
    moveCalls,
    getSlot: () => slot!,
    ready: async () => {
      const view = await viewPromise;
      await waitFor(
        () =>
          Boolean(slot) &&
          options.nodes.every((entry) =>
            Boolean(document.querySelector(`[data-id="${entry.node.id}"]`)),
          ),
        "branch canvas ready",
      );
      return view;
    },
  };
}

describe("version context menu branch integration", () => {
  test("branches selected and task-locked versions via Shift+F10 and right-click with non-overlapping placement, static camera, and reactive clickable notice", async () => {
    setLocaleForTest("zh-Hans");
    const portraitMedia = makeMediaPreview({
      width: 900,
      height: 1600,
      media_url: "/portrait-v2.png",
      name: "portrait-v2.png",
    });
    const landscapeMedia = makeMediaPreview({
      width: 1600,
      height: 900,
      media_url: "/landscape-v1.png",
      name: "landscape-v1.png",
    });
    const versions: NodeVersion[] = [
      makeVersion({
        id: "v1",
        node_id: "src-1",
        version_number: 1,
        output_asset_id: "a-v1",
        selected: false,
        media: landscapeMedia,
      }),
      makeVersion({
        id: "v2",
        node_id: "src-1",
        version_number: 2,
        output_asset_id: "a-v2",
        selected: true,
        media: portraitMedia,
      }),
    ];
    const sourceNode = makeCanvasNode({
      node: makeNode({
        id: "src-1",
        type: "image",
        name: "分镜一",
        media: landscapeMedia,
        current_asset_id: "a-v1",
        version_count: 2,
        selected_version_id: "v2",
      }),
      x: 100,
      y: 100,
      width: 224,
      height: 126,
    });
    const obstacle = makeCanvasNode({
      node: makeNode({
        id: "obs-1",
        type: "image",
        name: "已有节点",
        media: landscapeMedia,
        current_asset_id: "a-obs",
        version_count: 1,
        selected_version_id: "",
      }),
      x: 360,
      y: 100,
      width: 224,
      height: 126,
    });
    let callNum = 0;
    const harness = mountBranchCanvas({
      nodes: [sourceNode, obstacle],
      versions,
      lockedNodeIDs: new Set(["src-1"]),
      onBranch: async (call) => {
        callNum += 1;
        const ver = versions.find((entry) => entry.id === call.versionID)!;
        return {
          node: makeCanvasNode({
            node: makeNode({
              id: `branch-${callNum}`,
              type: "image",
              name: `分镜一 V${ver.version_number}${callNum === 2 ? " (2)" : ""}`,
              name_is_auto: true,
              type_locked: true,
              media: ver.media,
              current_asset_id: ver.output_asset_id,
              version_count: 0,
              selected_version_id: "",
            }),
            x: call.x,
            y: call.y,
            width: 224,
            height: 126,
          }),
          config_restored: callNum === 1,
          ...(callNum === 2 ? { config_fallback_reason: "metadata_missing" } : {}),
          skipped_removed_count: callNum === 1 ? 1 : 0,
          skipped_removed_names: callNum === 1 ? ["旧参考.png"] : [],
          skipped_unwired_text_count: 0,
          skipped_unwired_text_names: [],
        };
      },
    });
    const view = await harness.ready();

    await act(async () => {
      harness.getSlot().setConfigurationNode("src-1");
    });
    await click(view.byTestID("version-trigger-src-1"));
    await waitFor(
      () => Boolean(view.container.querySelector('[data-version-id="v2"]')),
      "version strip expanded",
    );

    // 源节点任务锁定且 v2 为当前选用版本时，Shift+F10 菜单内「拉出为独立节点」仍可用
    const v2Item = view.container.querySelector<HTMLElement>('[data-version-id="v2"]')!;
    await pressKey(v2Item, "F10", { shiftKey: true });
    await waitFor(() => Boolean(view.queryTestID("version-context-branch")), "context menu open");
    const branchMenuItem = view.byTestID("version-context-branch");
    expect(branchMenuItem.getAttribute("aria-disabled")).not.toBe("true");
    await click(branchMenuItem);
    await waitFor(() => harness.branchCalls.length === 1, "first branch created");

    // 避开右侧 (360, 100) 已有 224x126 障碍节点
    const portraitHeight = 224 * (1600 / 900);
    expect(harness.branchCalls[0]).toMatchObject({
      sourceNodeID: "src-1",
      versionID: "v2",
      x: 360,
    });
    expect(harness.branchCalls[0]!.y).toBeCloseTo(100 + portraitHeight + 24, 5);

    // 保持镜头静止、原版本选择器与原生成面板开启、不自动打开新节点生成面板
    expect(harness.moveCalls).toEqual([]);
    expect(harness.getSlot().configurationNode).toBe("src-1");
    expect(view.queryTestID("version-strip-src-1")).not.toBeNull();

    // 菜单拉出成功展示可点击底部提示，且切换语言时实时重渲染
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "clickable notice shown");
    const noticeBtn = view.byTestID("canvas-notice");
    expect(noticeBtn.tagName).toBe("BUTTON");
    expect(noticeBtn.textContent).toBe(
      "已将 V2 拉出为独立节点「分镜一 V2」；已跳过 1 项已删除参考（旧参考.png）",
    );
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("canvas-notice").textContent).toBe(
      'Branched V2 to "分镜一 V2"; Skipped 1 deleted reference (旧参考.png)',
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    // 连续第二次拉出同一竖图版本时避开第一版真实 9:16 高度
    await act(async () => {
      v2Item.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
      );
    });
    await waitFor(() => Boolean(view.queryTestID("version-context-branch")), "second menu open");
    await click(view.byTestID("version-context-branch"));
    await waitFor(() => harness.branchCalls.length === 2, "second branch created");
    expect(harness.branchCalls[1]!.x).toBe(360);
    expect(harness.branchCalls[1]!.y).toBeCloseTo(100 + (portraitHeight + 24) * 2, 5);
    expect(view.byTestID("canvas-notice").textContent).toBe(
      "已将 V2 拉出为独立节点「分镜一 V2 (2)」；元数据缺失，已使用默认配置",
    );

    // 点击底部提示单选新节点并关闭提示，不自动展开新节点生成面板
    await click(view.byTestID("canvas-notice"));
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(harness.getSlot().configurationNode).toBeNull();
    await waitFor(
      () =>
        Boolean(
          document
            .querySelector('[data-id="branch-2"]')
            ?.classList.contains("selected"),
        ),
      "branch-2 selected",
    );
  });

  test("shows readable non-blocking notice on reload failure, error on create failure, and supports custom notice durationMs", async () => {
    setLocaleForTest("zh-Hans");
    const audioMedia = makeMediaPreview({
      mime_type: "audio/mpeg",
      media_url: "/audio-v2.mp3",
      width: 0,
      height: 0,
      duration_ms: 4000,
    });
    const versions = [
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
    const harness = mountBranchCanvas({
      nodes: [audioNode],
      versions,
      failReloadAfterCreate: true,
    });
    const view = await harness.ready();
    await click(view.byTestID("version-trigger-aud-1"));
    await waitFor(
      () => Boolean(view.container.querySelector('[data-version-id="av2"]')),
      "audio drawer expanded",
    );
    const av2Row = view.container.querySelector<HTMLElement>('[data-version-id="av2"]')!;
    await pressKey(av2Row, "F10", { shiftKey: true });
    await click(view.byTestID("version-context-branch"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "reload failure notice shown");
    expect(view.byTestID("canvas-notice").tagName).not.toBe("BUTTON");
    expect(view.byTestID("canvas-notice").textContent).toContain("画布刷新失败");
    await view.unmount();

    const failHarness = mountBranchCanvas({
      nodes: [audioNode],
      versions,
      onBranch: async () => {
        throw new Error('kurobako_err:{"code":"version_not_found"}');
      },
    });
    const failView = await failHarness.ready();
    await click(failView.byTestID("version-trigger-aud-1"));
    await waitFor(
      () => Boolean(failView.container.querySelector('[data-version-id="av2"]')),
      "audio drawer expanded for error",
    );
    await pressKey(
      failView.container.querySelector<HTMLElement>('[data-version-id="av2"]')!,
      "F10",
      { shiftKey: true },
    );
    await click(failView.byTestID("version-context-branch"));
    await waitFor(() => Boolean(failView.queryTestID("canvas-error")), "create error shown");
    expect(failView.byTestID("canvas-error").textContent).toBe("生成版本不存在");

    // 自定义 showNotice durationMs 到期即收起
    const clock = installFakeClock();
    await act(async () => {
      failHarness.getSlot().showNotice("交接提示", undefined, { durationMs: 500 });
    });
    expect(failView.byTestID("canvas-notice").textContent).toBe("交接提示");
    await clock.advance(400);
    expect(failView.queryTestID("canvas-notice")).not.toBeNull();
    await clock.advance(150);
    expect(failView.queryTestID("canvas-notice")).toBeNull();
  });
});
