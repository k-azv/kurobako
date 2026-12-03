import { describe, expect, test } from "bun:test";
import type { DraftOverwritePreview } from "@/features/configuration/draftOverwrite";
import {
  createHarness,
  nodeDraft,
  overwritePreview,
  TestVersionDraftController,
  versionValue,
} from "./canvasVersionCoordinatorHarness";

describe("CanvasVersionCoordinator overwrite preview", () => {
  test("requires confirmation for a non-empty draft before applying", async () => {
    const preview = overwritePreview(4);
    const harness = createHarness({
      previewVersionConfig: async () => ({
        basis: { revision: 4, wires: [] },
        preview,
      }),
      confirmDraftOverwrite: async () => true,
      getNodeDraft: () => nodeDraft(4),
      onDraftApplied: () => {},
    });
    (harness.controller as TestVersionDraftController).executeRevision = 4;

    await expect(harness.coordinator.applyVersionConfig("node", "version")).resolves.toEqual({
      status: "applied",
      message: "已应用到草稿",
    });

    expect(harness.calls.previews).toEqual(["node:version"]);
    expect(harness.calls.confirmations).toEqual([preview]);
    expect(harness.calls.expectedRevisions).toEqual([4]);
    expect(harness.calls.appliedReceipts).toHaveLength(1);
    expect(harness.calls.appliedReceipts[0]?.label).toBe("已应用生成版本配置");
  });

  test("does not write when the overwrite preview is cancelled", async () => {
    const harness = createHarness({
      previewVersionConfig: async () => ({
        basis: { revision: 4, wires: [] },
        preview: overwritePreview(4),
      }),
      confirmDraftOverwrite: async () => false,
    });
    (harness.controller as TestVersionDraftController).executeRevision = 4;

    await expect(harness.coordinator.applyVersionConfig("node", "version")).resolves.toEqual({
      status: "cancelled",
      message: "已取消应用配置",
    });

    expect(harness.calls.expectedRevisions).toEqual([]);
    expect(harness.calls.reloads).toEqual([]);
    expect(harness.calls.appliedReceipts).toEqual([]);
  });

  test("refreshes the preview and asks again when the draft revision changed", async () => {
    const previews: DraftOverwritePreview[] = [overwritePreview(7), overwritePreview(8)];
    let previewCalls = 0;
    let confirmCalls = 0;
    const harness = createHarness({
      previewVersionConfig: async () => {
        const revision = previewCalls === 0 ? 7 : 8;
        const preview = previews[previewCalls]!;
        previewCalls += 1;
        (harness.controller as TestVersionDraftController).executeRevision = 8;
        return { basis: { revision, wires: [] }, preview };
      },
      confirmDraftOverwrite: async () => {
        confirmCalls += 1;
        return true;
      },
      getNodeDraft: () => nodeDraft(8),
    });
    (harness.controller as TestVersionDraftController).respectExpectedRevision = true;

    await expect(harness.coordinator.applyVersionConfig("node", "version")).resolves.toEqual({
      status: "applied",
      message: "已应用到草稿",
    });

    expect(previewCalls).toBe(2);
    expect(confirmCalls).toBe(2);
    expect(harness.calls.expectedRevisions).toEqual([8]);
    expect(harness.calls.confirmations).toEqual(previews);
  });
});

describe("CanvasVersionCoordinator preview freshness", () => {
  test("reloads the preview when an upstream wire changes without a draft revision change", async () => {
    const initial = {
      basis: {
        revision: 7,
        wires: ["source\u0000asset-old\u0000reference"],
      },
      preview: overwritePreview(7),
    };
    const refreshed = {
      basis: {
        revision: 7,
        wires: ["source\u0000asset-new\u0000reference"],
      },
      preview: overwritePreview(7),
    };
    let previewCalls = 0;
    const harness = createHarness({
      previewVersionConfig: async () => (previewCalls++ === 0 ? initial : refreshed),
      confirmDraftOverwrite: async () => true,
      getNodeDraft: () => ({
        ...nodeDraft(7),
        references: [
          {
            kind: "node_reference",
            source_node_id: "source",
            asset_id: "asset-new",
            role: "reference",
          },
        ],
      }),
    });
    (harness.controller as TestVersionDraftController).executeRevision = 7;

    await expect(harness.coordinator.applyVersionConfig("node", "version")).resolves.toEqual({
      status: "applied",
      message: "已应用到草稿",
    });

    expect(previewCalls).toBe(2);
    expect(harness.calls.confirmations).toHaveLength(2);
    expect(harness.calls.expectedRevisions).toEqual([7]);
  });

  test("keeps the selected version and reports a preview change instead of switching twice", async () => {
    let freshAssetID = "asset-old";
    const harness = createHarness({
      node: { selected_version_id: "old-version" },
      getNodeDraft: () => ({
        ...nodeDraft(7),
        references: [
          {
            kind: "node_reference",
            source_node_id: "source",
            asset_id: freshAssetID,
            role: "reference",
          },
        ],
      }),
    });
    harness.state.selectBarrier = async () => {
      freshAssetID = "asset-new";
    };

    await expect(
      harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version"), {
        basis: {
          revision: 7,
          wires: ["source\u0000asset-old\u0000reference"],
        },
        preview: overwritePreview(7),
      }),
    ).resolves.toEqual({
      apply: {
        status: "preview-changed",
        message: "草稿已更新，请重新确认覆盖内容",
      },
    });

    expect(harness.calls.selects).toEqual([
      { nodeID: "node", versionID: "new-version" },
    ]);
    expect(harness.state.node.selected_version_id).toBe("new-version");
    expect(harness.calls.confirmations).toEqual([]);
  });
});
