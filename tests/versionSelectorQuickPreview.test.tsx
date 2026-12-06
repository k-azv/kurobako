import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useRef, useState } from "react";
import type { Root } from "react-dom/client";
import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";

let VersionSelector: typeof import("@/features/canvas/nodes/VersionSelector").VersionSelector;
let VersionSelectorContext: typeof import("@/features/canvas/contexts").VersionSelectorContext;
let Nodes: typeof import("@/mygo").Nodes;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ VersionSelector } = await import("@/features/canvas/nodes/VersionSelector"));
  ({ VersionSelectorContext } = await import("@/features/canvas/contexts"));
  ({ Nodes } = await import("@/mygo"));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function version(id: string, versionNumber: number) {
  return {
    id,
    project_id: "project",
    node_id: "node",
    task_id: `task-${id}`,
    version_number: versionNumber,
    output_asset_id: `asset-${id}`,
    created_at: versionNumber,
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

interface HarnessProps {
  initialVersions: ReturnType<typeof version>[];
  selectedVersionID: string;
  versionCount?: number;
  kind?: "image" | "video" | "audio";
  placement?: "inline" | "audio";
  taskLocked?: boolean;
  onPublish?: (versions: ReturnType<typeof version>[]) => void;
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
  onOpenViewer: (versionID: string) => void;
}

function Harness({
  initialVersions,
  selectedVersionID,
  versionCount = initialVersions.length,
  kind = "image",
  placement = "inline",
  taskLocked = false,
  onPublish,
  onSwitch,
  onOpenViewer,
}: HarnessProps) {
  const [versions] = useState(initialVersions);
  const expandedRef = useRef<string | null>(null);
  const listenersRef = useRef(new Set<() => void>());
  const setExpanded = (next: string | null) => {
    if (expandedRef.current === next) return;
    expandedRef.current = next;
    for (const listener of Array.from(listenersRef.current)) listener();
  };
  return (
    <VersionSelectorContext
      value={{
        subscribeExpanded: (listener) => {
          listenersRef.current.add(listener);
          return () => listenersRef.current.delete(listener);
        },
        getExpandedNodeID: () => expandedRef.current,
        setExpandedNodeID: setExpanded,
        onRequestSwitchVersion: async (_nodeID, target, applyConfig, previewPlan) =>
          onSwitch(target.id, applyConfig, previewPlan),
        onPreviewVersionConfig: async () => ({
          basis: { revision: 0, wires: [] },
          preview: null,
        }),
        onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
        onDeleteVersion: async () => ({ remaining: versions, collapsed: false }),
        onRetryVersionConfig: async () => ({ status: "applied", message: "" }),
        onRetryVersionCanvasReload: async () => ({ status: "applied", message: "" }),
        onOpenVersionViewer: (_nodeID, versionID) => onOpenViewer(versionID),
        onAudioDrawerResize: () => {},
        onVersionListChange: (_nodeID, next) => onPublish?.(next),
      }}
    >
      <>
        <VersionSelector
          nodeID="node"
          kind={kind}
          versionCount={versionCount}
          selectedVersionID={selectedVersionID}
          taskLocked={taskLocked}
          placement={placement}
        />
        <button type="button" data-testid="collapse-versions" onClick={() => setExpanded(null)}>
          收起版本
        </button>
      </>
    </VersionSelectorContext>
  );
}

async function render(props: HarnessProps) {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  let root: Root | undefined = createRoot(container);
  await act(async () => {
    root!.render(<Harness {...props} />);
  });
  return {
    rerender: async (nextProps: HarnessProps) => {
      await act(async () => root!.render(<Harness {...nextProps} />));
      await settle();
    },
    unmount: async () => {
      await act(async () => root?.unmount());
      root = undefined;
      container.remove();
    },
  };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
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

async function pointerClick(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
        button: 0,
      }),
    );
  });
  await settle();
}

async function waitForPointerClickWindow() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 650));
  });
}

async function completeDoubleClick(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 2,
        button: 0,
      }),
    );
    element.dispatchEvent(
      new MouseEvent("dblclick", {
        bubbles: true,
        cancelable: true,
        detail: 2,
        button: 0,
      }),
    );
  });
  await settle();
}

async function waitForMediumDoubleClickInterval() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
}

describe("version selector pointer preview", () => {
  test("defers a pointer single click and lets a double click open the viewer", async () => {
    const versions = [version("v1", 1), version("v2", 2), version("v3", 3)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const switched: string[] = [];
    const previewed: string[] = [];
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v3",
      onSwitch: async (versionID) => {
        switched.push(versionID);
        return { apply: null };
      },
      onOpenViewer: (versionID) => previewed.push(versionID),
    });
    try {
      await expandVersions();
      const thumbnail = document.querySelector<HTMLElement>(
        '[data-version-id="v2"] .version-thumbnail-select',
      )!;

      await pointerClick(thumbnail);
      expect(Boolean(byTestID("version-switch-dialog"))).toBe(false);
      await waitForMediumDoubleClickInterval();
      expect(Boolean(byTestID("version-switch-dialog"))).toBe(false);
      await completeDoubleClick(thumbnail);
      expect(previewed).toEqual(["v2"]);
      await waitForPointerClickWindow();
      expect(Boolean(byTestID("version-switch-dialog"))).toBe(false);
      expect(switched).toEqual([]);

      await pointerClick(thumbnail);
      await waitForPointerClickWindow();
      expect(Boolean(byTestID("version-switch-dialog"))).toBe(true);
      await click(byTestID("version-switch-cancel")!);
      expect(switched).toEqual([]);
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });

  test("keeps keyboard activation on the immediate switch path", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v1",
      onSwitch: async () => ({ apply: null }),
      onOpenViewer: () => {},
    });
    try {
      await expandVersions();
      const thumbnail = document.querySelector<HTMLElement>(
        '[data-version-id="v2"] .version-thumbnail-select',
      )!;
      await act(async () => {
        thumbnail.click();
      });
      await settle();
      expect(byTestID("version-switch-dialog")).not.toBeNull();
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });
});

describe("version selector pointer cancellation", () => {
  test("cancels a pending pointer switch when the version layer collapses", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v1",
      onSwitch: async () => ({ apply: null }),
      onOpenViewer: () => {},
    });
    try {
      await expandVersions();
      const thumbnail = document.querySelector<HTMLElement>(
        '[data-version-id="v2"] .version-thumbnail-select',
      )!;
      await pointerClick(thumbnail);
      await click(byTestID("collapse-versions")!);
      await waitForPointerClickWindow();

      expect(Boolean(byTestID("version-switch-dialog"))).toBe(false);
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });

  test("cancels a pending pointer switch when task state changes", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const props: HarnessProps = {
      initialVersions: versions,
      selectedVersionID: "v1",
      onSwitch: async () => ({ apply: null }),
      onOpenViewer: () => {},
    };
    const rendered = await render(props);
    try {
      await expandVersions();
      const thumbnail = document.querySelector<HTMLElement>(
        '[data-version-id="v2"] .version-thumbnail-select',
      )!;
      await pointerClick(thumbnail);
      await rendered.rerender({ ...props, taskLocked: true });
      await waitForPointerClickWindow();

      expect(Boolean(byTestID("version-switch-dialog"))).toBe(false);
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });

  test("does not cancel a pending pointer switch for an unrelated key press", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v1",
      onSwitch: async () => ({ apply: null }),
      onOpenViewer: () => {},
    });
    try {
      await expandVersions();
      const thumbnail = document.querySelector<HTMLElement>(
        '[data-version-id="v2"] .version-thumbnail-select',
      )!;
      await pointerClick(thumbnail);
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Shift",
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await waitForPointerClickWindow();

      expect(Boolean(byTestID("version-switch-dialog"))).toBe(true);
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });
});

describe("version selector preview menu", () => {
  test("previews the first context-menu item while task locked", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const previewed: string[] = [];
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v2",
      taskLocked: true,
      onSwitch: async () => ({ apply: null }),
      onOpenViewer: (versionID) => previewed.push(versionID),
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
      const menu = byTestID("version-context-menu")!;
      expect(
        Array.from(
          menu.querySelectorAll<HTMLElement>('[role="menuitem"], [role="separator"]'),
        ).map((entry) =>
          entry.getAttribute("role") === "separator" ? "separator" : entry.dataset.testid,
        ),
      ).toEqual([
        "version-context-preview",
        "separator",
        "version-context-switch",
        "version-context-apply",
        "separator",
        "version-context-delete",
      ]);
      expect(byTestID("version-context-preview")!.getAttribute("aria-disabled")).not.toBe("true");

      await click(byTestID("version-context-preview")!);
      expect(previewed).toEqual(["v2"]);
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });

  test("keeps the audio audition control isolated from switch and preview", async () => {
    const versions = [version("v1", 1), version("v2", 2)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const previewed: string[] = [];
    const rendered = await render({
      initialVersions: versions,
      selectedVersionID: "v2",
      kind: "audio",
      placement: "audio",
      onSwitch: async () => ({ apply: null }),
      onOpenViewer: (versionID) => previewed.push(versionID),
    });
    try {
      await expandVersions();
      await pointerClick(byTestID("version-audio-play-v1")!);
      await waitForPointerClickWindow();
      expect(Boolean(byTestID("version-switch-dialog"))).toBe(false);
      expect(previewed).toEqual([]);
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });
});

describe("version selector shared version list", () => {
  test("publishes one freshly read list after task completion without a second request", async () => {
    const first = [version("v1", 1), version("v2", 2)];
    const completed = [...first, version("v3", 3)];
    const list = spyOn(Nodes, "listNodeVersions").mockResolvedValue(first);
    const published: ReturnType<typeof version>[][] = [];
    const props: HarnessProps = {
      initialVersions: first,
      selectedVersionID: "v2",
      onPublish: (next) => published.push(next),
      onSwitch: async () => ({ apply: null }),
      onOpenViewer: () => {},
    };
    const rendered = await render(props);
    try {
      await expandVersions();
      expect(list).toHaveBeenCalledTimes(1);
      expect(published.map((items) => items.map((item) => item.id))).toEqual([["v1", "v2"]]);

      list.mockResolvedValue(completed);
      await rendered.rerender({
        ...props,
        selectedVersionID: "v3",
        versionCount: 3,
      });

      expect(list).toHaveBeenCalledTimes(2);
      expect(published.map((items) => items.map((item) => item.id))).toEqual([
        ["v1", "v2"],
        ["v1", "v2", "v3"],
      ]);
    } finally {
      list.mockRestore();
      await rendered.unmount();
    }
  });
});
