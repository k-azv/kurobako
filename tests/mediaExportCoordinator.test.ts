import { describe, expect, test } from "bun:test";
import { MediaExportCoordinator } from "@/features/media/mediaExportCoordinator";

async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("等待导出状态超时");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createHarness() {
  const choose = Promise.withResolvers<string>();
  const assetWrite = Promise.withResolvers<void>();
  const blobWrite = Promise.withResolvers<void>();
  const choices: string[] = [];
  const assetWrites: Array<[string, string]> = [];
  const blobWrites: Array<[string, string]> = [];
  const coordinator = new MediaExportCoordinator({
    chooseExportPath: (name) => {
      choices.push(name);
      return choose.promise;
    },
    exportAsset: (assetID, path) => {
      assetWrites.push([assetID, path]);
      return assetWrite.promise;
    },
    exportBlob: (blobID, path) => {
      blobWrites.push([blobID, path]);
      return blobWrite.promise;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : "导出失败"),
  });
  return {
    coordinator,
    choose,
    assetWrite,
    blobWrite,
    choices,
    assetWrites,
    blobWrites,
  };
}

describe("MediaExportCoordinator", () => {
  test("keeps the initiating asset, reports progress, and blocks duplicate starts", async () => {
    const harness = createHarness();
    let focusRestores = 0;
    const first = harness.coordinator.start({
      source: { kind: "asset", id: "asset-v1" },
      suggestedName: "版本 1.png",
      restoreFocus: () => {
        focusRestores += 1;
      },
    });
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      status: "choosing",
      fileName: "版本 1.png",
      source: { kind: "asset", id: "asset-v1" },
    });

    const duplicate = harness.coordinator.start({
      source: { kind: "asset", id: "asset-v2" },
      suggestedName: "版本 2.png",
      restoreFocus: () => {},
    });
    expect(await duplicate).toBe("busy");
    expect(harness.choices).toEqual(["版本 1.png"]);

    harness.choose.resolve("/tmp/导出/最终镜头.png");
    await waitUntil(() => harness.coordinator.getSnapshot().status === "writing");
    expect(focusRestores).toBe(1);
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      status: "writing",
      fileName: "最终镜头.png",
      path: "/tmp/导出/最终镜头.png",
      source: { kind: "asset", id: "asset-v1" },
    });
    expect(harness.assetWrites).toEqual([["asset-v1", "/tmp/导出/最终镜头.png"]]);

    harness.assetWrite.resolve();
    expect(await first).toBe("saved");
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      status: "saved",
      receipt: {
        fileName: "最终镜头.png",
        path: "/tmp/导出/最终镜头.png",
        source: { kind: "asset", id: "asset-v1" },
      },
    });
  });

  test("uses the Blob exporter for library items", async () => {
    const harness = createHarness();
    const running = harness.coordinator.start({
      source: { kind: "blob", id: "blob-library" },
      suggestedName: "资源库.png",
      restoreFocus: () => {},
    });
    harness.choose.resolve("/tmp/资源库.png");
    await waitUntil(() => harness.coordinator.getSnapshot().status === "writing");
    harness.blobWrite.resolve();
    expect(await running).toBe("saved");
    expect(harness.blobWrites).toEqual([["blob-library", "/tmp/资源库.png"]]);
    expect(harness.assetWrites).toEqual([]);
  });

  test("ends silently when the native path chooser is cancelled", async () => {
    const harness = createHarness();
    let focusRestores = 0;
    const running = harness.coordinator.start({
      source: { kind: "asset", id: "asset-v1" },
      suggestedName: "取消.png",
      restoreFocus: () => {
        focusRestores += 1;
      },
    });
    harness.choose.resolve("");
    expect(await running).toBe("cancelled");
    expect(focusRestores).toBe(1);
    expect(harness.coordinator.getSnapshot()).toEqual({ status: "idle" });
  });

  test("reports a write failure with the destination filename", async () => {
    const harness = createHarness();
    const running = harness.coordinator.start({
      source: { kind: "asset", id: "asset-v1" },
      suggestedName: "失败.png",
      restoreFocus: () => {},
    });
    harness.choose.resolve("/tmp/失败.png");
    await waitUntil(() => harness.coordinator.getSnapshot().status === "writing");
    harness.assetWrite.reject(new Error("磁盘已满"));
    expect(await running).toBe("failed");
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      status: "failed",
      fileName: "失败.png",
      path: "/tmp/失败.png",
      message: "磁盘已满",
    });
  });
});
