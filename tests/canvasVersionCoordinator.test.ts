import { describe, expect, test } from "bun:test";
import { formatVersionApplyNotice } from "@/features/canvas/canvasVersionCoordinator";
import type { DraftOverwritePreview } from "@/features/configuration/draftOverwrite";
import {
  createVersionCoordinatorHarness,
  StubVersionDraftController,
} from "./helpers/coordinators";
import {
  makeApplyVersionResult,
  makeDraft,
  makeVersion,
  nodeReferenceSlot,
} from "./helpers/factories";

const taskLockedMsg = "节点存在未结束的生成任务，暂时无法修改内容";
const newVer = makeVersion({ id: "new-version" });
const oldNode = { selected_version_id: "old-version", current_asset_id: "old-asset" };
const applied = { status: "applied", message: "已应用到草稿" } as const;
type Har = ReturnType<typeof createVersionCoordinatorHarness>;
const makeHar = (node = oldNode) => createVersionCoordinatorHarness({ node });
const stub = (har: Har) => har.controller as StubVersionDraftController;
const defer = () => Promise.withResolvers<void>();
const defer2 = () => [defer(), defer()] as const;
const sels = (...ids: string[]) => ids.map((versionID) => ({ nodeID: "node", versionID }));
const applyCfg = (har: Har, verID = "new-version") =>
  har.coordinator.applyVersionConfig("node", verID);
const switchApply = (
  har: Har,
  plan?: Parameters<Har["coordinator"]["switchVersionAndApplyConfig"]>[2],
) => har.coordinator.switchVersionAndApplyConfig("node", newVer, plan);
const expectRes = (promise: Promise<unknown>, status: string, message: string) =>
  expect(promise).resolves.toEqual({ status, message });
const expectSwitch = (promise: Promise<unknown>, status: string, message: string) =>
  expect(promise).resolves.toEqual({ apply: { status, message } });

const model = {
  providerID: "provider",
  providerLabel: "服务商",
  modelID: "model",
  modelLabel: "模型",
  inputMode: "text-to-video",
  inputModeLabel: "文生视频",
};
const makePreview = (): DraftOverwritePreview => ({
  sourceLabel: "版本 V2",
  beforeModel: model,
  afterModel: model,
  modelChanged: false,
  promptBefore: "当前提示词",
  promptAfter: "版本提示词",
  promptChanged: true,
  changedParameterKeys: [],
  preservedWireCount: 0,
  replaced: [],
  added: [],
  skipped: [],
});

describe("formatVersionApplyNotice & applyVersionConfig", () => {
  test("formats skipped notices and applies through draft controller without canvas undo", async () => {
    expect(
      formatVersionApplyNotice(
        makeApplyVersionResult(makeDraft(), {
          skipped_removed_names: ["ignored"],
          skipped_unwired_text_names: ["ignored"],
        }),
      ),
    ).toBe("");
    const skipped = createVersionCoordinatorHarness({
      initialApplyResult: makeApplyVersionResult(makeDraft({ revision: 2 }), {
        skipped_removed_count: 1,
        skipped_removed_names: ["旧图"],
        skipped_unwired_text_count: 2,
        skipped_unwired_text_names: ["提示 A", "提示 B"],
      }),
    });
    const skipNotice = "已跳过 1 项已删除参考（旧图）、2 项未连线文本输入（提示 A、提示 B）";
    const notice = `已应用到草稿；${skipNotice}`;
    await expectRes(applyCfg(skipped), "applied", notice);
    expect(skipped.calls.notices).toEqual([notice]);
    expect(skipped.calls.expectedRevisions).toEqual([9]);
    expect(skipped.calls.reloads).toEqual(["node"]);
    expect(skipped.undoHistory.size).toBe(0);
    expect(stub(skipped).applyCalls[0]).toEqual({
      expectedRevision: 9,
      notice: skipNotice,
      options: {
        basis: { revision: 9, wires: [] },
        coupledToken: "node:application:version:123:1",
        expectedRevision: 9,
      },
    });

    const plain = createVersionCoordinatorHarness();
    await expect(applyCfg(plain)).resolves.toEqual(applied);
    expect(plain.calls.notices).toEqual(["已应用到草稿"]);
  });

  test("guards task lock and reports write-failed and reload-failed outcomes", async () => {
    const locked = createVersionCoordinatorHarness();
    locked.lockedNodes.add("node");
    await expect(applyCfg(locked)).rejects.toThrow(taskLockedMsg);
    expect(locked.calls.controllerRequests).toEqual([]);

    for (const [setup, status, msg, reloads] of [
      [
        (har: Har) => {
          stub(har).applyFailure = new Error("配置读取失败");
        },
        "write-failed",
        "配置读取失败",
        [],
      ],
      [
        (har: Har) => {
          har.state.reloadError = new Error("画布读取失败");
        },
        "reload-failed",
        "配置已写入草稿，但画布重读失败：画布读取失败",
        ["node"],
      ],
    ] as const) {
      const har = createVersionCoordinatorHarness();
      setup(har);
      await expectRes(applyCfg(har), status, msg);
      expect(har.calls.reloads).toEqual([...reloads]);
      expect(har.undoHistory.size).toBe(0);
    }
  });
});

describe("CanvasVersionCoordinator switchVersion & retryVersionConfig", () => {
  test("guards task lock, already-selected no-op, node read error, and select failure", async () => {
    const locked = makeHar();
    locked.lockedNodes.add("node");
    await expect(switchApply(locked)).rejects.toThrow(taskLockedMsg);
    expect(locked.calls.getNodeCalls).toBe(0);

    const same = makeHar({ selected_version_id: "new-version", current_asset_id: "" });
    await switchApply(same);
    expect(same.calls.getNodeCalls).toBe(1);
    expect(same.calls.selects).toEqual([]);

    const readErr = makeHar();
    const failure = new Error("节点读取失败");
    readErr.state.getNodeError = failure;
    await expect(readErr.coordinator.switchVersion("node", newVer)).rejects.toBe(failure);

    const selectErr = makeHar();
    selectErr.state.selectErrors.set("new-version", new Error("版本不可用"));
    await expect(switchApply(selectErr)).rejects.toThrow("版本不可用");
    expect(selectErr.calls.reloads).toEqual([]);
    expect(selectErr.undoHistory.size).toBe(0);
  });

  test("switches version, restores through canvas undo, and keeps reload failure recoverable", async () => {
    const har = makeHar();
    await har.coordinator.switchVersion("node", newVer);
    expect(har.calls.selects).toEqual(sels("new-version"));
    expect(har.undoHistory.size).toBe(1);
    expect(stub(har).applyCalls).toEqual([]);

    await har.undoHistory.undo();
    expect(har.calls.selects).toEqual(sels("new-version", "old-version"));
    expect(har.calls.contentSets).toEqual([]);
    expect(har.calls.reloads).toEqual(["node", "node"]);
    expect(har.undoHistory.size).toBe(0);

    const reloadErr = makeHar();
    reloadErr.state.reloadError = new Error("画布读取失败");
    await expectSwitch(
      reloadErr.coordinator.switchVersion("node", newVer),
      "reload-failed",
      "版本已选用，但画布重读失败：画布读取失败",
    );
    expect(reloadErr.undoHistory.size).toBe(1);
  });

  test("couples switch undo token when tracked and skips coupled undo when untracked or failed", async () => {
    const coupled = makeHar();
    await expect(switchApply(coupled)).resolves.toEqual({ apply: applied });
    expect(stub(coupled).applyCalls[0]?.options).toEqual({
      coupledToken: "node:switch:new-version:123",
    });
    await coupled.undoHistory.undo();
    expect(stub(coupled).undoTokens).toEqual(["node:switch:new-version:123"]);

    const partial = makeHar();
    stub(partial).applyFailure = new Error("配置应用失败");
    await expectSwitch(switchApply(partial), "write-failed", "配置应用失败");
    expect(partial.state.node.selected_version_id).toBe("new-version");
    expect(partial.calls.events).toEqual(["reload:node"]);
    await partial.undoHistory.undo();
    expect(stub(partial).undoTokens).toEqual([]);

    const untracked = makeHar();
    stub(untracked).trackCoupled = false;
    await switchApply(untracked);
    await untracked.undoHistory.undo();
    expect(stub(untracked).undoTokens).toEqual([]);
    expect(untracked.state.node.selected_version_id).toBe("old-version");
  });

  test("retries draft application with independent undo and rejects if selected version changed", async () => {
    const har = makeHar();
    stub(har).applyFailure = new Error("配置应用失败");
    await switchApply(har);
    stub(har).applyFailure = undefined;
    await expect(har.coordinator.retryVersionConfig("node", newVer)).resolves.toEqual(applied);
    expect(har.calls.selects).toEqual(sels("new-version"));
    expect(stub(har).applyCalls[0]?.options?.coupledToken).toMatch(/^node:retry:new-version:/);
    expect(har.undoHistory.size).toBe(2);
    await har.undoHistory.undo();
    expect(stub(har).undoTokens).toHaveLength(1);
    expect(har.state.node.selected_version_id).toBe("new-version");
    await har.undoHistory.undo();
    expect(har.state.node.selected_version_id).toBe("old-version");

    const stale = makeHar({ selected_version_id: "other-version", current_asset_id: "old-asset" });
    await expectRes(
      stale.coordinator.retryVersionConfig("node", newVer),
      "write-failed",
      "当前选用版本已变化，无法继续应用该版本配置",
    );
    expect(stale.calls.expectedRevisions).toEqual([]);
    expect(stale.calls.reloads).toEqual([]);
  });
});

describe("CanvasVersionCoordinator overwrite preview & queue handoff", () => {
  test("confirms overwrite, cancels cleanly, and refreshes preview on revision or wire change", async () => {
    const preview = makePreview();
    const mkPreviewH = (
      confirm: boolean,
      execRev = 4,
      nextPlan?: () => Promise<{
        basis: { revision: number; wires: string[] };
        preview: DraftOverwritePreview;
      }>,
      wires = [] as ReturnType<typeof nodeReferenceSlot>[],
    ) => {
      const har = createVersionCoordinatorHarness({
        previewVersionConfig:
          nextPlan ?? (async () => ({ basis: { revision: 4, wires: [] }, preview })),
        confirmDraftOverwrite: async () => confirm,
        getNodeDraft: () => makeDraft({ revision: execRev, prompt: "initial", references: wires }),
      });
      stub(har).executeRevision = execRev;
      return har;
    };
    const accepted = mkPreviewH(true);
    await expect(applyCfg(accepted, "version")).resolves.toEqual(applied);
    expect(accepted.calls.previews).toEqual(["node:version"]);
    expect(accepted.calls.confirmations).toEqual([preview]);
    expect(accepted.calls.expectedRevisions).toEqual([4]);
    expect(accepted.calls.appliedReceipts[0]?.label).toBe("已应用生成版本配置");

    const cancelled = mkPreviewH(false);
    await expectRes(applyCfg(cancelled, "version"), "cancelled", "已取消应用配置");
    expect(cancelled.calls.expectedRevisions).toEqual([]);

    let revCalls = 0;
    const revH = mkPreviewH(true, 8, async () => ({
      basis: { revision: revCalls++ === 0 ? 7 : 8, wires: [] },
      preview,
    }));
    stub(revH).respectExpectedRevision = true;
    await expect(applyCfg(revH, "version")).resolves.toEqual(applied);
    expect([revCalls, revH.calls.confirmations.length]).toEqual([2, 2]);
    expect(revH.calls.expectedRevisions).toEqual([8]);

    let wireCalls = 0;
    const wireH = mkPreviewH(
      true,
      7,
      async () => ({
        basis: {
          revision: 7,
          wires: [
            wireCalls++ === 0
              ? "source\u0000asset-old\u0000reference"
              : "source\u0000asset-new\u0000reference",
          ],
        },
        preview,
      }),
      [nodeReferenceSlot("source", "asset-new")],
    );
    await expect(applyCfg(wireH, "version")).resolves.toEqual(applied);
    expect([wireCalls, wireH.calls.confirmations.length]).toEqual([2, 2]);
  });

  test("keeps selected version and reports preview-changed when upstream wire changes mid-switch", async () => {
    let freshAssetID = "asset-old";
    const har = createVersionCoordinatorHarness({
      node: { selected_version_id: "old-version" },
      getNodeDraft: () =>
        makeDraft({
          revision: 7,
          prompt: "initial",
          references: [nodeReferenceSlot("source", freshAssetID)],
        }),
    });
    har.state.selectBarrier = async () => void (freshAssetID = "asset-new");
    await expectSwitch(
      switchApply(har, {
        basis: { revision: 7, wires: ["source\u0000asset-old\u0000reference"] },
        preview: makePreview(),
      }),
      "preview-changed",
      "草稿已更新，请重新确认覆盖内容",
    );
    expect(har.state.node.selected_version_id).toBe("new-version");
    expect(har.calls.confirmations).toEqual([]);
  });

  test("runs version actions outside queue while undo waits inside, and skips stale switch undo", async () => {
    const har = createVersionCoordinatorHarness({
      node: oldNode,
      initialVersions: [makeVersion({ id: "unused-version" })],
      initialDeleteVersions: [
        makeVersion({ id: "remaining-a" }),
        makeVersion({ id: "remaining-b" }),
      ],
    });
    const [bStart, bRel] = defer2();
    const blocker = har.queue.enqueue(async () => (bStart.resolve(), bRel.promise));
    await bStart.promise;
    await har.coordinator.switchVersion("node", newVer);
    await expect(applyCfg(har)).resolves.toEqual(applied);
    await har.coordinator.deleteGenerationVersion("node", "unused-version");

    const undo = har.undoHistory.undo();
    await Promise.resolve();
    await Promise.resolve();
    expect(har.calls.selects).toEqual(sels("new-version"));
    bRel.resolve();
    await blocker;
    await undo;
    expect(har.calls.selects).toEqual(sels("new-version", "old-version"));

    const raceH = makeHar();
    const previous: string[] = [];
    raceH.undoHistory.push(async () => void previous.push("previous"));
    const [[rbStart, rbEnd], [selStart, selEnd], [relStart, relEnd]] = [
      defer2(),
      defer2(),
      defer2(),
    ];
    const rBlocker = raceH.queue.enqueue(async () => (rbStart.resolve(), rbEnd.promise));
    await rbStart.promise;
    raceH.state.selectBarrier = async (id) =>
      id === "new-version" ? (selStart.resolve(), await selEnd.promise) : undefined;
    raceH.state.reloadBarrier = async () => {
      raceH.state.reloadBarrier = undefined;
      relStart.resolve();
      await relEnd.promise;
    };
    const switching = raceH.coordinator.switchVersion("node", newVer);
    await selStart.promise;
    const raceUndo = raceH.undoHistory.undo();
    selEnd.resolve();
    await relStart.promise;
    rbEnd.resolve();
    await rBlocker;
    await raceUndo;
    expect(previous).toEqual([]);
    expect(raceH.calls.selects).toEqual(sels("new-version", "old-version"));
    expect(raceH.undoHistory.size).toBe(1);
    relEnd.resolve();
    await switching;

    const staleH = makeHar();
    await staleH.coordinator.switchVersion("node", newVer);
    staleH.setNode({ selected_version_id: "other-version" });
    await staleH.undoHistory.undo();
    expect(staleH.calls.selects).toEqual(sels("new-version"));
    expect(staleH.calls.contentSets).toEqual([]);
    expect(staleH.calls.reloads).toEqual(["node"]);
    expect(staleH.undoHistory.size).toBe(0);
  });
});
