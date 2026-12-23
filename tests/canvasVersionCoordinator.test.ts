import { describe, expect, test } from "bun:test";
import type {
  ApplyVersionConfigResult,
  Node,
  NodeConfig,
  NodeVersion,
  SelectVersionResult,
} from "@/api/client";
import {
  createCanvasVersionOperations,
  formatVersionApplyNotice,
} from "@/features/canvas/configOverwritePreview";
import type {
  ConfigApplicationReceipt,
  VersionApplyError,
} from "@/components/shared/workspaceContracts";
import type { ConfigOverwritePreview, ConfigPreviewPlan } from "@/lib/configOverwrite";
import { setLocaleForTest } from "@/lib/i18n";
import {
  makeApplyVersionResult,
  makeConfig,
  makeNode,
  makeVersion,
} from "./helpers/factories";
import { flushMicrotasks } from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

interface HarnessOptions {
  node?: Partial<Node>;
  initialApplyResult?: ApplyVersionConfigResult;
  initialVersions?: NodeVersion[];
  initialDeleteVersions?: NodeVersion[];
  previewVersionConfig?: (nodeID: string, versionID: string) => Promise<ConfigPreviewPlan>;
  confirmConfigOverwrite?: (preview: ConfigOverwritePreview) => Promise<boolean>;
  getNodeConfig?: () => NodeConfig;
  applyVersionConfig?: (
    nodeID: string,
    versionID: string,
    expectedRevision: number,
    expectedWireSignature: string,
    expectedSelectedVersionID: string,
  ) => Promise<ApplyVersionConfigResult>;
}

function createVersionHarness(options: HarnessOptions = {}) {
  const lockedNodes = new Set<string>();
  const calls = {
    events: [] as string[],
    notices: [] as string[],
    errors: [] as string[],
    flushes: [] as string[],
    selects: [] as Array<{ nodeID: string; versionID: string }>,
    atomicSelects: [] as Array<{
      nodeID: string;
      versionID: string;
      applyConfig: boolean;
      expectedConfigRevision: number;
      expectedWireSignature: string;
    }>,
    deletes: [] as Array<{ nodeID: string; versionID: string }>,
    reloads: [] as string[],
    applyConfigs: [] as Array<{
      nodeID: string;
      versionID: string;
      expectedRevision: number;
      expectedWireSignature: string;
      expectedSelectedVersionID: string;
    }>,
    expectedRevisions: [] as number[],
    getNodeConfigCalls: [] as string[],
    collapsed: [] as string[],
    previews: [] as string[],
    confirmations: [] as ConfigOverwritePreview[],
    appliedReceipts: [] as ConfigApplicationReceipt[],
    versionApplyErrors: [] as Array<VersionApplyError | null>,
    getNodeCalls: 0,
  };
  const state = {
    node: makeNode({ next_version_number: 3, version_count: 2, ...options.node }),
    nodeConfigRevision: 9,
    nodeVersions: options.initialVersions ?? [
      makeVersion({ id: "version" }),
      makeVersion({ id: "other" }),
    ],
    applyResult: options.initialApplyResult ?? makeApplyVersionResult(),
    applyError: undefined as unknown,
    deleteRemaining: options.initialDeleteVersions ?? [],
    selectErrors: new Map<string, unknown>(),
    deleteError: undefined as unknown,
    getNodeError: undefined as unknown,
    selectBarrier: undefined as ((versionID: string) => Promise<void>) | undefined,
    reloadError: undefined as unknown,
  };
  const selectNodeVersionWithConfig = async (
    nodeID: string,
    versionID: string,
    applyConfig: boolean,
    expectedConfigRevision: number,
    expectedWireSignature: string,
  ): Promise<SelectVersionResult> => {
    calls.atomicSelects.push({
      nodeID,
      versionID,
      applyConfig,
      expectedConfigRevision,
      expectedWireSignature,
    });
    if (state.selectBarrier) await state.selectBarrier(versionID);
    const failure = state.selectErrors.get(versionID);
    if (failure) throw failure;
    if (applyConfig && state.applyError) throw state.applyError;
    state.node = { ...state.node, selected_version_id: versionID };
    return {
      node: { ...state.node },
      applied_config: applyConfig,
      apply_result: applyConfig ? state.applyResult : undefined,
      undo_command_id: "cmd-atomic-switch",
    };
  };
  const ops = createCanvasVersionOperations({
    projectID: "proj-1",
    getFlow: () => null,
    enqueue: (work) => work(),
    isTaskLocked: (nodeID) => lockedNodes.has(nodeID),
    getNode: async () => {
      calls.getNodeCalls += 1;
      if (state.getNodeError) throw state.getNodeError;
      return { ...state.node };
    },
    selectNodeVersion: async (nodeID, versionID) => {
      calls.selects.push({ nodeID, versionID });
      if (state.selectBarrier) await state.selectBarrier(versionID);
      const failure = state.selectErrors.get(versionID);
      if (failure) throw failure;
      state.node = { ...state.node, selected_version_id: versionID };
      return { ...state.node };
    },
    selectNodeVersionWithConfig,
    flushConfig: async (nodeID) => {
      calls.flushes.push(nodeID);
    },
    applyVersionConfig: async (
      nodeID,
      versionID,
      expectedRevision,
      expectedWireSignature,
      expectedSelectedVersionID,
    ) => {
      calls.expectedRevisions.push(expectedRevision);
      calls.applyConfigs.push({
        nodeID,
        versionID,
        expectedRevision,
        expectedWireSignature,
        expectedSelectedVersionID,
      });
      if (state.applyError) throw state.applyError;
      if (options.applyVersionConfig) {
        return options.applyVersionConfig(
          nodeID,
          versionID,
          expectedRevision,
          expectedWireSignature,
          expectedSelectedVersionID,
        );
      }
      return state.applyResult;
    },
    getNodeConfig: async (nodeID) => {
      calls.getNodeConfigCalls.push(nodeID);
      return (
        options.getNodeConfig?.() ??
        makeConfig({ revision: state.nodeConfigRevision, prompt: "initial" })
      );
    },
    deleteGenerationVersion: async (nodeID, versionID) => {
      calls.deletes.push({ nodeID, versionID });
      if (state.deleteError) throw state.deleteError;
      return state.deleteRemaining;
    },
    listNodeVersions: async () => state.nodeVersions,
    reloadCanvas: async (changedNodeID) => {
      calls.reloads.push(changedNodeID ?? "");
      calls.events.push(`reload:${changedNodeID ?? "all"}`);
      if (state.reloadError) throw state.reloadError;
    },
    onCollapseVersionUI: (nodeID) => calls.collapsed.push(nodeID),
    onNotice: (message) => {
      calls.notices.push(message);
      calls.events.push(`notice:${message}`);
    },
    onError: (message) => {
      calls.errors.push(message);
      calls.events.push(`error:${message}`);
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : "未知错误"),
    previewVersionConfig: async (nodeID, versionID) => {
      calls.previews.push(`${nodeID}:${versionID}`);
      return options.previewVersionConfig
        ? options.previewVersionConfig(nodeID, versionID)
        : {
            basis: { revision: state.nodeConfigRevision, wire_signature: "[]" },
            preview: null,
            versionNumber: 2,
          };
    },
    confirmConfigOverwrite: async (preview) => {
      calls.confirmations.push(preview);
      return options.confirmConfigOverwrite ? options.confirmConfigOverwrite(preview) : true;
    },
    onConfigApplied: (receipt) => calls.appliedReceipts.push(receipt),
    onVersionApplyError: (applyError) => calls.versionApplyErrors.push(applyError),
    onClearVersionApplyError: () => calls.versionApplyErrors.push(null),
  });
  return { ops, calls, state, lockedNodes };
}

const taskLockedMsg = "节点存在未结束的生成任务，暂时无法修改内容";
const newVer = makeVersion({ id: "new-version" });
const oldNode = { selected_version_id: "old-version", current_asset_id: "old-asset" };
const applied = { status: "applied", message: "已应用配置" } as const;
type Har = ReturnType<typeof createVersionHarness>;
const makeHar = (node = oldNode) => createVersionHarness({ node });
const sels = (...ids: string[]) => ids.map((versionID) => ({ nodeID: "node", versionID }));
const applyCfg = (har: Har, verID = "new-version") => har.ops.applyVersionConfig("node", verID);
const switchApply = (
  har: Har,
  plan?: Parameters<Har["ops"]["switchVersionAndApplyConfig"]>[2],
) => har.ops.switchVersionAndApplyConfig("node", newVer, plan);

const model = {
  providerID: "provider",
  providerLabel: "供应商",
  modelID: "model",
  modelLabel: "模型",
  inputMode: "text-to-video",
  inputModeLabel: "文生视频",
};
const makePreview = (): ConfigOverwritePreview => ({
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
  test("formats skipped notices and applies version config directly", async () => {
    expect(
      formatVersionApplyNotice(
        makeApplyVersionResult(makeConfig(), {
          skipped_removed_names: ["ignored"],
          skipped_unwired_text_names: ["ignored"],
        }),
      ),
    ).toBe("");
    const skipped = createVersionHarness({
      initialApplyResult: makeApplyVersionResult(makeConfig({ revision: 2 }), {
        skipped_removed_count: 1,
        skipped_removed_names: ["旧图"],
        skipped_unwired_text_count: 2,
        skipped_unwired_text_names: ["提示 A", "提示 B"],
        undo_command_id: "cmd-apply-1",
      }),
    });
    const skipNotice = "已跳过 1 项已删除参考（旧图）、2 项未连线文本输入（提示 A、提示 B）";
    const notice = `已应用配置；${skipNotice}`;
    await expect(applyCfg(skipped)).resolves.toEqual({ status: "applied", message: notice });
    expect(skipped.calls.notices).toEqual([]);
    expect(skipped.calls.expectedRevisions).toEqual([9]);
    expect(skipped.calls.applyConfigs).toEqual([
      {
        nodeID: "node",
        versionID: "new-version",
        expectedRevision: 9,
        expectedWireSignature: "[]",
        expectedSelectedVersionID: "",
      },
    ]);
    expect(skipped.calls.reloads).toEqual(["node"]);
    expect(skipped.calls.appliedReceipts).toEqual([
      {
        kind: "apply-config-only",
        nodeID: "node",
        versionID: "new-version",
        versionNumber: 2,
        commitSeq: 1,
        skipped: {
          removedCount: 1,
          removedNames: ["旧图"],
          unwiredTextCount: 2,
          unwiredTextNames: ["提示 A", "提示 B"],
        },
        undoCommandID: "cmd-apply-1",
      },
    ]);
    expect(skipped.calls.versionApplyErrors).toEqual([null]);

    const plain = createVersionHarness();
    await expect(applyCfg(plain)).resolves.toEqual(applied);
    expect(plain.calls.notices).toEqual([]);
    expect(plain.calls.appliedReceipts).toEqual([
      {
        kind: "apply-config-only",
        nodeID: "node",
        versionID: "new-version",
        versionNumber: 2,
        commitSeq: 1,
      },
    ]);

    const noopSkipped = createVersionHarness({
      initialApplyResult: makeApplyVersionResult(makeConfig({ revision: 2 }), {
        skipped_removed_count: 1,
        skipped_removed_names: ["旧图"],
      }),
    });
    await expect(applyCfg(noopSkipped)).resolves.toEqual({
      status: "applied",
      message: "已应用配置；已跳过 1 项已删除参考（旧图）",
    });
    expect(noopSkipped.calls.notices).toEqual([]);
    expect(noopSkipped.calls.appliedReceipts).toEqual([
      {
        kind: "apply-config-only",
        nodeID: "node",
        versionID: "new-version",
        versionNumber: 2,
        commitSeq: 1,
        skipped: {
          removedCount: 1,
          removedNames: ["旧图"],
          unwiredTextCount: 0,
          unwiredTextNames: [],
        },
      },
    ]);
  });

  test("guards task lock and reports write-failed and reload-failed outcomes without premature receipt", async () => {
    const locked = createVersionHarness();
    locked.lockedNodes.add("node");
    await expect(applyCfg(locked)).rejects.toThrow(taskLockedMsg);
    expect(locked.calls.previews).toEqual([]);

    const previewErr = createVersionHarness({
      previewVersionConfig: async () => {
        throw new Error("元数据丢失");
      },
    });
    await expect(applyCfg(previewErr)).resolves.toEqual({
      status: "write-failed",
      message: "无法生成配置差异预览：元数据丢失",
    });
    expect(previewErr.calls.appliedReceipts).toEqual([]);
    expect(previewErr.calls.versionApplyErrors).toEqual([
      {
        kind: "write-failed",
        nodeID: "node",
        versionID: "new-version",
        message: "无法生成配置差异预览：元数据丢失",
      },
    ]);

    const writeErr = createVersionHarness();
    writeErr.state.applyError = new Error("配置读取失败");
    await expect(applyCfg(writeErr)).resolves.toEqual({
      status: "write-failed",
      message: "配置读取失败",
    });
    expect(writeErr.calls.reloads).toEqual([]);
    expect(writeErr.calls.appliedReceipts).toEqual([]);
    expect(writeErr.calls.versionApplyErrors).toEqual([
      {
        kind: "write-failed",
        nodeID: "node",
        versionID: "new-version",
        versionNumber: 2,
        message: "配置读取失败",
      },
    ]);

    const reloadErr = createVersionHarness({
      initialApplyResult: makeApplyVersionResult(makeConfig({ revision: 2 }), {
        undo_command_id: "cmd-reload-1",
      }),
    });
    reloadErr.state.reloadError = new Error("画布读取失败");
    await expect(applyCfg(reloadErr)).resolves.toEqual({
      status: "reload-failed",
      message: "配置已写入，但画布重读失败：画布读取失败",
    });
    expect(reloadErr.calls.reloads).toEqual(["node"]);
    expect(reloadErr.calls.appliedReceipts).toEqual([]);
    expect(reloadErr.calls.versionApplyErrors).toEqual([
      {
        kind: "reload-failed",
        nodeID: "node",
        versionID: "new-version",
        versionNumber: 2,
        message: "配置已写入，但画布重读失败：画布读取失败",
        pendingReceipt: {
          kind: "apply-config-only",
          nodeID: "node",
          versionID: "new-version",
          versionNumber: 2,
          commitSeq: 1,
          undoCommandID: "cmd-reload-1",
        },
      },
    ]);
  });
});

describe("version switch, retry recovery, and overwrite conflict checks", () => {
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
    await expect(readErr.ops.switchVersion("node", newVer)).rejects.toBe(failure);

    const selectErr = makeHar();
    selectErr.state.selectErrors.set("new-version", new Error("版本不可用"));
    await expect(switchApply(selectErr)).rejects.toThrow("版本不可用");
    expect(selectErr.calls.reloads).toEqual([]);
  });

  test("switches version, supports atomic switch-with-config, and keeps reload failure recoverable", async () => {
    const har = makeHar();
    await har.ops.switchVersion("node", newVer);
    expect(har.calls.selects).toEqual(sels("new-version"));
    expect(har.calls.reloads).toEqual(["node"]);

    const atomic = makeHar(oldNode);
    await expect(switchApply(atomic)).resolves.toEqual({ apply: applied });
    expect(atomic.calls.flushes).toEqual(["node"]);
    expect(atomic.calls.atomicSelects).toEqual([
      {
        nodeID: "node",
        versionID: "new-version",
        applyConfig: true,
        expectedConfigRevision: 9,
        expectedWireSignature: "[]",
      },
    ]);
    expect(atomic.calls.appliedReceipts).toEqual([
      {
        kind: "switch-version-with-config",
        nodeID: "node",
        versionID: "new-version",
        versionNumber: 1,
        commitSeq: 1,
        undoCommandID: "cmd-atomic-switch",
      },
    ]);

    const wireSignature = JSON.stringify([
      { source_node_id: "node-b", asset_id: "asset-b", role: "last_frame" },
      { source_node_id: "node-a", asset_id: "asset-a", role: "first_frame" },
    ]);
    const wirePlan: ConfigPreviewPlan = {
      basis: { revision: 14, wire_signature: wireSignature },
      preview: null,
    };
    const atomicPlanned = createVersionHarness({ node: oldNode });
    await expect(switchApply(atomicPlanned, wirePlan)).resolves.toEqual({ apply: applied });
    expect(atomicPlanned.calls.atomicSelects).toEqual([
      {
        nodeID: "node",
        versionID: "new-version",
        applyConfig: true,
        expectedConfigRevision: 14,
        expectedWireSignature: wireSignature,
      },
    ]);

    const reloadErr = makeHar();
    reloadErr.state.reloadError = new Error("画布读取失败");
    await expect(reloadErr.ops.switchVersion("node", newVer)).resolves.toEqual({
      apply: {
        status: "reload-failed",
        message: "版本已选用，但画布重读失败：画布读取失败",
      },
    });
  });

  test("retries config application with expectedSelectedVersionID and single flush, and rejects if selected version changed", async () => {
    const har = makeHar({ selected_version_id: "new-version", current_asset_id: "old-asset" });
    har.state.applyResult = makeApplyVersionResult(makeConfig({ revision: 10 }), {
      undo_command_id: "cmd-retry-1",
    });
    await expect(
      har.ops.retryVersionConfig("node", newVer, {
        basis: { revision: 9, wire_signature: "[]" },
        preview: null,
      }),
    ).resolves.toEqual(applied);
    expect(har.calls.flushes).toEqual(["node"]);
    expect(har.calls.getNodeConfigCalls).toEqual([]);
    expect(har.calls.applyConfigs).toEqual([
      {
        nodeID: "node",
        versionID: "new-version",
        expectedRevision: 9,
        expectedWireSignature: "[]",
        expectedSelectedVersionID: "new-version",
      },
    ]);
    expect(har.calls.notices).toEqual([]);
    expect(har.calls.appliedReceipts).toEqual([
      {
        kind: "apply-config-only",
        nodeID: "node",
        versionID: "new-version",
        versionNumber: 1,
        commitSeq: 1,
        undoCommandID: "cmd-retry-1",
      },
    ]);

    const stale = makeHar({ selected_version_id: "other-version", current_asset_id: "old-asset" });
    await expect(stale.ops.retryVersionConfig("node", newVer)).resolves.toEqual({
      status: "write-failed",
      message: "当前选用版本已变化，无法继续应用该版本配置",
    });
    expect(stale.calls.expectedRevisions).toEqual([]);
    expect(stale.calls.reloads).toEqual([]);
  });

  test("confirms overwrite, cancels cleanly, and refreshes preview on revision or wire change", async () => {
    const preview = makePreview();
    const mkPreviewH = (
      confirm: boolean,
      nextPlan?: () => Promise<ConfigPreviewPlan>,
      applyVersionConfig?: HarnessOptions["applyVersionConfig"],
    ) =>
      createVersionHarness({
        previewVersionConfig:
          nextPlan ??
          (async () => ({
            basis: { revision: 4, wire_signature: "[]" },
            preview,
            versionNumber: 2,
          })),
        confirmConfigOverwrite: async () => confirm,
        ...(applyVersionConfig ? { applyVersionConfig } : {}),
      });

    const accepted = mkPreviewH(true);
    await expect(applyCfg(accepted, "version")).resolves.toEqual(applied);
    expect(accepted.calls.previews).toEqual(["node:version"]);
    expect(accepted.calls.confirmations).toEqual([preview]);
    expect(accepted.calls.expectedRevisions).toEqual([4]);

    const cancelled = mkPreviewH(false);
    await expect(applyCfg(cancelled, "version")).resolves.toEqual({
      status: "cancelled",
      message: "已取消应用配置",
    });
    expect(cancelled.calls.expectedRevisions).toEqual([]);
    expect(cancelled.calls.appliedReceipts).toEqual([]);
    expect(cancelled.calls.notices).toEqual([]);
    expect(cancelled.calls.versionApplyErrors).toEqual([]);

    let revCalls = 0;
    const revH = mkPreviewH(
      true,
      async () => ({
        basis: { revision: revCalls++ === 0 ? 7 : 8, wire_signature: "[]" },
        preview,
        versionNumber: 2,
      }),
      async (_nodeID, _versionID, expectedRevision) => {
        if (expectedRevision === 7) {
          throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        }
        return makeApplyVersionResult();
      },
    );
    await expect(applyCfg(revH, "version")).resolves.toEqual(applied);
    expect([revCalls, revH.calls.confirmations.length]).toEqual([2, 2]);
    expect(revH.calls.expectedRevisions).toEqual([7, 8]);

    let wireCalls = 0;
    const wireH = mkPreviewH(
      true,
      async () => ({
        basis: {
          revision: 7,
          wire_signature:
            wireCalls++ === 0
              ? JSON.stringify([{ source_node_id: "source", asset_id: "asset-old", role: "reference" }])
              : JSON.stringify([{ source_node_id: "source", asset_id: "asset-new", role: "reference" }]),
        },
        preview,
        versionNumber: 2,
      }),
      async (_nodeID, _versionID, _expectedRevision, expectedWireSignature) => {
        if (expectedWireSignature.includes("asset-old")) {
          throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        }
        return makeApplyVersionResult();
      },
    );
    await expect(applyCfg(wireH, "version")).resolves.toEqual(applied);
    expect([wireCalls, wireH.calls.confirmations.length]).toEqual([2, 2]);

    const conflictSwitch = createVersionHarness({
      node: { selected_version_id: "old-version" },
    });
    conflictSwitch.state.selectErrors.set(
      "new-version",
      new Error('kurobako_err:{"code":"config_revision_conflict"}'),
    );
    await expect(
      switchApply(conflictSwitch, {
        basis: {
          revision: 7,
          wire_signature: JSON.stringify([
            { source_node_id: "source", asset_id: "asset-old", role: "reference" },
          ]),
        },
        preview: makePreview(),
      }),
    ).rejects.toThrow("当前配置已更新，请重新确认覆盖内容");
    expect(conflictSwitch.state.node.selected_version_id).toBe("old-version");
    expect(conflictSwitch.calls.reloads).toEqual([]);
    expect(conflictSwitch.calls.appliedReceipts).toEqual([]);
  });

  test("guards version deletion, collapses UI under 2 versions, and retries canvas reload", async () => {
    for (const [setup, errMsg, expectedDeletes] of [
      [(har: Har) => har.lockedNodes.add("node"), taskLockedMsg, 0],
      [
        (har: Har) => {
          har.state.node.selected_version_id = "removed";
        },
        "当前选用的生成版本不能删除",
        0,
      ],
      [
        (har: Har) => {
          har.state.nodeVersions = [makeVersion({ id: "other" })];
        },
        "该生成版本已不存在，请刷新后重试",
        0,
      ],
      [
        (har: Har) => {
          har.state.nodeVersions = [makeVersion({ id: "removed" })];
          har.state.deleteError = new Error("删除版本失败");
        },
        "删除版本失败",
        1,
      ],
    ] as const) {
      const har = createVersionHarness();
      setup(har);
      await expect(har.ops.deleteGenerationVersion("node", "removed")).rejects.toThrow(errMsg);
      expect(har.calls.deletes).toHaveLength(expectedDeletes);
    }

    const collapseH = createVersionHarness({
      initialVersions: [makeVersion({ id: "removed" }), makeVersion({ id: "removed-again" })],
      initialDeleteVersions: [makeVersion({ id: "first" }), makeVersion({ id: "second" })],
    });
    await collapseH.ops.deleteGenerationVersion("node", "removed");
    expect(collapseH.calls.collapsed).toEqual([]);
    collapseH.state.deleteRemaining = [makeVersion({ id: "first" })];
    await collapseH.ops.deleteGenerationVersion("node", "removed-again");
    expect(collapseH.calls.collapsed).toEqual(["node"]);

    const reloadH = createVersionHarness();
    reloadH.state.reloadError = new Error("画布离线");
    await expect(
      reloadH.ops.switchVersionAndApplyConfig("node", newVer),
    ).resolves.toEqual({
      apply: {
        status: "reload-failed",
        message: "配置已写入，但画布重读失败：画布离线",
      },
    });
    expect(reloadH.calls.appliedReceipts).toEqual([]);
    await expect(reloadH.ops.retryVersionCanvasReload("node")).resolves.toEqual({
      status: "reload-failed",
      message: "画布重读失败：画布离线",
    });
    expect(reloadH.calls.appliedReceipts).toEqual([]);
    reloadH.state.reloadError = undefined;
    await expect(reloadH.ops.retryVersionCanvasReload("node")).resolves.toEqual({
      status: "applied",
      message: "已重新读取画布",
    });
    expect(reloadH.calls.appliedReceipts).toEqual([
      {
        kind: "switch-version-with-config",
        nodeID: "node",
        versionID: "new-version",
        versionNumber: 1,
        commitSeq: 1,
        undoCommandID: "cmd-atomic-switch",
      },
    ]);
  });

  test("preserves commit order when an earlier slow reload settles or fails after a later commit", async () => {
    const reloadGates = new Map<string, Array<ReturnType<typeof Promise.withResolvers<void>>>>();
    const takeGate = (nodeID: string) => reloadGates.get(nodeID)?.shift();
    const clearedErrors: string[] = [];
    const appliedReceipts: ConfigApplicationReceipt[] = [];
    const applyErrors: VersionApplyError[] = [];
    let nextSeq = 0;
    let selectedVersionID = "v0";

    const ops = createCanvasVersionOperations({
      projectID: "proj-1",
      getFlow: () => null,
      enqueue: (work) => work(),
      isTaskLocked: () => false,
      allocateCommitSeq: () => ++nextSeq,
      reloadCanvas: async (nodeID) => {
        const key = nodeID ?? "";
        const queue = reloadGates.get(key) ?? [];
        const gate = Promise.withResolvers<void>();
        queue.push(gate);
        reloadGates.set(key, queue);
        await gate.promise;
      },
      onCollapseVersionUI: () => {},
      onNotice: () => {},
      onError: () => {},
      confirmConfigOverwrite: async () => true,
      onConfigApplied: (receipt) => appliedReceipts.push(receipt),
      onVersionApplyError: (applyError) => {
        if (applyError) applyErrors.push(applyError);
      },
      onClearVersionApplyError: (nodeID) => clearedErrors.push(nodeID),
      previewVersionConfig: async (_nodeID, versionID) => ({
        basis: { revision: 1, wire_signature: "[]" },
        preview: null,
        versionNumber: versionID === "v1" ? 1 : 2,
      }),
      flushConfig: async () => {},
      getNode: async (nodeID) => makeNode({ id: nodeID, selected_version_id: selectedVersionID }),
      getNodeConfig: async () => makeConfig({ revision: 1 }),
      applyVersionConfig: async () =>
        makeApplyVersionResult(makeConfig({ revision: 2 }), {
          undo_command_id: "cmd-seq",
        }),
      selectNodeVersionWithConfig: async (nodeID, versionID) => {
        selectedVersionID = versionID;
        return {
          node: makeNode({ id: nodeID, selected_version_id: versionID }),
          applied_config: true,
          apply_result: makeApplyVersionResult(makeConfig({ revision: 3 }), {
            undo_command_id: "cmd-switch-seq",
          }),
          undo_command_id: "cmd-switch-seq",
        };
      },
    });

    const p1 = ops.applyVersionConfig("node-a", "v1");
    await flushMicrotasks(2);
    const p2 = ops.applyVersionConfig("node-b", "v2");
    await flushMicrotasks(2);

    // V2 先完成 reloadCanvas，应立即收到 V2 回执并记录 versionID 与 commitSeq
    takeGate("node-b")!.resolve();
    await p2;
    expect(appliedReceipts).toHaveLength(1);
    expect(appliedReceipts[0]).toMatchObject({
      kind: "apply-config-only",
      nodeID: "node-b",
      versionID: "v2",
      versionNumber: 2,
      commitSeq: 2,
    });

    // V1 慢重读随后完成（成功）：清理节点 A 错误，但绝不补发 V1 覆盖 V2
    takeGate("node-a")!.resolve();
    await p1;
    expect(appliedReceipts).toHaveLength(1);
    expect(clearedErrors).toEqual(["node-b", "node-a"]);

    // 跨节点：node-a 先写入、node-b 后写入且快重读成功、node-a 后重读失败时，
    // node-b 回执保持有效，同时保留 node-a 的 reload-failed 恢复入口；重读恢复成功时清错误但不重发旧回执
    const p3 = ops.applyVersionConfig("node-a", "v1");
    await flushMicrotasks(2);
    const p4 = ops.applyVersionConfig("node-b", "v2");
    await flushMicrotasks(2);
    takeGate("node-b")!.resolve();
    await p4;
    takeGate("node-a")!.reject(new Error("慢重读超时"));
    await p3;
    expect(appliedReceipts).toHaveLength(2);
    expect(appliedReceipts[1]?.nodeID).toBe("node-b");
    expect(applyErrors).toHaveLength(1);
    expect(applyErrors[0]).toMatchObject({
      kind: "reload-failed",
      nodeID: "node-a",
      versionID: "v1",
      pendingReceipt: {
        nodeID: "node-a",
        versionID: "v1",
        commitSeq: 3,
      },
    });

    const retryP = ops.retryVersionCanvasReload("node-a");
    await flushMicrotasks(2);
    takeGate("node-a")!.resolve();
    await expect(retryP).resolves.toEqual({ status: "applied", message: "已重新读取画布" });
    expect(clearedErrors.at(-1)).toBe("node-a");
    expect(appliedReceipts).toHaveLength(2);

    // 同节点：node-a 先发 V1（commitSeq=5）慢重读，期间同节点又完成 V2（commitSeq=6），
    // V1 的迟到失败不得触发 reload-failed 或覆盖同节点更新提交
    const p5 = ops.applyVersionConfig("node-a", "v1");
    await flushMicrotasks(2);
    const p6 = ops.switchVersionAndApplyConfig("node-a", makeVersion({ id: "v2", version_number: 2 }));
    await flushMicrotasks(2);
    const gate5 = takeGate("node-a")!;
    const gate6 = takeGate("node-a")!;
    gate6.resolve();
    await p6;
    expect(appliedReceipts).toHaveLength(3);
    expect(appliedReceipts[2]).toMatchObject({
      nodeID: "node-a",
      versionID: "v2",
      commitSeq: 6,
    });
    gate5.reject(new Error("同节点旧提交迟到失败"));
    await p5;
    expect(applyErrors).toHaveLength(1);
    expect(appliedReceipts).toHaveLength(3);
  });

  test("guards concurrent applyVersionConfig re-entry on the same node until in-flight call settles", async () => {
    const har = createVersionHarness();
    const gate = Promise.withResolvers<void>();
    har.state.reloadError = undefined;
    const ops = createCanvasVersionOperations({
      projectID: "proj-1",
      getFlow: () => null,
      enqueue: (work) => work(),
      isTaskLocked: () => false,
      reloadCanvas: async () => gate.promise,
      onCollapseVersionUI: () => {},
      onNotice: () => {},
      onError: () => {},
      confirmConfigOverwrite: async () => true,
      onConfigApplied: (receipt) => har.calls.appliedReceipts.push(receipt),
      previewVersionConfig: async () => {
        har.calls.previews.push("node:v");
        return { basis: { revision: 1, wire_signature: "[]" }, preview: null, versionNumber: 2 };
      },
      flushConfig: async () => {},
      getNodeConfig: async () => makeConfig({ revision: 1 }),
      applyVersionConfig: async (
        nodeID,
        versionID,
        expectedRevision,
        expectedWireSignature,
        expectedSelectedVersionID,
      ) => {
        har.calls.applyConfigs.push({
          nodeID,
          versionID,
          expectedRevision,
          expectedWireSignature,
          expectedSelectedVersionID,
        });
        return makeApplyVersionResult();
      },
    });

    const first = ops.applyVersionConfig("node", "v1");
    await flushMicrotasks(2);
    await expect(ops.applyVersionConfig("node", "v2")).resolves.toEqual({
      status: "cancelled",
      message: "",
    });
    expect(har.calls.previews).toHaveLength(1);
    expect(har.calls.applyConfigs).toHaveLength(1);

    gate.resolve();
    await expect(first).resolves.toEqual(applied);
    await expect(ops.applyVersionConfig("node", "v2")).resolves.toEqual(applied);
    expect(har.calls.previews).toHaveLength(2);
  });
});

test("formats skipped version apply notices with English list conjunctions", () => {
  setLocaleForTest("en");
  expect(
    formatVersionApplyNotice(
      makeApplyVersionResult(makeConfig({ revision: 2 }), {
        skipped_removed_count: 1,
        skipped_removed_names: ["old.png"],
        skipped_unwired_text_count: 2,
        skipped_unwired_text_names: ["A", "B"],
      }),
    ),
  ).toBe("Skipped 1 deleted reference (old.png) and 2 unlinked text inputs (A and B)");
});
