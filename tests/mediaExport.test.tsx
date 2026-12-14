import { describe, expect, test } from "bun:test";
import { MediaExportFeedback } from "@/components/shared/MediaExportFeedback";
import {
  createMediaExportController,
  type MediaExportSnapshot,
} from "@/components/shared/mediaExport";
import { cleanupDom, render, waitFor } from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const src = { kind: "asset" as const, id: "asset-v1" };

function exportHarness() {
  const choose = Promise.withResolvers<string>();
  const assetWrite = Promise.withResolvers<void>();
  const blobWrite = Promise.withResolvers<void>();
  const choices: string[] = [];
  const assetWrites: Array<[string, string]> = [];
  const blobWrites: Array<[string, string]> = [];
  const co = createMediaExportController({
    chooseExportPath: (name) => (choices.push(name), choose.promise),
    exportAsset: (id, path) => (assetWrites.push([id, path]), assetWrite.promise),
    exportBlob: (id, path) => (blobWrites.push([id, path]), blobWrite.promise),
    formatError: (cause) => (cause instanceof Error ? cause.message : "导出失败"),
  });
  return {
    co,
    choose,
    assetWrite,
    blobWrite,
    choices,
    assetWrites,
    blobWrites,
    snap: () => co.getSnapshot(),
    waitWrite: () => waitFor(() => co.getSnapshot().status === "writing", { intervalMs: 5 }),
  };
}

describe("MediaExportCoordinator and MediaExportFeedback", () => {
  test("keeps initiating asset, reports progress, and blocks duplicate starts", async () => {
    const kit = exportHarness();
    let restores = 0;
    const first = kit.co.start({
      source: src,
      suggestedName: "版本 1.png",
      restoreFocus: () => void (restores += 1),
    });
    expect(kit.snap()).toMatchObject({ status: "choosing", fileName: "版本 1.png", source: src });
    const busy = await kit.co.start({
      source: { kind: "asset", id: "asset-v2" },
      suggestedName: "版本 2.png",
      restoreFocus: () => {},
    });
    expect(busy).toBe("busy");
    expect(kit.choices).toEqual(["版本 1.png"]);

    const dest = "/tmp/导出/最终镜头.png";
    kit.choose.resolve(dest);
    await kit.waitWrite();
    expect(restores).toBe(1);
    expect(kit.snap()).toMatchObject({
      status: "writing",
      fileName: "最终镜头.png",
      path: dest,
      source: src,
    });
    expect(kit.assetWrites).toEqual([["asset-v1", dest]]);

    kit.assetWrite.resolve();
    expect(await first).toBe("saved");
    expect(kit.snap()).toMatchObject({
      status: "saved",
      receipt: { fileName: "最终镜头.png", path: dest, source: src },
    });
  });

  test("handles blob export, chooser cancel, and write failure", async () => {
    const blob = exportHarness();
    const blobRun = blob.co.start({
      source: { kind: "blob", id: "blob-library" },
      suggestedName: "资源库.png",
      restoreFocus: () => {},
    });
    blob.choose.resolve("/tmp/资源库.png");
    await blob.waitWrite();
    blob.blobWrite.resolve();
    expect(await blobRun).toBe("saved");
    expect(blob.blobWrites).toEqual([["blob-library", "/tmp/资源库.png"]]);
    expect(blob.assetWrites).toEqual([]);

    const cancel = exportHarness();
    let restores = 0;
    const cancelRun = cancel.co.start({
      source: src,
      suggestedName: "取消.png",
      restoreFocus: () => void (restores += 1),
    });
    cancel.choose.resolve("");
    expect(await cancelRun).toBe("cancelled");
    expect(restores).toBe(1);
    expect(cancel.snap()).toEqual({ status: "idle" });

    const fail = exportHarness();
    const failRun = fail.co.start({
      source: src,
      suggestedName: "失败.png",
      restoreFocus: () => {},
    });
    fail.choose.resolve("/tmp/失败.png");
    await fail.waitWrite();
    fail.assetWrite.reject(new Error("磁盘已满"));
    expect(await failRun).toBe("failed");
    expect(fail.snap()).toMatchObject({
      status: "failed",
      fileName: "失败.png",
      path: "/tmp/失败.png",
      message: "磁盘已满",
    });
  });

  test("announces choosing, writing, saved, and failed feedback states", async () => {
    const out = "/tmp/最终镜头.png";
    const errOut = "/tmp/失败.png";
    const cases: Array<[MediaExportSnapshot, "viewer" | "canvas", string, string[], boolean?]> = [
      [
        { status: "choosing", source: src, fileName: "镜头.png" },
        "viewer",
        "status",
        ["正在选择保存位置", "镜头.png"],
      ],
      [
        { status: "writing", source: src, fileName: "最终镜头.png", path: out },
        "viewer",
        "status",
        ["正在写入", "最终镜头.png"],
      ],
      [
        { status: "saved", receipt: { source: src, fileName: "最终镜头.png", path: out } },
        "canvas",
        "status",
        ["已保存", "最终镜头.png", out],
        true,
      ],
      [
        { status: "failed", source: src, fileName: "失败.png", path: errOut, message: "磁盘已满" },
        "viewer",
        "alert",
        ["另存为失败", "磁盘已满", errOut],
      ],
    ];
    for (const [state, placement, role, texts, isCanvas] of cases) {
      await cleanupDom();
      const view = await render(<MediaExportFeedback state={state} placement={placement} />);
      const feedback = view.byTestID("media-export-feedback");
      expect(feedback.getAttribute("role")).toBe(role);
      for (const expected of texts) expect(feedback.textContent).toContain(expected);
      if (isCanvas) expect(feedback.getAttribute("data-placement")).toBe("canvas");
    }
  });
});
