import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, type ComponentProps } from "react";
import { createBranchVersionFeedback } from "@/components/shared/versionBranchFeedback";
import type { VersionBranchOutcome } from "@/components/shared/versionBranchFeedback";
import type { CanvasOverlaySlotProps } from "@/components/shared/workspaceContracts";
import { Canvas } from "@/features/canvas/Canvas";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode, CreateCanvasNodeFromVersionResult, NodeVersion } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import {
  makeCanvasNode,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

afterEach(() => {
  resetLocaleForTest();
});

const mediaFor = (num: number) =>
  makeMediaPreview({
    name: `版本 ${num}`,
    media_url: `/versions/branch-${num}.png`,
    size_bytes: 1024,
    width: 640,
    height: 360,
  });

const versionFor = (num: number, available = true): NodeVersion =>
  makeVersion({
    id: `v${num}`,
    node_id: "src-1",
    version_number: num,
    output_asset_id: `asset-v${num}`,
    created_at: num,
    media: available ? mediaFor(num) : undefined,
  });

function branchedOutcome(options: {
  nodeID?: string;
  nodeName?: string;
  versionNumber?: number;
  configRestored?: boolean;
  configFallbackReason?: string;
  skippedRemovedNames?: string[];
  skippedUnwiredTextNames?: string[];
  ttlMs?: number;
  now?: number;
}): VersionBranchOutcome {
  const removedNames = options.skippedRemovedNames ?? [];
  const unwiredNames = options.skippedUnwiredTextNames ?? [];
  const feedback = createBranchVersionFeedback(
    {
      node: makeCanvasNode({
        node: makeNode({
          id: options.nodeID ?? "branch-1",
          name: options.nodeName ?? "镜头 A V1",
        }),
      }),
      config_restored: options.configRestored ?? true,
      ...(options.configFallbackReason
        ? { config_fallback_reason: options.configFallbackReason }
        : {}),
      skipped_removed_count: removedNames.length,
      skipped_removed_names: removedNames,
      skipped_unwired_text_count: unwiredNames.length,
      skipped_unwired_text_names: unwiredNames,
    },
    options.versionNumber ?? 1,
    options.ttlMs,
    options.now,
  );
  return { status: "branched", feedback };
}

async function openViewer(
  val: Partial<ComponentProps<typeof MediaViewer>["value"]> = {},
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const base = {
    nodeID: "src-1",
    source: "project-asset" as const,
    assetID: "asset-v1",
    kind: "image" as const,
    media: mediaFor(1),
    versionID: "v1",
    selectedVersionID: "v2",
    versions: [versionFor(1), versionFor(2)],
  };
  const view = await render(
    <MediaViewer
      value={{ ...base, ...val }}
      close={() => {}}
      exportMedia={() => {}}
      exportState={{ status: "idle" }}
      versionSwitchFlow={{
        onRequestSwitchVersion: async () => ({ apply: null }),
        onPreviewVersionConfig: async () => ({
          basis: { revision: 0, wire_signature: "[]" },
          preview: null,
          versionNumber: 1,
        }),
        onRetryVersionConfig: async () => ({ status: "applied", message: "" }),
        onRetryVersionCanvasReload: async () => ({ status: "applied", message: "" }),
      }}
      {...props}
    />,
  );
  await flushMicrotasks(2);
  return view;
}

describe("MediaViewer version branch entry", () => {
  test("shows branch pill left of select button for multi-version history, keeps it for selected and locked versions, and hides it otherwise", async () => {
    setLocaleForTest("zh-Hans");
    const close = mock(() => {});
    const onBranchVersion = mock(async (_version: NodeVersion) =>
      branchedOutcome({
        nodeName: "镜头 A V1",
        versionNumber: 1,
        skippedRemovedNames: ["旧参考.png"],
      }),
    );

    const view = await openViewer({}, { close, onBranchVersion });
    const branchBtn = view.byTestID<HTMLButtonElement>("viewer-branch-version");
    const useBtn = view.byTestID<HTMLButtonElement>("viewer-use-version");
    expect(branchBtn.disabled).toBe(false);
    expect(branchBtn.textContent).toContain("拉出为独立节点");
    expect(branchBtn.compareDocumentPosition(useBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await click(branchBtn);
    await flushMicrotasks(2);
    expect(close).not.toHaveBeenCalled();
    expect(onBranchVersion).toHaveBeenCalledTimes(1);
    expect(onBranchVersion.mock.calls[0]![0].id).toBe("v1");
    const feedback = view.byTestID("viewer-branch-feedback");
    expect(feedback.getAttribute("role")).toBe("status");
    expect(feedback.textContent).toBe(
      "已将 V1 拉出为独立节点「镜头 A V1」；已跳过 1 项已删除参考（旧参考.png）",
    );

    // 切换语言时行内成功反馈与按钮文案实时更新
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("viewer-branch-version").textContent).toContain("Branch to New Node");
    expect(view.byTestID("viewer-branch-feedback").textContent).toBe(
      'Branched V1 to "镜头 A V1"; Skipped 1 deleted reference (旧参考.png)',
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    // 当前选用版本隐藏「选用此版本」，但仍保留「拉出为独立节点」
    await pressKey(view.byTestID("media-viewer-stage"), "ArrowRight");
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-use-version")).toBeNull();
    expect(view.byTestID<HTMLButtonElement>("viewer-branch-version").disabled).toBe(false);

    // 任务锁定态下仍可用
    const lockedView = await openViewer({ taskLocked: true }, { onBranchVersion });
    expect(lockedView.queryTestID("viewer-use-version")).toBeNull();
    expect(lockedView.byTestID<HTMLButtonElement>("viewer-branch-version").disabled).toBe(false);

    // 独立资源库素材、单版本或仅一版有效媒体时不渲染按钮
    const standalone = await openViewer(
      { nodeID: undefined, versions: undefined, versionID: undefined },
      { onBranchVersion },
    );
    expect(standalone.queryTestID("viewer-branch-version")).toBeNull();

    const singleVersion = await openViewer(
      { versions: [versionFor(1)] },
      { onBranchVersion },
    );
    expect(singleVersion.queryTestID("viewer-branch-version")).toBeNull();

    const onePlayable = await openViewer(
      { versions: [versionFor(1), versionFor(2, false)] },
      { onBranchVersion },
    );
    expect(onePlayable.queryTestID("viewer-branch-version")).toBeNull();
  });

  test("prevents duplicate requests while in-flight, isolates late results after switching version, clears inline feedback on switch, and shows role=alert on error", async () => {
    setLocaleForTest("zh-Hans");
    const pendingV1 = Promise.withResolvers<VersionBranchOutcome>();
    const requested: string[] = [];
    let nextCall: () => Promise<VersionBranchOutcome> = () => pendingV1.promise;
    const onBranchVersion = mock((version: NodeVersion) => {
      requested.push(version.id);
      return nextCall();
    });

    const view = await openViewer({}, { onBranchVersion });
    const branchBtn = view.byTestID<HTMLButtonElement>("viewer-branch-version");

    // 首次点击后处于在途态，禁用且置 aria-busy="true"，重复点击被忽略
    await click(branchBtn);
    await click(branchBtn);
    expect(requested).toEqual(["v1"]);
    expect(branchBtn.disabled).toBe(true);
    expect(branchBtn.getAttribute("aria-busy")).toBe("true");

    // 在途期间切换到 V2，按钮仍保持禁用；V1 迟到成功不得污染 V2 行内状态条
    await pressKey(view.byTestID("media-viewer-stage"), "ArrowRight");
    await flushMicrotasks(2);
    expect(view.byTestID("viewer-version-status").textContent).toContain("V2 / 共 2 版");
    expect(view.byTestID<HTMLButtonElement>("viewer-branch-version").disabled).toBe(true);
    pendingV1.resolve(branchedOutcome({ nodeName: "镜头 A V1", versionNumber: 1 }));
    await flushMicrotasks(2);
    expect(view.byTestID<HTMLButtonElement>("viewer-branch-version").disabled).toBe(false);
    expect(view.byTestID("viewer-branch-version").getAttribute("aria-busy")).toBeNull();
    expect(view.queryTestID("viewer-branch-feedback")).toBeNull();

    // V2 失败原位展示 role="alert"，不丢失当前预览；切换回 V1 再切回 V2 仍保持已清空
    nextCall = async () => ({ status: "failed", message: "生成版本不存在" });
    await click(view.byTestID("viewer-branch-version"));
    await flushMicrotasks(2);
    expect(view.byTestID("viewer-version-status").textContent).toContain("V2 / 共 2 版");
    const errFeedback = view.byTestID("viewer-branch-feedback");
    expect(errFeedback.getAttribute("role")).toBe("alert");
    expect(errFeedback.textContent).toBe("生成版本不存在");

    await pressKey(view.byTestID("media-viewer-stage"), "ArrowLeft");
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-branch-feedback")).toBeNull();
    await pressKey(view.byTestID("media-viewer-stage"), "ArrowRight");
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-branch-feedback")).toBeNull();

    // Promise 直接 reject 时仍能复位按钮并展示本地化错误
    nextCall = () => Promise.reject(new Error('kurobako_err:{"code":"version_not_found"}'));
    await click(view.byTestID("viewer-branch-version"));
    await flushMicrotasks(2);
    expect(view.byTestID<HTMLButtonElement>("viewer-branch-version").disabled).toBe(false);
    expect(view.byTestID("viewer-branch-feedback").getAttribute("role")).toBe("alert");
    expect(view.byTestID("viewer-branch-feedback").textContent).toBe("生成版本不存在");
  });
});

function mountViewerHandoffCanvas(options?: {
  onBranch?: (args: { versionID: string; x: number; y: number }) => Promise<CreateCanvasNodeFromVersionResult>;
  onReloadAfterBranch?: () => Promise<void>;
}) {
  const project = makeProject({ id: "proj-1", viewport: { x: 0, y: 0, zoom: 1 } });
  const versions = [versionFor(1), versionFor(2)];
  const sourceNode = makeCanvasNode({
    node: makeNode({
      id: "src-1",
      type: "image",
      name: "分镜一",
      media: mediaFor(2),
      current_asset_id: "asset-v2",
      version_count: 2,
      selected_version_id: "v2",
    }),
    x: 100,
    y: 100,
    width: 224,
    height: 126,
  });
  const canvasNodes: CanvasNode[] = [sourceNode];
  let createdCount = 0;
  let branchedOnce = false;

  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      if (method === "Nodes.ListNodeVersions") return structuredClone(versions);
      if (method === "Projects.GetCanvas") {
        if (branchedOnce && options?.onReloadAfterBranch) {
          branchedOnce = false;
          await options.onReloadAfterBranch();
        }
        return { project: structuredClone(project), nodes: structuredClone(canvasNodes) };
      }
      if (method === "Projects.CreateCanvasNodeFromVersion") {
        const call = {
          versionID: String(args[2]),
          x: Number(args[3]),
          y: Number(args[4]),
        };
        let result: CreateCanvasNodeFromVersionResult;
        if (options?.onBranch) {
          result = await options.onBranch(call);
        } else {
          createdCount += 1;
          const version = versions.find((entry) => entry.id === call.versionID)!;
          result = {
            node: makeCanvasNode({
              node: makeNode({
                id: `branch-${createdCount}`,
                type: "image",
                name: `分镜一 V${version.version_number}`,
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
            config_restored: false,
            config_fallback_reason: "metadata_missing",
            skipped_removed_count: 0,
            skipped_removed_names: [],
            skipped_unwired_text_count: 0,
            skipped_unwired_text_names: [],
          };
        }
        canvasNodes.push(structuredClone(result.node));
        branchedOnce = true;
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
  const renderCanvas = (projectID = project.id) => (
    <Canvas
      projectID={projectID}
      viewport={project.viewport}
      taskView={deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] })}
      pendingTaskActions={{}}
      taskActionErrors={{}}
      taskActionNotices={{}}
      onTaskAction={() => {}}
      onDismissTaskActionError={() => {}}
      onMove={() => {}}
      onNodeProjectionChange={() => {}}
      onCanvasReadStateChange={() => {}}
      onFocusNode={() => {}}
      renderOverlays={(nextSlot) => {
        slot = nextSlot;
        return nextSlot.viewer ? (
          <MediaViewer
            value={nextSlot.viewer}
            close={() => nextSlot.setViewer(null)}
            exportMedia={nextSlot.exportViewerMedia}
            exportState={nextSlot.exportState}
            versionSwitchFlow={nextSlot.versionSwitchFlow}
            onBranchVersion={
              nextSlot.viewer.nodeID
                ? (version) =>
                    nextSlot.branchVersionToNode(nextSlot.viewer!.nodeID!, version, {
                      source: "viewer",
                    })
                : undefined
            }
          />
        ) : null;
      }}
    >
      {null}
    </Canvas>
  );

  const openViewerInSlot = () => {
    act(() => {
      slot!.setViewer({
        nodeID: "src-1",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: mediaFor(1),
        versionID: "v1",
        selectedVersionID: "v2",
        versions,
      });
    });
  };

  return {
    versions,
    getSlot: () => slot!,
    renderCanvas,
    openViewerInSlot,
    ready: async () => {
      const view = await render(renderCanvas());
      await waitFor(
        () => Boolean(slot) && Boolean(document.querySelector('[data-id="src-1"]')),
        "canvas ready for viewer handoff",
      );
      return view;
    },
  };
}

describe("Canvas and MediaViewer branch feedback handoff", () => {
  test("hands off unexpired viewer success after version switch and later failure, reacts to locale, clicks to focus node, and skips expired feedback", async () => {
    setLocaleForTest("zh-Hans");
    const clock = installFakeClock();
    let callCount = 0;
    const harness = mountViewerHandoffCanvas({
      onBranch: async (call) => {
        callCount += 1;
        if (callCount === 2) {
          throw new Error('kurobako_err:{"code":"version_not_found"}');
        }
        return {
          node: makeCanvasNode({
            node: makeNode({
              id: `branch-${callCount}`,
              type: "image",
              name: `分镜一 V1-${callCount}`,
              name_is_auto: true,
              type_locked: true,
              media: mediaFor(1),
              current_asset_id: "asset-v1",
              version_count: 0,
              selected_version_id: "",
            }),
            x: call.x,
            y: call.y,
            width: 224,
            height: 126,
          }),
          config_restored: false,
          config_fallback_reason: "metadata_missing",
          skipped_removed_count: 0,
          skipped_removed_names: [],
          skipped_unwired_text_count: 0,
          skipped_unwired_text_names: [],
        };
      },
    });
    const view = await harness.ready();

    // 1. 打开查看器，在 V1 拉出成功：不提前在画布底部重复弹窗
    harness.openViewerInSlot();
    await waitFor(() => Boolean(view.queryTestID("viewer-branch-version")), "viewer opened");
    await click(view.byTestID("viewer-branch-version"));
    await waitFor(() => Boolean(view.queryTestID("viewer-branch-feedback")), "inline success");
    expect(view.byTestID("viewer-branch-feedback").textContent).toBe(
      "已将 V1 拉出为独立节点「分镜一 V1-1」；元数据缺失，已使用默认配置",
    );
    expect(view.queryTestID("canvas-notice")).toBeNull();

    // 2. 切到 V2 并触发失败：行内失败提示不产生重复 canvas-error，也不覆盖 V1 未过期的成功记录
    await pressKey(view.byTestID("media-viewer-stage"), "ArrowRight");
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-branch-feedback")).toBeNull();
    await click(view.byTestID("viewer-branch-version"));
    await waitFor(() => Boolean(view.queryTestID("viewer-branch-feedback")), "inline failure");
    expect(view.byTestID("viewer-branch-feedback").getAttribute("role")).toBe("alert");
    expect(view.queryTestID("canvas-error")).toBeNull();

    // 3. 1000ms 后关闭查看器：交接给 canvas-bottom-feedback 可点击轻提示（剩余约 2200ms）
    await clock.advance(1000);
    await click(view.byRole("button", "关闭"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "handoff notice shown");
    expect(view.queryTestID("media-viewer")).toBeNull();
    const notice = view.byTestID("canvas-notice");
    expect(notice.tagName).toBe("BUTTON");
    expect(notice.textContent).toBe(
      "已将 V1 拉出为独立节点「分镜一 V1-1」；元数据缺失，已使用默认配置",
    );

    // 语言切换实时更新交接提示
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("canvas-notice").textContent).toBe(
      'Branched V1 to "分镜一 V1-1"; metadata missing, used default config',
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    // 点击轻提示单选新建节点且不自动打开生成面板
    await click(view.byTestID("canvas-notice"));
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(harness.getSlot().configurationNode).toBeNull();
    await waitFor(
      () => Boolean(document.querySelector('[data-id="branch-1"]')?.classList.contains("selected")),
      "branch-1 selected",
    );

    // 4. 再次拉出并验证剩余有效期自动收起
    harness.openViewerInSlot();
    await waitFor(() => Boolean(view.queryTestID("viewer-branch-version")), "viewer reopened for ttl");
    await click(view.byTestID("viewer-branch-version"));
    await waitFor(() => Boolean(view.queryTestID("viewer-branch-feedback")), "ttl success");
    await clock.advance(1200);
    await click(view.byRole("button", "关闭"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "ttl handoff shown");
    await clock.advance(1800);
    expect(view.queryTestID("canvas-notice")).not.toBeNull();
    await clock.advance(300);
    expect(view.queryTestID("canvas-notice")).toBeNull();

    // 5. 再次打开并拉出成功，等待超过 3200ms 后关闭查看器：不再交接
    harness.openViewerInSlot();
    await waitFor(() => Boolean(view.queryTestID("viewer-branch-version")), "viewer reopened");
    await click(view.byTestID("viewer-branch-version"));
    await waitFor(() => Boolean(view.queryTestID("viewer-branch-feedback")), "second success");
    await clock.advance(3300);
    await click(view.byRole("button", "关闭"));
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-notice")).toBeNull();
  });

  test("hands off immediately if an in-flight viewer branch succeeds after the viewer closes, and drops stale feedback on project switch", async () => {
    setLocaleForTest("zh-Hans");
    const deferred = Promise.withResolvers<CreateCanvasNodeFromVersionResult>();
    const harness = mountViewerHandoffCanvas({
      onBranch: () => deferred.promise,
    });
    const view = await harness.ready();

    harness.openViewerInSlot();
    await waitFor(() => Boolean(view.queryTestID("viewer-branch-version")), "viewer opened");
    await click(view.byTestID("viewer-branch-version"));
    await click(view.byRole("button", "关闭"));
    await waitFor(() => view.queryTestID("media-viewer") === null, "viewer closed while in-flight");

    deferred.resolve({
      node: makeCanvasNode({
        node: makeNode({
          id: "branch-late",
          type: "image",
          name: "分镜一 V1",
          name_is_auto: true,
          type_locked: true,
          media: mediaFor(1),
          current_asset_id: "asset-v1",
          version_count: 0,
          selected_version_id: "",
        }),
        x: 360,
        y: 100,
        width: 224,
        height: 126,
      }),
      config_restored: true,
      skipped_removed_count: 0,
      skipped_removed_names: [],
      skipped_unwired_text_count: 0,
      skipped_unwired_text_names: [],
    });
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "late in-flight handoff shown");
    expect(view.byTestID("canvas-notice").textContent).toBe("已将 V1 拉出为独立节点「分镜一 V1」");
    await view.unmount();

    // 切换项目丢弃旧项目待交接成功记录，避免污染新项目画布
    const staleDeferred = Promise.withResolvers<CreateCanvasNodeFromVersionResult>();
    const switchHarness = mountViewerHandoffCanvas({
      onBranch: () => staleDeferred.promise,
    });
    const switchView = await switchHarness.ready();
    switchHarness.openViewerInSlot();
    await waitFor(
      () => Boolean(switchView.queryTestID("viewer-branch-version")),
      "switch viewer opened",
    );
    await click(switchView.byTestID("viewer-branch-version"));
    await switchView.rerender(switchHarness.renderCanvas("proj-2"));
    await flushMicrotasks(2);
    staleDeferred.resolve({
      node: makeCanvasNode({
        node: makeNode({
          id: "branch-stale",
          type: "image",
          name: "旧项目节点",
          name_is_auto: true,
          type_locked: true,
          media: mediaFor(1),
          current_asset_id: "asset-v1",
          version_count: 0,
          selected_version_id: "",
        }),
        x: 360,
        y: 100,
        width: 224,
        height: 126,
      }),
      config_restored: true,
      skipped_removed_count: 0,
      skipped_removed_names: [],
      skipped_unwired_text_count: 0,
      skipped_unwired_text_names: [],
    });
    await flushMicrotasks(2);
    await act(async () => {
      switchHarness.getSlot().setViewer(null);
    });
    await flushMicrotasks(2);
    expect(switchView.queryTestID("canvas-notice")).toBeNull();
  });

  test("surfaces late create failure and reload failure after viewer closes, and starts 3200ms TTL after reload finishes", async () => {
    setLocaleForTest("zh-Hans");

    // 1. 关闭查看器后在途创建失败 → 画布底部展示本地化错误提示
    const createFailDeferred = Promise.withResolvers<CreateCanvasNodeFromVersionResult>();
    const createFailHarness = mountViewerHandoffCanvas({
      onBranch: () => createFailDeferred.promise,
    });
    const createFailView = await createFailHarness.ready();
    createFailHarness.openViewerInSlot();
    await waitFor(
      () => Boolean(createFailView.queryTestID("viewer-branch-version")),
      "viewer opened for late create failure",
    );
    await click(createFailView.byTestID("viewer-branch-version"));
    await click(createFailView.byRole("button", "关闭"));
    await waitFor(
      () => createFailView.queryTestID("media-viewer") === null,
      "viewer closed before create failure",
    );
    createFailDeferred.reject(new Error('kurobako_err:{"code":"version_not_found"}'));
    await waitFor(
      () => Boolean(createFailView.queryTestID("canvas-error")),
      "late create failure shown on canvas",
    );
    expect(createFailView.byTestID("canvas-error").textContent).toBe("生成版本不存在");
    expect(createFailView.queryTestID("canvas-notice")).toBeNull();
    await createFailView.unmount();

    // 2. 关闭查看器后在途重读失败 → 画布底部展示重读失败轻提示并支持实时切换语言
    const reloadFailGate = Promise.withResolvers<void>();
    const reloadFailHarness = mountViewerHandoffCanvas({
      onReloadAfterBranch: () => reloadFailGate.promise,
    });
    const reloadFailView = await reloadFailHarness.ready();
    reloadFailHarness.openViewerInSlot();
    await waitFor(
      () => Boolean(reloadFailView.queryTestID("viewer-branch-version")),
      "viewer opened for late reload failure",
    );
    await click(reloadFailView.byTestID("viewer-branch-version"));
    await click(reloadFailView.byRole("button", "关闭"));
    await waitFor(
      () => reloadFailView.queryTestID("media-viewer") === null,
      "viewer closed before reload failure",
    );
    reloadFailGate.reject(new Error("timeout"));
    await waitFor(
      () => Boolean(reloadFailView.queryTestID("canvas-notice")),
      "late reload failure notice shown",
    );
    expect(reloadFailView.byTestID("canvas-notice").textContent).toBe(
      "已将 V1 拉出为独立节点「分镜一 V1」，但画布刷新失败：媒体操作失败，请重试；元数据缺失，已使用默认配置",
    );
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(reloadFailView.byTestID("canvas-notice").textContent).toBe(
      'Branched V1 to "分镜一 V1", but canvas refresh failed: Media operation failed. Please try again; metadata missing, used default config',
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    await reloadFailView.unmount();

    // 3. reloadCanvas 耗时（2500ms）不得提前消耗 3200ms 交接有效期
    const clock = installFakeClock();
    const slowReloadGate = Promise.withResolvers<void>();
    const slowReloadHarness = mountViewerHandoffCanvas({
      onReloadAfterBranch: () => slowReloadGate.promise,
    });
    const slowReloadView = await slowReloadHarness.ready();
    slowReloadHarness.openViewerInSlot();
    await waitFor(
      () => Boolean(slowReloadView.queryTestID("viewer-branch-version")),
      "viewer opened for slow reload ttl",
    );
    await click(slowReloadView.byTestID("viewer-branch-version"));
    await flushMicrotasks(2);
    await clock.advance(2500);
    expect(slowReloadView.queryTestID("viewer-branch-feedback")).toBeNull();
    slowReloadGate.resolve();
    await waitFor(
      () => Boolean(slowReloadView.queryTestID("viewer-branch-feedback")),
      "feedback shown after slow reload",
    );
    await clock.advance(1000);
    await click(slowReloadView.byRole("button", "关闭"));
    await waitFor(
      () => Boolean(slowReloadView.queryTestID("canvas-notice")),
      "notice handed off with full remaining ttl",
    );
    await clock.advance(1800);
    expect(slowReloadView.queryTestID("canvas-notice")).not.toBeNull();
    await clock.advance(500);
    expect(slowReloadView.queryTestID("canvas-notice")).toBeNull();
    await slowReloadView.unmount();

    // 4. 查看器 A 发起拉出 → 关闭 A → 重新打开查看器 B → A 请求失败：画布仍呈现错误提示不丢失
    const sessionFailDeferred = Promise.withResolvers<CreateCanvasNodeFromVersionResult>();
    const sessionFailHarness = mountViewerHandoffCanvas({
      onBranch: () => sessionFailDeferred.promise,
    });
    const sessionFailView = await sessionFailHarness.ready();
    sessionFailHarness.openViewerInSlot();
    await waitFor(
      () => Boolean(sessionFailView.queryTestID("viewer-branch-version")),
      "viewer A opened",
    );
    await click(sessionFailView.byTestID("viewer-branch-version"));
    await click(sessionFailView.byRole("button", "关闭"));
    await waitFor(() => sessionFailView.queryTestID("media-viewer") === null, "viewer A closed");
    sessionFailHarness.openViewerInSlot();
    await waitFor(
      () => Boolean(sessionFailView.queryTestID("viewer-branch-version")),
      "viewer B reopened",
    );
    sessionFailDeferred.reject(new Error('kurobako_err:{"code":"version_not_found"}'));
    await waitFor(
      () => Boolean(sessionFailView.queryTestID("canvas-error")),
      "viewer A late failure surfaced while viewer B is open",
    );
    expect(sessionFailView.byTestID("canvas-error").textContent).toBe("生成版本不存在");
    expect(sessionFailView.queryTestID("media-viewer")).not.toBeNull();
  });
});
