import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";
import { DraftPreviewChangedError } from "@/features/configuration/draftControllerTypes";
import { diffPreviewPlan } from "./versionSelectorFixtures";
let VersionSelector: typeof import("@/features/canvas/nodes/VersionSelector").VersionSelector;
let VersionSelectorContext: typeof import("@/features/canvas/contexts").VersionSelectorContext;
let Nodes: typeof import("@/mygo").Nodes;
let settle: () => Promise<void>;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ VersionSelector } = await import("@/features/canvas/nodes/VersionSelector"));
  ({ VersionSelectorContext } = await import("@/features/canvas/contexts"));
  ({ Nodes } = await import("@/mygo"));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); await GlobalRegistrator.unregister();
});

function version(id: string, versionNumber: number) {
  return {
    id,
    project_id: "project",
    node_id: "node",
    task_id: `task-${id}`,
    version_number: versionNumber,
    output_asset_id: `asset-${id}`,
    created_at: 0,
    selected: false,
    media:
      versionNumber === 2
        ? {
            duration_ms: 12_000,
            fps: 0,
            name: "版本音频",
            mime_type: "audio/mpeg",
            media_url: "/version-2.mp3",
            size_bytes: 1,
            width: 0,
            height: 0,
            has_metadata: true,
          }
        : undefined,
  };
}

function Harness({
  initialVersions,
  selectedVersionID = "v1",
  kind = "image",
  placement = "inline",
  taskLocked = false,
  onApply,
  onDelete,
  onSwitch,
  onPreview,
  onRetryApply,
  onOpenViewer,
}: {
  initialVersions: ReturnType<typeof version>[];
  selectedVersionID?: string;
  kind?: "image" | "video" | "audio";
  placement?: "inline" | "audio";
  taskLocked?: boolean;
  onApply: (
    versionID: string,
  ) => Promise<
    | { status: "applied"; message: string }
    | { status: "write-failed"; message: string }
    | { status: "reload-failed"; message: string }
  >;
  onDelete: (
    versionID: string,
  ) => Promise<{ remaining: ReturnType<typeof version>[]; collapsed: boolean } | never>;
  onSwitch: (
    versionID: string,
    applyConfig: boolean,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<{
    apply:
      | { status: "applied"; message: string }
      | { status: "write-failed"; message: string }
      | { status: "reload-failed"; message: string }
      | { status: "preview-changed"; message: string }
      | null;
  }>;
  onPreview?: (versionID: string) => Promise<DraftPreviewPlan>;
  onRetryApply?: (
    versionID: string,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<{
    status: "applied" | "write-failed" | "reload-failed";
    message: string;
  }>;
  onOpenViewer?: (
    versionID: string,
    versions: ReturnType<typeof version>[],
    selectedVersionID: string,
  ) => void;
}) {
  const [versions, setVersions] = useState(initialVersions);
  const [expanded, setExpanded] = useState<string | null>(null);
  return (
    <VersionSelectorContext
      value={{
        expandedNodeID: expanded,
        setExpandedNodeID: setExpanded,
        onRequestSwitchVersion: async (_nodeID, target, applyConfig, previewPlan) =>
          onSwitch(target.id, applyConfig, previewPlan),
        onPreviewVersionConfig: async (_nodeID, versionID) =>
          onPreview ? onPreview(versionID) : { basis: { revision: 0, wires: [] }, preview: null },
        onApplyVersionConfig: async (_nodeID, versionID) => onApply(versionID),
        onDeleteVersion: async (_nodeID, versionID) => {
          const result = await onDelete(versionID);
          setVersions(result.remaining);
          return result;
        },
        onRetryVersionConfig: async (_nodeID, target, previewPlan) =>
          onRetryApply ? onRetryApply(target.id, previewPlan) : onApply(target.id),
        onRetryVersionCanvasReload: async () => ({ status: "applied", message: "已重新读取画布" }),
        onOpenVersionViewer: (_nodeID, versionID, nextVersions, nextSelectedVersionID) =>
          onOpenViewer?.(versionID, [...nextVersions], nextSelectedVersionID),
        onVersionListChange: () => {},
        onAudioDrawerResize: () => {},
      }}
    >
      <div data-canvas-main-card="node" tabIndex={-1}>
        节点
      </div>
      <VersionSelector
        nodeID="node"
        kind={kind}
        versionCount={versions.length}
        selectedVersionID={selectedVersionID}
        taskLocked={taskLocked}
        placement={placement}
      />
    </VersionSelectorContext>
  );
}

async function render(
  props: Omit<
    Parameters<typeof Harness>[0],
    "initialVersions" | "onApply" | "onDelete" | "onSwitch"
  > & {
    initialVersions?: ReturnType<typeof version>[];
    onApply?: Parameters<typeof Harness>[0]["onApply"];
    onDelete?: Parameters<typeof Harness>[0]["onDelete"];
    onSwitch?: Parameters<typeof Harness>[0]["onSwitch"];
  },
) {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  let root: Root | undefined = createRoot(container);
  const initialVersions = props.initialVersions ?? [version("v1", 1), version("v2", 2)];
  await act(async () => {
    root!.render(
      <Harness
        {...props}
        initialVersions={initialVersions}
        onApply={props.onApply ?? (async () => ({ status: "applied", message: "已应用到草稿" }))}
        onDelete={
          props.onDelete ??
          (async () => ({ remaining: initialVersions.slice(0, 1), collapsed: true }))
        }
        onSwitch={
          props.onSwitch ??
          (async (_versionID) => ({
            apply: null,
          }))
        }
      />,
    );
  });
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

async function expandVersions() {
  const trigger = byTestID("version-trigger-node");
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.click();
  });
  await settle();
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
  });
  await settle();
}

beforeAll(() => {
  settle = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  };
});

describe("version selector deletion protection", () => {
  test("opens an anchored confirmation and restores the triggering version on Escape", async () => {
    const versions = [version("v1", 1), version("v2", 2), version("v3", 3)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const rendered = await render({
      initialVersions: versions,
      kind: "audio",
      placement: "audio",
      onDelete: async () => ({ remaining: versions, collapsed: false }),
    });
    try {
      await expandVersions();
      const deleteButton = byTestID("version-delete-v2")!;
      expect(deleteButton).not.toBeNull();
      const trigger = deleteButton.closest<HTMLElement>("[data-version-id]");
      expect(trigger?.className).toContain("audio-version-track");
      await act(async () => {
        trigger!.focus();
        deleteButton.click();
      });
      await settle();

      expect(byTestID("version-delete-dialog")).not.toBeNull();
      expect(byTestID("version-delete-dialog")!.textContent).toContain("V2");
      expect(byTestID("version-delete-dialog")!.textContent).toContain("仅移除此生成版本记录");
      expect(byTestID("version-delete-dialog")!.textContent).toContain("本项目素材本体仍会保留");
      expect(byTestID("version-delete-dialog")!.textContent).toContain("00:12");

      await act(async () => {
        byTestID("version-delete-confirm")!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await settle();

      expect(byTestID("version-delete-dialog")).toBeFalsy();
      expect(document.activeElement).toBe(trigger);
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });

  test("moves focus to the next remaining version after deletion", async () => {
    const versions = [version("v1", 1), version("v2", 2), version("v3", 3)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const deleted: string[] = [];
    const rendered = await render({
      initialVersions: versions,
      onDelete: async (versionID) => {
        deleted.push(versionID);
        return {
          remaining: versions.filter((item) => item.id !== versionID),
          collapsed: false,
        };
      },
    });
    try {
      await expandVersions();
      await click(byTestID("version-delete-v2")!);
      expect(deleted).toEqual([]);

      await click(byTestID("version-delete-confirm")!);

      expect(deleted).toEqual(["v2"]);
      expect(byTestID("version-delete-dialog")).toBeFalsy();
      expect(document.activeElement).toBe(
        document.querySelector('[data-version-id="v3"] .version-thumbnail-select'),
      );
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });
});

describe("version selector deletion propagation", () => {
  test("routes the version context menu delete through the same confirmation", async () => {
    const versions = [version("v1", 1), version("v2", 2), version("v3", 3)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const deleted: string[] = [];
    const rendered = await render({
      initialVersions: versions,
      onDelete: async (versionID) => {
        deleted.push(versionID);
        return {
          remaining: versions.filter((item) => item.id !== versionID),
          collapsed: false,
        };
      },
    });
    try {
      await expandVersions();
      const item = document.querySelector<HTMLElement>('[data-version-id="v2"]')!;
      await act(async () => {
        item.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 20,
            clientY: 24,
          }),
        );
      });
      await settle();
      expect(byTestID("version-context-menu")).not.toBeNull();

      await click(byTestID("version-context-delete")!);

      expect(byTestID("version-delete-dialog")).not.toBeNull();
      expect(byTestID("version-delete-dialog")!.contains(document.activeElement)).toBe(true);
      expect(deleted).toEqual([]);
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });

  test("falls back to the node main card when the last selectable version disappears", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const rendered = await render({
      initialVersions: versions,
      onDelete: async () => ({
        remaining: [versions[0]!],
        collapsed: true,
      }),
    });
    try {
      await expandVersions();
      await click(byTestID("version-delete-v2")!);
      await click(byTestID("version-delete-confirm")!);

      expect(byTestID("version-strip-node")).toBeFalsy();
      expect(document.activeElement).toBe(document.querySelector('[data-canvas-main-card="node"]'));
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });
});

describe("version configuration application feedback", () => {
  test("shows applying then success beside the triggered version", async () => {
    const versions = [version("v1", 1), version("v2", 2), version("v3", 3)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const pending = Promise.withResolvers<{ status: "applied"; message: string }>();
    const rendered = await render({
      initialVersions: versions,
      onApply: async () => pending.promise,
    });
    try {
      await expandVersions();
      const apply = byTestID("version-apply-v2")!;
      await act(async () => {
        apply.click();
      });
      await settle();

      expect(byTestID("version-apply-feedback")?.getAttribute("role")).toBe("status");
      expect(byTestID("version-apply-feedback")?.textContent).toContain("V2");
      expect(byTestID("version-apply-feedback")?.textContent).toContain("应用配置中");

      pending.resolve({ status: "applied", message: "已应用到草稿" });
      await settle();
      expect(byTestID("version-apply-feedback")?.textContent).toContain("已应用到草稿");
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });

  test("renders write and canvas reread failures as alerts with distinct messages", async () => {
    const versions = [version("v1", 1), version("v2", 2), version("v3", 3)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    let call = 0;
    const rendered = await render({
      initialVersions: versions,
      onApply: async () => {
        call += 1;
        return call === 1
          ? { status: "write-failed", message: "草稿写入失败" }
          : {
              status: "reload-failed",
              message: "配置已写入草稿，但画布重读失败：画布读取失败",
            };
      },
    });
    try {
      await expandVersions();
      await click(byTestID("version-apply-v2")!);
      expect(byTestID("version-apply-feedback")?.getAttribute("role")).toBe("alert");
      expect(byTestID("version-apply-feedback")?.textContent).toContain("草稿写入失败");

      await click(byTestID("version-apply-v3")!);
      expect(byTestID("version-apply-feedback")?.textContent).toContain("画布重读失败");
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });
});

describe("version switch draft preview", () => {
  test("shows the draft diff inline before confirming synchronized application", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const switchCalls: Array<{
      versionID: string;
      applyConfig: boolean;
      previewPlan?: DraftPreviewPlan;
    }> = [];
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v1",
      onPreview: async () => diffPreviewPlan(),
      onSwitch: async (versionID, applyConfig, previewPlan) => {
        switchCalls.push({ versionID, applyConfig, previewPlan });
        return {
          apply: null,
        };
      },
    });
    try {
      await expandVersions();
      await click(
        document.querySelector<HTMLElement>('[data-version-id="v2"] .version-thumbnail-select')!,
      );
      await click(byTestID("version-switch-apply-checkbox")!);
      await settle();

      expect(byTestID("version-switch-dialog")?.textContent).toContain("模型 A");
      expect(byTestID("version-switch-dialog")?.textContent).toContain("模型 B");
      expect(byTestID("version-switch-dialog")?.textContent).toContain("当前镜头");
      expect(byTestID("version-switch-dialog")?.textContent).toContain("历史镜头");
      expect(byTestID("version-switch-dialog")?.textContent).toContain("旧参考");
      expect(byTestID("version-switch-dialog")?.textContent).toContain("新参考");
      expect(byTestID("version-switch-dialog")?.textContent).toContain("保留当前画布连线（1 条）");

      await click(byTestID("version-switch-confirm")!);
      expect(switchCalls).toEqual([
        { versionID: "v2", applyConfig: true, previewPlan: diffPreviewPlan() },
      ]);
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });

  test("does not render a diff block when the draft is empty", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v1",
      onPreview: async () => ({ basis: { revision: 3, wires: [] }, preview: null }),
      onSwitch: async () => ({
        apply: null,
      }),
    });
    try {
      await expandVersions();
      await click(
        document.querySelector<HTMLElement>('[data-version-id="v2"] .version-thumbnail-select')!,
      );
      await click(byTestID("version-switch-apply-checkbox")!);
      await settle();

      expect(byTestID("version-switch-dialog")?.textContent).not.toContain("草稿变更摘要");
      expect(byTestID("version-switch-dialog")?.textContent).not.toContain("保留当前画布连线");
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });
});

describe("version switch revision refresh", () => {
  test("refreshes the preview and requires a second confirmation after the draft revision changes", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const switchCalls: Array<{
      versionID: string;
      previewPlan?: DraftPreviewPlan;
    }> = [];
    let previewCalls = 0;
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v1",
      onPreview: async () => {
        previewCalls += 1;
        return diffPreviewPlan(previewCalls);
      },
      onSwitch: async (versionID, _applyConfig, previewPlan) => {
        switchCalls.push({ versionID, previewPlan });
        if (switchCalls.length === 1) throw new DraftPreviewChangedError();
        return {
          apply: null,
        };
      },
    });
    try {
      await expandVersions();
      await click(
        document.querySelector<HTMLElement>('[data-version-id="v2"] .version-thumbnail-select')!,
      );
      await click(byTestID("version-switch-apply-checkbox")!);
      await settle();
      await click(byTestID("version-switch-confirm")!);

      expect(byTestID("version-switch-dialog")).not.toBeNull();
      expect(previewCalls).toBe(2);

      await click(byTestID("version-switch-confirm")!);

      expect(switchCalls).toEqual([
        { versionID: "v2", previewPlan: diffPreviewPlan(1) },
        { versionID: "v2", previewPlan: diffPreviewPlan(2) },
      ]);
      expect(byTestID("version-switch-dialog")).toBeFalsy();
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });
});

describe("version switch partial failure", () => {
  test("keeps a preview reread failure in the dialog and gates the draft retry on a successful refresh", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    let previewCalls = 0;
    const retryPlans: Array<DraftPreviewPlan | undefined> = [];
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v1",
      onPreview: async () => {
        previewCalls += 1;
        if (previewCalls === 2) throw new Error("重读草稿差异失败");
        return diffPreviewPlan(previewCalls);
      },
      onSwitch: async () => ({
        apply: {
          status: "preview-changed",
          message: "草稿已更新，请重新确认覆盖内容",
        },
      }),
      onRetryApply: async (_versionID, previewPlan) => {
        retryPlans.push(previewPlan);
        return { status: "applied", message: "已应用到草稿" };
      },
    });
    try {
      await expandVersions();
      await click(
        document.querySelector<HTMLElement>('[data-version-id="v2"] .version-thumbnail-select')!,
      );
      await click(byTestID("version-switch-apply-checkbox")!);
      await click(byTestID("version-switch-confirm")!);

      expect(byTestID("version-switch-partial")?.textContent).toContain("已选用 V2");
      expect(byTestID("version-switch-dialog")?.textContent).toContain("重读草稿差异失败");
      expect(byTestID("version-switch-retry-preview")).not.toBeNull();
      expect(byTestID("version-switch-retry-apply")).toBeNull();
      expect(retryPlans).toEqual([]);

      await click(byTestID("version-switch-retry-preview")!);

      expect(previewCalls).toBe(3);
      expect(byTestID("version-switch-retry-apply")).not.toBeNull();
      expect(retryPlans).toEqual([]);

      await click(byTestID("version-switch-retry-apply")!);

      expect(retryPlans).toEqual([diffPreviewPlan(3)]);
      expect(byTestID("version-switch-dialog")).toBeFalsy();
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });

  test("keeps the dialog open and retries only the draft application", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const switchCalls: Array<{ versionID: string; applyConfig: boolean }> = [];
    const retryCalls: string[] = [];
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v1",
      onSwitch: async (versionID, applyConfig) => {
        switchCalls.push({ versionID, applyConfig });
        return {
          apply: { status: "write-failed", message: "草稿写入失败" },
        };
      },
      onRetryApply: async (versionID) => {
        retryCalls.push(versionID);
        return { status: "applied", message: "已应用到草稿" };
      },
    });
    try {
      await expandVersions();
      await click(
        document.querySelector<HTMLElement>('[data-version-id="v2"] .version-thumbnail-select')!,
      );
      await click(byTestID("version-switch-apply-checkbox")!);
      await click(byTestID("version-switch-confirm")!);

      expect(switchCalls).toEqual([{ versionID: "v2", applyConfig: true }]);
      expect(byTestID("version-switch-dialog")).not.toBeNull();
      expect(byTestID("version-switch-partial")?.textContent ?? "").toContain("已选用 V2");
      expect(byTestID("version-switch-partial")?.textContent ?? "").toContain("草稿写入失败");

      await click(byTestID("version-switch-retry-apply")!);

      expect(retryCalls).toEqual(["v2"]);
      expect(switchCalls).toEqual([{ versionID: "v2", applyConfig: true }]);
      expect(byTestID("version-switch-dialog")).toBeFalsy();
      expect(document.activeElement).toBe(
        document.querySelector('[data-version-id="v2"] .version-thumbnail-select'),
      );
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });
});
