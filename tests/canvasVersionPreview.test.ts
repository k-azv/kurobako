import { describe, expect, test } from "bun:test";
import type { DraftOverwritePreview } from "@/features/configuration/draftOverwrite";
import {
  createHarness,
  overwritePreview,
  TestVersionDraftController,
} from "./canvasVersionCoordinatorHarness";

describe("CanvasVersionCoordinator overwrite preview", () => {
  test("requires confirmation for a non-empty draft before applying", async () => {
    const preview = overwritePreview(4);
    const harness = createHarness({
      previewVersionConfig: async () => ({ draftRevision: 4, preview }),
      confirmDraftOverwrite: async () => true,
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
        draftRevision: 4,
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
        const draftRevision = previewCalls === 0 ? 7 : 8;
        const preview = previews[previewCalls]!;
        previewCalls += 1;
        (harness.controller as TestVersionDraftController).executeRevision = 8;
        return { draftRevision, preview };
      },
      confirmDraftOverwrite: async () => {
        confirmCalls += 1;
        return true;
      },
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
