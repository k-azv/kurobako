import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { AssetMetadata, MediaPreview, NodeVersion } from "@/mygo";
import type { VersionApplyOutcome } from "@/features/canvas/canvasVersionCoordinator";

let MediaViewer: typeof import("@/features/media/MediaViewer").MediaViewer;
let Assets: typeof import("@/mygo").Assets;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ MediaViewer } = await import("@/features/media/MediaViewer"));
  ({ Assets } = await import("@/mygo"));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function preview(name: string): MediaPreview {
  return {
    duration_ms: 0,
    fps: 0,
    name,
    mime_type: "image/png",
    media_url: `/versions/${encodeURIComponent(name)}.png`,
    size_bytes: 12,
    width: 640,
    height: 360,
    has_metadata: true,
  };
}

function version(id: string, versionNumber: number, available = true): NodeVersion {
  return {
    id,
    project_id: "project",
    node_id: "node",
    task_id: `task-${id}`,
    version_number: versionNumber,
    output_asset_id: `asset-${id}`,
    created_at: versionNumber,
    selected: false,
    media: available ? preview(`版本 ${versionNumber}`) : undefined,
  };
}

function metadata(assetID: string, modelID: string): AssetMetadata {
  return {
    asset_id: assetID,
    project_id: "project",
    provider_id: "provider",
    model_id: modelID,
    input_mode: "generate",
    prompt: `提示词 ${modelID}`,
    params_json: "{}",
    created_at: 0,
    inputs: [],
  };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
}

async function renderViewer(
  props: Omit<Parameters<typeof MediaViewer>[0], "close" | "exportMedia" | "exportState"> & {
    onClose?: () => void;
    onExport?: Parameters<typeof MediaViewer>[0]["exportMedia"];
    exportState?: Parameters<typeof MediaViewer>[0]["exportState"];
  },
) {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  let root: Root | undefined = createRoot(container);
  await act(async () => {
    root!.render(
      <MediaViewer
        {...props}
        close={props.onClose ?? (() => {})}
        exportMedia={props.onExport ?? (() => {})}
        exportState={props.exportState ?? { status: "idle" }}
      />,
    );
  });
  await settle();
  return {
    unmount: async () => {
      await act(async () => root?.unmount());
      root = undefined;
      container.remove();
    },
  };
}

function byTestID(testID: string) {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

async function press(target: HTMLElement, key: string) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await settle();
}

const versionSwitchFlow = {
  onRequestSwitchVersion: async () => ({ apply: null }),
  onPreviewVersionConfig: async () => ({
    basis: { revision: 0, wires: [] },
    preview: null,
  }),
  onRetryVersionConfig: async () => ({ status: "applied" as const, message: "" }),
  onRetryVersionCanvasReload: async () => ({ status: "applied" as const, message: "" }),
};

describe("media viewer version preview", () => {
  test("navigates available versions by keyboard and skips missing media", async () => {
    const versions = [version("v1", 1), version("v2", 2, false), version("v4", 4)];
    const rendered = await renderViewer({
      value: {
        nodeID: "node",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: preview("版本 1"),
        versionID: "v1",
        selectedVersionID: "v4",
        versions,
      },
      versionSwitchFlow,
    });
    try {
      expect(byTestID("viewer-version-status")?.textContent).toContain("V1 / 共 2 版");
      expect(byTestID("viewer-version-previous")).toHaveProperty("disabled", true);
      expect(byTestID("viewer-version-next")).toHaveProperty("disabled", false);

      await press(byTestID("media-viewer-stage")!, "ArrowRight");
      expect(byTestID("viewer-version-status")?.textContent).toContain("V4 / 共 2 版");
      expect(byTestID("viewer-version-selected")?.textContent).toContain("当前选用");
      expect(byTestID("viewer-use-version")).toBeNull();
      expect(byTestID("viewer-version-next")).toHaveProperty("disabled", true);

      await press(byTestID("media-viewer-stage")!, "ArrowLeft");
      expect(byTestID("viewer-version-status")?.textContent).toContain("V1 / 共 2 版");
    } finally {
      await rendered.unmount();
    }
  });

  test("keeps the metadata panel open while switching versions", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const metadataSpy = spyOn(Assets, "getAssetMetadata").mockImplementation(async (assetID) =>
      metadata(assetID, assetID === "asset-v1" ? "模型一" : "模型二"),
    );
    const rendered = await renderViewer({
      value: {
        nodeID: "node",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: preview("版本 1"),
        metadataOpen: true,
        versionID: "v1",
        selectedVersionID: "v2",
        versions,
      },
      versionSwitchFlow,
    });
    try {
      expect(byTestID("viewer-metadata-panel")?.textContent).toContain("模型一");

      await press(byTestID("media-viewer-stage")!, "ArrowRight");

      expect(byTestID("viewer-metadata-panel")?.textContent).toContain("模型二");
      expect(metadataSpy.mock.calls.map(([assetID]) => assetID)).toEqual(["asset-v1", "asset-v2"]);
    } finally {
      metadataSpy.mockRestore();
      await rendered.unmount();
    }
  });

  test("keeps an in-flight config application owned by the version that started it", async () => {
    const apply = Promise.withResolvers<VersionApplyOutcome>();
    const requested: string[] = [];
    const rendered = await renderViewer({
      value: {
        nodeID: "node",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: preview("版本 1"),
        metadataOpen: true,
        versionID: "v1",
        versions: [version("v1", 1), version("v2", 2)],
      },
      onApplyConfigToDraft: async (versionID) => {
        requested.push(versionID);
        return apply.promise;
      },
    });
    try {
      await act(async () => byTestID("viewer-apply-config")!.click());
      await press(byTestID("media-viewer-stage")!, "ArrowRight");
      const nextApply = byTestID("viewer-apply-config")!;
      const disabledWhilePending = (nextApply as HTMLButtonElement).disabled;
      await act(async () => nextApply.click());
      await act(async () => apply.resolve({ status: "applied", message: "已应用第一版配置" }));

      expect(byTestID("viewer-apply-feedback")?.textContent ?? "").toBe("");
      expect(disabledWhilePending).toBe(true);
      expect(requested).toEqual(["v1"]);
      expect(nextApply).toHaveProperty("disabled", false);
    } finally {
      await rendered.unmount();
    }
  });
});

describe("media viewer version selection", () => {
  test("anchors selection to the footer and keeps partial retry state visible", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const requests: Array<{ versionID: string; applyConfig: boolean }> = [];
    const rendered = await renderViewer({
      value: {
        nodeID: "node",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: preview("版本 1"),
        versionID: "v1",
        selectedVersionID: "v2",
        versions,
      },
      versionSwitchFlow: {
        ...versionSwitchFlow,
        onRequestSwitchVersion: async (_nodeID, target, applyConfig) => {
          requests.push({ versionID: target.id, applyConfig });
          return {
            apply: { status: "write-failed", message: "草稿写入失败" },
          };
        },
      },
    });
    try {
      await act(async () => {
        byTestID("viewer-use-version")!.click();
      });
      await settle();
      expect(byTestID("version-switch-dialog")?.textContent).toContain("切换至版本 V1");

      await act(async () => {
        byTestID("version-switch-confirm")!.click();
      });
      await settle();

      expect(requests).toEqual([{ versionID: "v1", applyConfig: false }]);
      expect(byTestID("version-switch-partial")?.textContent).toContain("已选用 V1");
      expect(byTestID("viewer-version-selected")?.textContent).toContain("当前选用");
      expect(byTestID("viewer-use-version")).toBeNull();
    } finally {
      await rendered.unmount();
    }
  });

  test("omits selection while task locked", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const rendered = await renderViewer({
      value: {
        nodeID: "node",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: preview("版本 1"),
        versionID: "v1",
        selectedVersionID: "v2",
        versions,
        taskLocked: true,
      },
      versionSwitchFlow,
    });
    try {
      expect(byTestID("viewer-version-status")).not.toBeNull();
      expect(byTestID("viewer-use-version")).toBeNull();
    } finally {
      await rendered.unmount();
    }
  });

  test("leaves arrow keys to playback controls", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const rendered = await renderViewer({
      value: {
        nodeID: "node",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "video",
        media: preview("版本 1"),
        versionID: "v1",
        selectedVersionID: "v2",
        versions,
      },
      versionSwitchFlow,
    });
    try {
      const slider =
        byTestID("viewer-video-scrubber")!.querySelector<HTMLElement>('[role="slider"]')!;
      await press(slider, "ArrowRight");
      expect(byTestID("viewer-version-status")?.textContent).toContain("V1 / 共 2 版");
    } finally {
      await rendered.unmount();
    }
  });
});

describe("media viewer export", () => {
  test("exports the version currently shown instead of the opening value", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const exported: Array<{ assetID?: string; name: string }> = [];
    const rendered = await renderViewer({
      value: {
        nodeID: "node",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: preview("版本 1"),
        versionID: "v1",
        selectedVersionID: "v2",
        versions,
      },
      versionSwitchFlow,
      onExport: (value) => exported.push({ assetID: value.assetID, name: value.media.name }),
    });
    try {
      await press(byTestID("media-viewer-stage")!, "ArrowRight");
      await act(async () => {
        document.querySelector<HTMLButtonElement>(".media-viewer [aria-label=另存为]")!.click();
      });
      expect(exported).toEqual([{ assetID: "asset-v2", name: "版本 2" }]);
    } finally {
      await rendered.unmount();
    }
  });

  test("disables export while the shared coordinator is choosing or writing", async () => {
    let exported = 0;
    const rendered = await renderViewer({
      value: {
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: preview("版本 1"),
      },
      exportState: {
        status: "writing",
        source: { kind: "asset", id: "asset-v1" },
        fileName: "版本 1.png",
        path: "/tmp/版本 1.png",
      },
      onExport: () => {
        exported += 1;
      },
    });
    try {
      const button = document.querySelector<HTMLButtonElement>(
        ".media-viewer [aria-label=另存为]",
      )!;
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("aria-busy")).toBe("true");
      await act(async () => button.click());
      expect(exported).toBe(0);
    } finally {
      await rendered.unmount();
    }
  });
});
