import { describe, expect, test } from "bun:test";
import { act } from "react";
import {
  CANVAS_GROUP_COLOR_KEYS,
  canvasGroupColorLabel,
  resolveCanvasGroupColor,
} from "@/features/canvas/canvasGroupColors";
import {
  effectiveNodeGroupID,
  GROUP_PADDING_BOTTOM,
  GROUP_PADDING_TOP,
  GROUP_PADDING_X,
  projectCanvasGroups,
  selectionMatchesFullGroup,
} from "@/features/canvas/canvasGroupGeometry";
import { decideCanvasBubbleShortcut } from "@/features/canvas/canvasShortcuts";
import { createCanvasLayoutSaver } from "@/features/canvas/canvasLayoutSaver";
import { canvasStore, createCanvasStore } from "@/features/canvas/canvasStore";
import { SerialQueue } from "@/lib/asyncQueue";
import { activeMessages } from "@/lib/i18n";
import type { CanvasGroup, CanvasNode, PasteCanvasResult, Project, UndoResult } from "@/mygo";
import { makeBatchExportCanvasCandidate } from "./helpers/batchExport";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeProject, makeTaskSummary } from "./helpers/factories";
import {
  flushResizeObservers,
  prepareCanvasFeedbackTestEnvironment,
} from "./helpers/canvasConnectionFeedback";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function makeGroup(overrides: Partial<CanvasGroup> = {}): CanvasGroup {
  return {
    id: overrides.id ?? "group-1",
    project_id: overrides.project_id ?? "project",
    name: overrides.name ?? "编组 1",
    name_is_auto: overrides.name_is_auto ?? true,
    color: overrides.color ?? "neutral",
    z_index: overrides.z_index ?? 1,
    created_at: overrides.created_at ?? 1,
    updated_at: overrides.updated_at ?? 1,
  };
}

function emptyUndoState(projectID: string) {
  return { project_id: projectID, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 };
}

describe("canvas groups core logic", () => {
  test("resolves closed Morandi semantic color keys with safe neutral fallback", () => {
    expect(CANVAS_GROUP_COLOR_KEYS).toEqual([
      "neutral",
      "slate",
      "amber",
      "sage",
      "rose",
      "violet",
    ]);
    expect(resolveCanvasGroupColor("sage")).toBe("sage");
    expect(resolveCanvasGroupColor("#ff0000")).toBe("neutral");
    expect(resolveCanvasGroupColor(undefined)).toBe("neutral");
    const messages = activeMessages();
    for (const key of CANVAS_GROUP_COLOR_KEYS) {
      expect(canvasGroupColorLabel(key, messages).length).toBeGreaterThan(0);
    }
  });

  test("projects auto-wrapping bounds from live display size, z overrides, and queued group overlay", () => {
    const g1 = makeGroup({ id: "g1", z_index: 1 });
    const g2 = makeGroup({ id: "g2", z_index: 2, name: "编组 2" });
    const r1 = makeCanvasNode({
      node: makeNode({ id: "n1", type: "image" }),
      x: 100,
      y: 200,
      width: 320,
      height: 180,
      group_id: "g1",
    });
    const r2 = makeCanvasNode({
      node: makeNode({ id: "n2", type: "audio" }),
      x: 480,
      y: 240,
      width: 240,
      height: 64,
      group_id: "g1",
    });
    const r3 = makeCanvasNode({
      node: makeNode({ id: "n3", type: "text" }),
      x: 200,
      y: 500,
      width: 224,
      height: 160,
      group_id: "g2",
    });
    const r4 = makeCanvasNode({
      node: makeNode({ id: "n4", type: "image" }),
      x: 900,
      y: 200,
    });

    const overlays = { n4: { x: 900, y: 200, groupID: "g2" } };
    expect(effectiveNodeGroupID(r4, overlays)).toBe("g2");
    expect(effectiveNodeGroupID(r1, overlays)).toBe("g1");

    const projected = projectCanvasGroups({
      groups: [g1, g2],
      records: [r1, r2, r3, r4],
      nodes: [],
      overlays,
      groupZOverrides: { g1: 10 },
    });
    expect(projected.map((projection) => projection.group.id)).toEqual(["g2", "g1"]);
    const p1 = projected[1]!;
    // n1: x=100..420, y=200..380 (16:9 from 320w); n2: x=480..720, y=240..304
    expect(p1.bounds).toEqual({
      x: 100 - GROUP_PADDING_X,
      y: 200 - GROUP_PADDING_TOP,
      width: 720 - 100 + GROUP_PADDING_X * 2,
      height: 380 - 200 + GROUP_PADDING_TOP + GROUP_PADDING_BOTTOM,
    });

    expect(selectionMatchesFullGroup(["n1", "n2"], [r1, r2, r3, r4], overlays)).toBe("g1");
    expect(selectionMatchesFullGroup(["n1"], [r1, r2, r3, r4], overlays)).toBeNull();
    expect(selectionMatchesFullGroup(["n1", "n3"], [r1, r2, r3, r4], overlays)).toBeNull();
    expect(selectionMatchesFullGroup(["n3", "n4"], [r1, r2, r3, r4], overlays)).toBe("g2");
  });

  test("store enforces mutual exclusion between selectedGroupID and node/edge selection", () => {
    const store = createCanvasStore();
    const n1 = makeCanvasNode({ node: makeNode({ id: "n1" }), group_id: "g1" });
    const n2 = makeCanvasNode({
      node: makeNode({
        id: "n2",
        node_references: [{ source_node_id: "n1", source_type: "image", current_asset_id: "" }],
      }),
      group_id: "g1",
    });
    const g1 = makeGroup({ id: "g1" });
    store.getState().applySnapshot(
      { project: makeProject(), nodes: [n1, n2], groups: [g1] },
      1,
    );

    store.getState().selectOnlyNodes(["n1"]);
    store.getState().selectOnlyGroup("g1");
    expect(store.getState().selectedGroupID).toBe("g1");
    expect(store.getState().nodes.every((node) => !node.selected)).toBe(true);

    // Selecting a node via React Flow change clears selectedGroupID.
    store.getState().applyFlowNodeChanges([{ id: "n1", type: "select", selected: true }]);
    expect(store.getState().selectedGroupID).toBeNull();

    // Selecting an edge clears selectedGroupID.
    store.getState().selectOnlyGroup("g1");
    store.getState().applyFlowEdgeChanges([{ id: "n1->n2", type: "select", selected: true }]);
    expect(store.getState().selectedGroupID).toBeNull();

    // Snapshot dropping the group clears selectedGroupID & overrides.
    store.getState().selectOnlyGroup("g1");
    store.getState().setActiveGroupZOverride("g1", 9);
    store.getState().setDropTargetGroupID("g1");
    store.getState().applySnapshot({ project: makeProject(), nodes: [n1, n2], groups: [] }, 2);
    expect(store.getState().selectedGroupID).toBeNull();
    expect(store.getState().activeGroupZOverrides).toEqual({});
    expect(store.getState().dropTargetGroupID).toBeNull();
  });

  test("two-phase layout saver retries only reload after move_group write succeeds and folds adopt_group groupID", async () => {
    const store = createCanvasStore();
    const queue = new SerialQueue();
    const n1 = makeCanvasNode({ node: makeNode({ id: "n1" }), x: 10, y: 20, z_index: 1 });
    const g1 = makeGroup({ id: "g1", z_index: 1 });
    store.getState().applySnapshot({ project: makeProject(), nodes: [n1], groups: [g1] }, 1);

    let moveGroupCalls = 0;
    let adoptCalls = 0;
    let reloadCalls = 0;
    let failNextReload = true;
    const errors: string[] = [];

    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method === "Projects.MoveCanvasGroup") {
          moveGroupCalls += 1;
          return undefined;
        }
        return undefined;
      },
      on: () => () => {},
    };

    try {
      const saver = createCanvasLayoutSaver({
        projectID: "project",
        queue,
        store,
        onApplySavedLayouts: () => {},
        onAdoptNodesToGroup: async () => {
          adoptCalls += 1;
        },
        onReloadCanvas: async () => {
          reloadCalls += 1;
          if (failNextReload) {
            failNextReload = false;
            throw new Error("reload failed");
          }
          return true;
        },
        onError: (msg) => errors.push(msg),
      });

      await expect(
        saver.commitMovedGroup("g1", 5, [{ id: "n1", x: 100, y: 120, z_index: 3 }]),
      ).rejects.toThrow("reload failed");
      expect(moveGroupCalls).toBe(1);
      expect(reloadCalls).toBe(1);
      expect(store.getState().activeGroupZOverrides.g1).toBe(5);

      // Retry must NOT re-send MoveCanvasGroup — only reload!
      await saver.retryFailedLayouts();
      expect(moveGroupCalls).toBe(1);
      expect(reloadCalls).toBe(2);
      expect(store.getState().activeGroupZOverrides).toEqual({});

      // Queued adopt_group folds groupID into activeLayoutOverlays until reload accepts.
      failNextReload = true;
      await expect(
        saver.commitAdoptedGroup("g1", [{ id: "n1", x: 200, y: 220, z_index: 4 }]),
      ).rejects.toThrow("reload failed");
      expect(adoptCalls).toBe(1);
      expect(store.getState().activeLayoutOverlays.n1?.groupID).toBe("g1");
      await saver.retryFailedLayouts();
      expect(adoptCalls).toBe(1);
      expect(store.getState().activeLayoutOverlays.n1).toBeUndefined();
      expect(errors.at(-1)).toBe("");
    } finally {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    }
  });

  test("decides Ctrl+G and Ctrl+Shift+G group shortcuts with IME and focus guards", () => {
    const base = {
      hasBlockingOverlay: false,
      insideBlockingOverlayTextEntry: false,
      isTextEntryTarget: false,
      insideConfigurationDock: false,
      insideSearchBar: false,
      insideNodeNameEditor: false,
      isGestureActive: false,
      hasNonCollapsedTextSelection: false,
      hasNodeSelection: true,
      hasSelection: true,
      canUngroupSelection: true,
    };
    const key = (keyName: string, shift = false, composing = false) => ({
      key: keyName,
      ctrlKey: true,
      metaKey: false,
      shiftKey: shift,
      altKey: false,
      defaultPrevented: false,
      isComposing: composing,
    });

    expect(decideCanvasBubbleShortcut({ ...base, keyEvent: key("g") })).toEqual({
      kind: "execute_canvas_action",
      action: "group_selection",
    });
    expect(decideCanvasBubbleShortcut({ ...base, keyEvent: key("G", true) })).toEqual({
      kind: "execute_canvas_action",
      action: "ungroup_selection",
    });
    expect(
      decideCanvasBubbleShortcut({ ...base, keyEvent: key("g"), insideNodeNameEditor: true }),
    ).toEqual({ kind: "delegate_to_editor" });
    expect(decideCanvasBubbleShortcut({ ...base, keyEvent: key("g", false, true) })).toEqual({
      kind: "delegate_to_editor",
    });
    expect(
      decideCanvasBubbleShortcut({
        ...base,
        keyEvent: key("G", true),
        canUngroupSelection: false,
      }),
    ).toEqual({ kind: "delegate_to_editor" });

    // Group-only selection enables Delete/Backspace, Ctrl+C, and Ctrl+D without firing Ctrl+G.
    const groupOnly = {
      ...base,
      hasNodeSelection: false,
      hasSelection: false,
      hasGroupSelection: true,
    };
    expect(decideCanvasBubbleShortcut({ ...groupOnly, keyEvent: key("c") })).toEqual({
      kind: "execute_canvas_action",
      action: "copy_selection",
    });
    expect(decideCanvasBubbleShortcut({ ...groupOnly, keyEvent: key("d") })).toEqual({
      kind: "execute_canvas_action",
      action: "duplicate_selection",
    });
    expect(
      decideCanvasBubbleShortcut({
        ...groupOnly,
        keyEvent: {
          key: "Delete",
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          defaultPrevented: false,
        },
      }),
    ).toEqual({ kind: "execute_canvas_action", action: "delete_selection" });
    expect(
      decideCanvasBubbleShortcut({
        ...groupOnly,
        keyEvent: {
          key: "Backspace",
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          defaultPrevented: false,
        },
      }),
    ).toEqual({ kind: "execute_canvas_action", action: "delete_selection" });
    expect(decideCanvasBubbleShortcut({ ...groupOnly, keyEvent: key("g") })).toEqual({
      kind: "delegate_to_editor",
    });
  });
});

describe("canvas groups workspace integration", () => {
  prepareCanvasFeedbackTestEnvironment();

  test("node-direct panel, exclusive group selection, rename, recolor, aggregate port, focused edges, and clickable undo notice", async () => {
    const project: Project = makeProject({ name: "编组集成项目" });
    let nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({ id: "n1", name: "分镜一", type: "image" }),
        x: 60,
        y: 120,
        z_index: 1,
        group_id: "g1",
      }),
      makeCanvasNode({
        node: makeNode({
          id: "n2",
          name: "分镜二",
          type: "video",
          node_references: [{ source_node_id: "n1", source_type: "image", current_asset_id: "" }],
        }),
        x: 340,
        y: 120,
        z_index: 2,
        group_id: "g1",
      }),
      makeCanvasNode({
        node: makeNode({
          id: "n3",
          name: "外部节点",
          type: "image",
          node_references: [{ source_node_id: "n2", source_type: "video", current_asset_id: "" }],
        }),
        x: 680,
        y: 120,
        z_index: 3,
      }),
    ];
    let groups: CanvasGroup[] = [makeGroup({ id: "g1", project_id: project.id, name: "编组 1" })];
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const undoResults: UndoResult[] = [
      {
        applied: true,
        kind: "rename_group",
        target_group_id: "g1",
        state: emptyUndoState(project.id),
      },
    ];

    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args) => {
        calls.push({ method, args });
        if (method === "Projects.GetCanvas") {
          return {
            project: structuredClone(project),
            nodes: structuredClone(nodes),
            groups: structuredClone(groups),
          };
        }
        if (method === "Projects.RenameCanvasGroup") {
          const [, groupID, nextName] = args as [string, string, string];
          groups = groups.map((group) =>
            group.id === groupID ? { ...group, name: nextName, name_is_auto: false } : group,
          );
          return structuredClone(groups[0]);
        }
        if (method === "Projects.UpdateCanvasGroupColor") {
          const [, groupID, color] = args as [string, string, string];
          groups = groups.map((group) => (group.id === groupID ? { ...group, color } : group));
          return structuredClone(groups[0]);
        }
        if (method === "Projects.UngroupCanvasGroup") {
          const [, groupID] = args as [string, string];
          const removed = groups.find((group) => group.id === groupID)!;
          groups = groups.filter((group) => group.id !== groupID);
          nodes = nodes.map((item) => (item.group_id === groupID ? { ...item, group_id: "" } : item));
          return { group: removed, member_node_ids: ["n1", "n2"], changed: true };
        }
        if (method === "Projects.CreateCanvasGroup") {
          const [, memberIDs] = args as [string, string[]];
          const created = makeGroup({ id: "g2", project_id: project.id, name: "编组 2" });
          groups = [...groups, created];
          nodes = nodes.map((item) =>
            memberIDs.includes(item.node.id) ? { ...item, group_id: "g2" } : item,
          );
          return { group: created, changed: true, member_node_ids: memberIDs };
        }
        if (method === "Undo.Undo") {
          return structuredClone(
            undoResults.shift() ?? { applied: false, state: emptyUndoState(project.id) },
          );
        }
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });

    await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-g1"]')),
      "group frame rendered",
    );
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await flushResizeObservers();
      if (document.querySelectorAll(".react-flow__edge").length > 0) break;
    }
    expect(canvasStore.getState().edges.map((edge) => edge.id).sort()).toEqual([
      "n1->n2",
      "n2->n3",
    ]);
    expect(document.querySelectorAll(".react-flow__edge").length).toBe(2);

    // 1. Direct single click on a member node opens its generation panel immediately.
    const memberCard = document.querySelector<HTMLElement>('[data-canvas-main-card="n1"]')!;
    await click(memberCard);
    await waitFor(() => Boolean(document.querySelector(".node-configuration")), "config panel");
    expect(canvasStore.getState().selectedGroupID).toBeNull();

    // 2. Clicking the group backdrop closes the panel, hides multi-selection frame, and shows aggregate port (>=2 members).
    const groupEl = document.querySelector<HTMLElement>('[data-testid="canvas-group-g1"]')!;
    await act(async () => {
      groupEl.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: 60, clientY: 110 }),
      );
      groupEl.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: 60, clientY: 110 }),
      );
      await flushMicrotasks();
    });
    await waitFor(() => !document.querySelector(".node-configuration"), "config panel closed");
    expect(canvasStore.getState().selectedGroupID).toBe("g1");
    expect(document.querySelector('[data-testid="canvas-multi-selection"]')).toBeNull();
    expect(document.querySelector('[data-testid="canvas-aggregate-port"]')).not.toBeNull();

    // 3. Double-clicking the group title opens inline rename editor, Escape cancels, Enter commits.
    const titleBtn = document.querySelector<HTMLElement>('[data-testid="canvas-group-title-g1"]')!;
    await act(async () => {
      titleBtn.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-title-input-g1"]')),
      "group title editor",
    );
    const input = document.querySelector<HTMLInputElement>(
      '[data-testid="canvas-group-title-input-g1"]',
    )!;
    await pressKey(input, "Escape");
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-group-title-input-g1"]'),
      "editor closed by Escape",
    );
    expect(calls.some((call) => call.method === "Projects.RenameCanvasGroup")).toBe(false);

    // Reopen and rename via Enter (IME composing Enter must be ignored).
    await act(async () => {
      titleBtn.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-title-input-g1"]')),
      "group title editor reopened",
    );
    const input2 = document.querySelector<HTMLInputElement>(
      '[data-testid="canvas-group-title-input-g1"]',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input2, "开场戏");
      input2.dispatchEvent(new Event("input", { bubbles: true }));
      await flushMicrotasks();
    });
    await pressKey(input2, "Enter", { isComposing: true });
    expect(calls.some((call) => call.method === "Projects.RenameCanvasGroup")).toBe(false);
    await pressKey(input2, "Enter");
    await waitFor(
      () =>
        document.querySelector('[data-testid="canvas-group-title-g1"]')?.textContent === "开场戏",
      "renamed group title",
    );

    // 4. Switch semantic color via header swatch popover.
    await click(
      document.querySelector<HTMLElement>('[data-testid="canvas-group-color-trigger-g1"]')!,
    );
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-color-option-g1-sage"]')),
      "sage swatch option",
    );
    await click(
      document.querySelector<HTMLElement>('[data-testid="canvas-group-color-option-g1-sage"]')!,
    );
    await waitFor(
      () =>
        document.querySelector('[data-testid="canvas-group-g1"]')?.getAttribute("data-group-color") ===
        "sage",
      "group color updated to sage",
    );

    // 5. Focused connection visibility hides edges when nothing selected and includes all edges connected to group members when g1 is selected.
    await click(
      document.querySelector<HTMLElement>('[data-testid="canvas-connection-visibility-trigger"]')!,
    );
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-connection-visibility-focused"]')),
      "focused visibility option",
    );
    await click(
      document.querySelector<HTMLElement>('[data-testid="canvas-connection-visibility-focused"]')!,
    );
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-connection-visibility-menu"]'),
      "visibility menu closed",
    );
    await act(async () => {
      window.dispatchEvent(new FocusEvent("blur"));
      document.querySelector<HTMLElement>(".ticket-canvas")?.focus();
      canvasStore.getState().clearSelection();
      await flushMicrotasks();
    });
    await waitFor(
      () =>
        !document.querySelector('[data-id="n1->n2"]') &&
        !document.querySelector('[data-id="n2->n3"]'),
      "focused edges hidden with empty selection",
    );

    await act(async () => {
      canvasStore.getState().selectOnlyGroup("g1");
      await flushMicrotasks();
    });
    expect(document.querySelector('[data-id="n1->n2"]')).not.toBeNull();
    expect(document.querySelector('[data-id="n2->n3"]')).not.toBeNull();

    // 6. Hand mode and Space quasi-mode disable pointer-events on group layer.
    await act(async () => {
      canvasStore.getState().setSpacePanActive(true);
      await flushMicrotasks();
    });
    expect(
      document.querySelector<HTMLElement>('[data-testid="canvas-group-g1"]')?.style.pointerEvents,
    ).toBe("none");
    await act(async () => {
      canvasStore.getState().setSpacePanActive(false);
      await flushMicrotasks();
    });
    expect(
      document.querySelector<HTMLElement>('[data-testid="canvas-group-g1"]')?.style.pointerEvents,
    ).toBe("all");

    // 7. Right-click group context menu shows rename, color swatches, and ungroup.
    await act(async () => {
      document.querySelector('[data-testid="canvas-group-g1"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 140 }),
      );
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="group-context-menu"]')),
      "group context menu",
    );
    expect(document.querySelector('[data-testid="group-context-rename"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="group-context-color-rose"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="group-context-ungroup"]')).not.toBeNull();
    await pressKey(document.querySelector('[data-testid="group-context-menu"]')!, "Escape");
    await waitFor(
      () => !document.querySelector('[data-testid="group-context-menu"]'),
      "group context menu closed",
    );

    // 8. Undo returning target_group_id renders clickable notice naming the live group.
    await act(async () => {
      canvasStore.getState().clearSelection();
      await flushMicrotasks();
    });
    await pressKey(document.querySelector<HTMLElement>(".ticket-canvas")!, "z", { ctrlKey: true });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-notice"]')),
      "clickable undo notice",
    );
    const notice = document.querySelector<HTMLButtonElement>('[data-testid="canvas-notice"]')!;
    expect(notice.textContent).toContain("开场戏");
    await click(notice);
    await waitFor(() => canvasStore.getState().selectedGroupID === "g1", "notice selects group");
    expect(document.querySelector(".node-configuration")).toBeNull();

    // 9. Right-click single ungrouped node shows Group action; Ctrl+Shift+G ungroups selected group.
    await act(async () => {
      document.querySelector('[data-id="n3"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 700, clientY: 140 }),
      );
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="node-context-menu"]')),
      "node context menu",
    );
    expect(document.querySelector('[data-testid="node-context-group"]')).not.toBeNull();
    await pressKey(document.querySelector('[data-testid="node-context-menu"]')!, "Escape");
    await waitFor(
      () => !document.querySelector('[data-testid="node-context-menu"]'),
      "node context menu closed",
    );

    await act(async () => {
      canvasStore.getState().selectOnlyGroup("g1");
      await flushMicrotasks();
    });
    await pressKey(document.querySelector<HTMLElement>(".ticket-canvas")!, "G", {
      ctrlKey: true,
      shiftKey: true,
    });
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-group-g1"]'),
      "group dissolved",
    );
    expect(document.querySelector('[data-id="n1"]')).not.toBeNull();
    expect(document.querySelector('[data-id="n2"]')).not.toBeNull();

    // 10. Regroup single node n3 via Ctrl+G (and verify single-member group has no aggregate port).
    await act(async () => {
      canvasStore.getState().selectOnlyNode("n3");
      await flushMicrotasks();
    });
    await pressKey(document.querySelector<HTMLElement>(".ticket-canvas")!, "g", { ctrlKey: true });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-g2"]')),
      "single-node group created",
    );
    expect(canvasStore.getState().selectedGroupID).toBe("g2");
    expect(document.querySelector('[data-testid="canvas-aggregate-port"]')).toBeNull();
  });

  test("group delete, task-lock guard, copy/duplicate/paste selection, context menu actions, and export preselection", async () => {
    const project: Project = makeProject({ name: "编组删除复制导出" });
    let nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({
          id: "n1",
          name: "锁定素材",
          type: "image",
          current_asset_id: "asset-n1",
          media: makeMediaPreview({ name: "locked.png", media_url: "http://local/n1.png" }),
        }),
        x: 60,
        y: 120,
        z_index: 1,
        group_id: "g1",
      }),
      makeCanvasNode({
        node: makeNode({ id: "n2", name: "空槽", type: "image" }),
        x: 340,
        y: 120,
        z_index: 2,
        group_id: "g1",
      }),
      makeCanvasNode({
        node: makeNode({ id: "n3", name: "纯空组节点", type: "image" }),
        x: 60,
        y: 420,
        z_index: 3,
        group_id: "g2",
      }),
      makeCanvasNode({
        node: makeNode({
          id: "ext",
          name: "组外素材",
          type: "image",
          current_asset_id: "asset-ext",
          media: makeMediaPreview({ name: "ext.png", media_url: "http://local/ext.png" }),
        }),
        x: 680,
        y: 120,
        z_index: 4,
      }),
    ];
    let groups: CanvasGroup[] = [
      makeGroup({ id: "g1", project_id: project.id, name: "场次一", color: "sage", z_index: 1 }),
      makeGroup({ id: "g2", project_id: project.id, name: "空编组", color: "neutral", z_index: 2 }),
    ];
    let lockedTasks = [
      makeTaskSummary({
        id: "task-lock-n1",
        project_id: project.id,
        node_id: "n1",
        node_kind: "image",
        status: "running",
      }),
    ];
    const copyCalls: string[][] = [];
    const duplicateCalls: string[][] = [];
    const deleteCalls: string[][] = [];
    let pasteSeq = 0;

    const createPastedGroup = (
      sourceIDs: string[],
      prefix: string,
      asGroup: boolean,
    ): PasteCanvasResult => {
      pasteSeq += 1;
      const newGroupID = `${prefix}-g-${pasteSeq}`;
      const newGroup = makeGroup({
        id: newGroupID,
        project_id: project.id,
        name: `场次一 副本 ${pasteSeq}`,
        color: "sage",
        z_index: 10 + pasteSeq,
      });
      const createdNodes = sourceIDs.map((srcID, idx) => {
        const src = nodes.find((entry) => entry.node.id === srcID)!;
        return makeCanvasNode({
          node: makeNode({
            id: `${prefix}-n-${pasteSeq}-${idx}`,
            name: `${src.node.name} 副本`,
            type: src.node.type,
            current_asset_id: src.node.current_asset_id,
            media: src.node.media,
          }),
          x: src.x + 36,
          y: src.y + 36,
          z_index: 20 + pasteSeq * 10 + idx,
          group_id: asGroup ? newGroupID : "",
        });
      });
      nodes = [...nodes, ...createdNodes];
      if (asGroup) groups = [...groups, newGroup];
      return {
        nodes: structuredClone(createdNodes),
        ...(asGroup ? { groups: [structuredClone(newGroup)] } : {}),
        skipped_node_count: 0,
        skipped_asset_count: 0,
        skipped_reference_count: 0,
      };
    };

    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas") {
          return {
            project: structuredClone(project),
            nodes: structuredClone(nodes),
            groups: structuredClone(groups),
          };
        }
        if (method === "Generation.GetProjectTasksSnapshot") {
          const cloned = structuredClone(lockedTasks);
          return { list_tasks: cloned, node_latest_tasks: cloned };
        }
        if (method === "Projects.CopyCanvasSelection") {
          const [, nodeIDs] = args as [string, string[]];
          copyCalls.push([...nodeIDs]);
          return {
            token: "tok-group",
            node_count: nodeIDs.length,
            primary_node_name: "锁定素材",
            bounds: { x: 60, y: 120, width: 504, height: 126 },
          };
        }
        if (method === "Projects.PasteCanvasClipboard") {
          return createPastedGroup(["n1", "n2"], "paste", pasteSeq === 0);
        }
        if (method === "Projects.DuplicateCanvasSelection") {
          const [, nodeIDs] = args as [string, string[]];
          duplicateCalls.push([...nodeIDs]);
          return createPastedGroup(nodeIDs, "dup", true);
        }
        if (method === "Projects.DeleteCanvasSelection") {
          const [, nodeIDs] = args as [string, string[]];
          deleteCalls.push([...nodeIDs]);
          const removeSet = new Set(nodeIDs);
          nodes = nodes.filter((entry) => !removeSet.has(entry.node.id));
          const liveGroupIDs = new Set(nodes.map((entry) => entry.group_id).filter(Boolean));
          groups = groups.filter((group) => liveGroupIDs.has(group.id));
          return { nodes: [], references: [], groups: [] };
        }
        if (method === "Projects.GetBatchExportCandidates") {
          return {
            project_id: project.id,
            canvas_nodes: [
              makeBatchExportCanvasCandidate({
                node_id: "n1",
                name: "锁定素材",
                asset_id: "asset-n1",
                x: 60,
                y: 120,
              }),
              makeBatchExportCanvasCandidate({
                node_id: "ext",
                name: "组外素材",
                asset_id: "asset-ext",
                x: 680,
                y: 120,
              }),
            ],
            project_assets: [],
          };
        }
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () =>
        Boolean(document.querySelector('[data-testid="canvas-group-g1"]')) &&
        Boolean(document.querySelector('[data-testid="canvas-group-g2"]')),
      "groups rendered",
    );

    // 1. Empty group g2 disables export while keeping copy and delete enabled.
    await act(async () => {
      document.querySelector('[data-testid="canvas-group-g2"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 440 }),
      );
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="group-context-menu"]')),
      "g2 context menu",
    );
    const g2Export = document.querySelector<HTMLElement>('[data-testid="group-context-export"]')!;
    const g2Delete = document.querySelector<HTMLElement>('[data-testid="group-context-delete"]')!;
    expect(g2Export.getAttribute("aria-disabled")).toBe("true");
    expect(g2Delete.getAttribute("aria-disabled")).not.toBe("true");
    await pressKey(document.querySelector('[data-testid="group-context-menu"]')!, "Escape");
    await waitFor(
      () => !document.querySelector('[data-testid="group-context-menu"]'),
      "g2 context menu closed",
    );

    // 2. Task-locked group g1 disables delete, keeps copy & read-only export enabled.
    await waitFor(
      () => canvasStore.getState().taskView.lockedNodeIDs.has("n1"),
      "n1 task lock synced",
    );
    await act(async () => {
      document.querySelector('[data-testid="canvas-group-g1"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 140 }),
      );
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="group-context-menu"]')),
      "g1 context menu",
    );
    expect(
      document.querySelector('[data-testid="group-context-copy"]')?.getAttribute("aria-disabled"),
    ).not.toBe("true");
    expect(
      document.querySelector('[data-testid="group-context-export"]')?.getAttribute("aria-disabled"),
    ).not.toBe("true");
    expect(
      document.querySelector('[data-testid="group-context-delete"]')?.getAttribute("aria-disabled"),
    ).toBe("true");

    // Clicking "复制编组" copies group members even while locked.
    await click(document.querySelector<HTMLElement>('[data-testid="group-context-copy"]')!);
    await waitFor(() => copyCalls.length === 1, "copy group from menu");
    expect(copyCalls[0]).toEqual(["n1", "n2"]);

    // Delete key on locked selected group is blocked with error and zero backend call.
    await pressKey(document.querySelector<HTMLElement>(".ticket-canvas")!, "Delete");
    await waitFor(() => Boolean(view.queryTestID("canvas-error")?.textContent), "lock error shown");
    expect(deleteCalls).toHaveLength(0);

    // Clicking "导出编组内成果…" opens BatchExportDialog pre-selecting ONLY n1.
    await act(async () => {
      document.querySelector('[data-testid="canvas-group-g1"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 140 }),
      );
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="group-context-export"]')),
      "g1 export menu item",
    );
    await click(document.querySelector<HTMLElement>('[data-testid="group-context-export"]')!);
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "batch export opened");
    expect(view.byTestID("batch-export-check-n1").getAttribute("aria-checked")).toBe("true");
    expect(view.byTestID("batch-export-check-ext").getAttribute("aria-checked")).toBe("false");
    await pressKey(view.byTestID("batch-export-list"), "Escape");
    await waitFor(() => !view.queryTestID("batch-export-list"), "batch export closed");

    // 3. Unlock n1 -> Ctrl+C, Ctrl+V (single copy group selected, no panel), Ctrl+D (cascades copy group), Delete & menu delete.
    lockedTasks = [];
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "task",
        id: "task-lock-n1",
        kind: "updated",
        revision: 2,
      });
      await flushMicrotasks(4);
    });
    await waitFor(
      () => !canvasStore.getState().taskView.lockedNodeIDs.has("n1"),
      "n1 task unlocked",
    );

    await act(async () => {
      canvasStore.getState().selectOnlyGroup("g1");
      await flushMicrotasks();
    });
    await pressKey(document.querySelector<HTMLElement>(".ticket-canvas")!, "c", { ctrlKey: true });
    await waitFor(() => copyCalls.length === 2, "Ctrl+C copies selected group");
    expect(copyCalls[1]).toEqual(["n1", "n2"]);

    const canvasRoot = document.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: { files: [], items: [], types: [], getData: () => "" },
      });
      canvasRoot.dispatchEvent(pasteEvent);
      await flushMicrotasks(4);
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-paste-g-1"]')),
      "pasted copy group rendered",
    );
    expect(canvasStore.getState().selectedGroupID).toBe("paste-g-1");
    expect(document.querySelector(".node-configuration")).toBeNull();
    expect(document.querySelector('[data-testid="canvas-multi-selection"]')).toBeNull();

    // Ctrl+D on selected copy group duplicates that group and selects the new copy group.
    await pressKey(canvasRoot, "d", { ctrlKey: true });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-dup-g-2"]')),
      "duplicated copy group rendered",
    );
    expect(duplicateCalls[0]).toEqual(["paste-n-1-0", "paste-n-1-1"]);
    expect(canvasStore.getState().selectedGroupID).toBe("dup-g-2");
    expect(document.querySelector(".node-configuration")).toBeNull();

    // Second Ctrl+V returning ungrouped/partial nodes falls back to selectOnlyNodes.
    await act(async () => {
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: { files: [], items: [], types: [], getData: () => "" },
      });
      canvasRoot.dispatchEvent(pasteEvent);
      await flushMicrotasks(4);
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="paste-n-3-0"]')),
      "ungrouped partial paste rendered",
    );
    expect(canvasStore.getState().selectedGroupID).toBeNull();
    expect(
      canvasStore
        .getState()
        .nodes.filter((entry) => entry.selected)
        .map((entry) => entry.id),
    ).toEqual(["paste-n-3-0", "paste-n-3-1"]);

    // Right-click "删除编组与节点" deletes dup-g-2 atomically.
    await act(async () => {
      document.querySelector('[data-testid="canvas-group-dup-g-2"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }),
      );
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="group-context-delete"]')),
      "dup-g-2 delete menu item",
    );
    await click(document.querySelector<HTMLElement>('[data-testid="group-context-delete"]')!);
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-group-dup-g-2"]'),
      "dup-g-2 deleted via menu",
    );
    expect(deleteCalls[0]).toEqual(["dup-n-2-0", "dup-n-2-1"]);

    // Delete key deletes g2 atomically.
    await act(async () => {
      canvasStore.getState().selectOnlyGroup("g2");
      await flushMicrotasks();
    });
    await pressKey(canvasRoot, "Backspace");
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-group-g2"]'),
      "g2 deleted via Backspace",
    );
    expect(deleteCalls[1]).toEqual(["n3"]);
  });
});
