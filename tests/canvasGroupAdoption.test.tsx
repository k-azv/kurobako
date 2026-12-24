import { describe, expect, test } from "bun:test";
import { act } from "react";
import {
  areAllFreeNodes,
  computeAdoptedNodePlacements,
  findDropTargetGroup,
  GROUP_ADOPT_MIN_GAP,
  GROUP_ADOPT_SLOT_GAP,
  hasGroupedNode,
  projectCanvasGroups,
} from "@/features/canvas/canvasGroupGeometry";
import { canvasStore } from "@/features/canvas/canvasStore";
import type { CanvasGroup, CanvasNode, Project } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeNode, makeProject } from "./helpers/factories";
import { prepareCanvasFeedbackTestEnvironment } from "./helpers/canvasConnectionFeedback";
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

describe("canvas group drag-in adoption geometry", () => {
  test("resolves drop target group by center point and highest effective zIndex", () => {
    const gBack = makeGroup({ id: "g-back", z_index: 1 });
    const gFront = makeGroup({ id: "g-front", z_index: 2 });
    const mBack = makeCanvasNode({
      node: makeNode({ id: "m-back", type: "image" }),
      x: 100,
      y: 100,
      width: 224,
      height: 126,
      group_id: "g-back",
    });
    const mFront = makeCanvasNode({
      node: makeNode({ id: "m-front", type: "image" }),
      x: 200,
      y: 100,
      width: 224,
      height: 126,
      group_id: "g-front",
    });
    const freeA = makeCanvasNode({ node: makeNode({ id: "f-a" }), x: 0, y: 0 });
    const freeB = makeCanvasNode({ node: makeNode({ id: "f-b" }), x: 500, y: 0 });
    const records = [mBack, mFront, freeA, freeB];

    // Queued adopt_group overlay marks freeA as grouped immediately so consecutive drags do not re-adopt.
    expect(areAllFreeNodes(["f-a", "f-b"], records, {})).toBe(true);
    expect(areAllFreeNodes(["f-a", "m-back"], records, {})).toBe(false);
    expect(areAllFreeNodes(["f-a"], records, { "f-a": { groupID: "g-back" } })).toBe(false);
    expect(hasGroupedNode(["f-a", "f-b"], records, {})).toBe(false);
    expect(hasGroupedNode(["f-a", "m-back"], records, {})).toBe(true);
    expect(hasGroupedNode(["f-a"], records, { "f-a": { groupID: "g-back" } })).toBe(true);

    const projections = projectCanvasGroups({
      groups: [gBack, gFront],
      records,
      nodes: [],
      overlays: {},
      groupZOverrides: {},
    });
    // Overlap zone x=180..344, y=68..246 hits g-front (higher z_index).
    expect(findDropTargetGroup([{ x: 150, y: 100, width: 224, height: 126 }], projections)).toBe(
      "g-front",
    );
    // Raising g-back via active z override flips hit to g-back.
    const overridden = projectCanvasGroups({
      groups: [gBack, gFront],
      records,
      nodes: [],
      overlays: {},
      groupZOverrides: { "g-back": 99 },
    });
    expect(findDropTargetGroup([{ x: 150, y: 100, width: 224, height: 126 }], overridden)).toBe(
      "g-back",
    );
    // Single rect overlapping edge whose center lies outside group returns null.
    expect(findDropTargetGroup([{ x: -120, y: 100, width: 224, height: 126 }], projections)).toBe(
      null,
    );
    // Multi-selection uses joint bounding box center (cx = 262, cy = 163 inside g-front).
    expect(
      findDropTargetGroup(
        [
          { x: -100, y: 100, width: 224, height: 126 },
          { x: 400, y: 100, width: 224, height: 126 },
        ],
        projections,
      ),
    ).toBe("g-front");
  });

  test("places adopted nodes without overlap or disturbing existing members", () => {
    const existing = [
      { x: 100, y: 100, width: 224, height: 126 },
      { x: 360, y: 100, width: 224, height: 126 },
    ];
    const snapshot = structuredClone(existing);

    // 1. Clear drop with >= 24px gap snaps to nearest row/col baseline (x=360).
    const snapped = computeAdoptedNodePlacements(existing, [
      { id: "n-clear", x: 372, y: 264, width: 224, height: 126 },
    ]);
    expect(snapped).toEqual([{ id: "n-clear", x: 360, y: 264 }]);

    // 2. Clear drop near existing member keeps baseline snap only when >= 24px gap stays satisfied.
    const snappedRow = computeAdoptedNodePlacements(existing, [
      { id: "n-row", x: 608, y: 110, width: 224, height: 126 },
    ]);
    expect(snappedRow).toEqual([{ id: "n-row", x: 608, y: 100 }]);
    const blockedYSnap = computeAdoptedNodePlacements(existing, [
      { id: "n-below", x: 372, y: 250, width: 224, height: 126 },
    ]);
    expect(blockedYSnap).toEqual([{ id: "n-below", x: 360, y: 250 }]);
    const conflictSlot = computeAdoptedNodePlacements(existing, [
      { id: "n-tight", x: 348, y: 112, width: 224, height: 126 },
    ]);
    expect(conflictSlot[0]!.x).toBe(584 + GROUP_ADOPT_SLOT_GAP);

    // 3. Conflicting drop of 3 nodes ordered by 2D reading order (f2 cy=142, f1 cy=173, f3 cy=230):
    // 1st right (+28), 2nd below left-aligned (+28), 3rd in grid; zero overlap & >= 24px gap.
    const batch = computeAdoptedNodePlacements(existing, [
      { id: "f1", x: 110, y: 110, width: 224, height: 126 },
      { id: "f2", x: 120, y: 110, width: 224, height: 64 },
      { id: "f3", x: 130, y: 110, width: 224, height: 240 },
    ]);
    expect(existing).toEqual(snapshot);
    expect(batch[0]).toEqual({ id: "f2", x: 584 + GROUP_ADOPT_SLOT_GAP, y: 100 });
    expect(batch[1]).toEqual({ id: "f1", x: 100, y: 226 + GROUP_ADOPT_SLOT_GAP });
    const sizeByID = new Map([
      ["f1", { width: 224, height: 126 }],
      ["f2", { width: 224, height: 64 }],
      ["f3", { width: 224, height: 240 }],
    ]);
    const allRects = [
      ...existing,
      ...batch.map((placement) => ({ ...placement, ...sizeByID.get(placement.id)! })),
    ];
    for (let firstIndex = 0; firstIndex < allRects.length; firstIndex += 1) {
      for (let secondIndex = firstIndex + 1; secondIndex < allRects.length; secondIndex += 1) {
        const first = allRects[firstIndex]!;
        const second = allRects[secondIndex]!;
        const separated =
          first.x + first.width + GROUP_ADOPT_MIN_GAP <= second.x ||
          second.x + second.width + GROUP_ADOPT_MIN_GAP <= first.x ||
          first.y + first.height + GROUP_ADOPT_MIN_GAP <= second.y ||
          second.y + second.height + GROUP_ADOPT_MIN_GAP <= first.y;
        expect(separated).toBe(true);
      }
    }

    // 4. Two free nodes dropped overlapping each other in empty space never remain overlapping.
    const mutual = computeAdoptedNodePlacements(existing, [
      { id: "m1", x: 100, y: 400, width: 224, height: 126 },
      { id: "m2", x: 120, y: 410, width: 224, height: 126 },
    ]);
    expect(mutual[0]).toEqual({ id: "m1", x: 100, y: 400 });
    const m1 = { ...mutual[0]!, width: 224, height: 126 };
    const m2 = { ...mutual[1]!, width: 224, height: 126 };
    const mutualSeparated =
      m1.x + m1.width + GROUP_ADOPT_MIN_GAP <= m2.x ||
      m2.x + m2.width + GROUP_ADOPT_MIN_GAP <= m1.x ||
      m1.y + m1.height + GROUP_ADOPT_MIN_GAP <= m2.y ||
      m2.y + m2.height + GROUP_ADOPT_MIN_GAP <= m1.y;
    expect(mutualSeparated).toBe(true);
  });
});

describe("canvas group adoption and menu eject integration", () => {
  prepareCanvasFeedbackTestEnvironment();

  test("drag-in adoption highlights top overlapping group, commits single-shot AddNodesToGroup, guards members and mixed selection, and prevents duplicate adoption while reload pending", async () => {
    const project: Project = makeProject({ name: "拖入吸纳集成" });
    let nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({ id: "m-back", name: "后组卡", type: "image" }),
        x: 100,
        y: 100,
        width: 224,
        height: 126,
        z_index: 1,
        group_id: "g-back",
      }),
      makeCanvasNode({
        node: makeNode({ id: "m-front", name: "前组卡", type: "image" }),
        x: 200,
        y: 100,
        width: 224,
        height: 126,
        z_index: 2,
        group_id: "g-front",
      }),
      makeCanvasNode({
        node: makeNode({ id: "f1", name: "自由一", type: "image" }),
        x: 680,
        y: 100,
        width: 224,
        height: 126,
        z_index: 3,
      }),
      makeCanvasNode({
        node: makeNode({ id: "f2", name: "自由二", type: "image" }),
        x: 680,
        y: 280,
        width: 224,
        height: 126,
        z_index: 4,
      }),
      makeCanvasNode({
        node: makeNode({ id: "f3", name: "自由三", type: "image" }),
        x: 980,
        y: 100,
        width: 224,
        height: 126,
        z_index: 5,
      }),
    ];
    let groups: CanvasGroup[] = [
      makeGroup({ id: "g-back", project_id: project.id, name: "后组", z_index: 1 }),
      makeGroup({ id: "g-front", project_id: project.id, name: "前组", z_index: 2 }),
    ];
    const calls: Array<{ method: string; args: unknown[] }> = [];
    let failNextCanvasReload = false;

    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args) => {
        calls.push({ method, args });
        if (method === "Projects.GetCanvas") {
          if (failNextCanvasReload) {
            failNextCanvasReload = false;
            throw new Error("temporary reload error");
          }
          return {
            project: structuredClone(project),
            nodes: structuredClone(nodes),
            groups: structuredClone(groups),
          };
        }
        if (method === "Projects.UpdateNodePositions") {
          const [, positions] = args as [
            string,
            Array<{ id: string; x: number; y: number; z_index: number }>,
          ];
          const byID = new Map(positions.map((pos) => [pos.id, pos]));
          nodes = nodes.map((entry) => {
            const pos = byID.get(entry.node.id);
            return pos ? { ...entry, x: pos.x, y: pos.y, z_index: pos.z_index } : entry;
          });
          return null;
        }
        if (method === "Projects.AddNodesToGroup") {
          const [, groupID, positions] = args as [
            string,
            string,
            Array<{ id: string; x: number; y: number; z_index: number }>,
          ];
          const byID = new Map(positions.map((pos) => [pos.id, pos]));
          nodes = nodes.map((entry) => {
            const pos = byID.get(entry.node.id);
            return pos
              ? { ...entry, x: pos.x, y: pos.y, z_index: pos.z_index, group_id: groupID }
              : entry;
          });
          return {
            changed: true,
            applied_changes: [],
            previous_changes: [],
            affected_groups: [],
            created_group_ids: [],
            deleted_group_ids: [],
            target_group_id: groupID,
          };
        }
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });

    await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () =>
        Boolean(document.querySelector('[data-testid="canvas-group-g-back"]')) &&
        Boolean(document.querySelector('[data-testid="canvas-group-g-front"]')),
      "both overlapping groups rendered",
    );

    const dragMultiSelection = async (dx: number, dy: number, pointerId: number) => {
      const hit = document.querySelector<HTMLElement>('[data-testid="canvas-multi-selection-hit"]')!;
      await act(async () => {
        hit.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId,
            clientX: 400,
            clientY: 200,
          }),
        );
        hit.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            cancelable: true,
            buttons: 1,
            pointerId,
            clientX: 400 + dx,
            clientY: 200 + dy,
          }),
        );
        await flushMicrotasks();
      });
      return async () => {
        await act(async () => {
          hit.dispatchEvent(
            new PointerEvent("pointerup", {
              bubbles: true,
              cancelable: true,
              button: 0,
              pointerId,
              clientX: 400 + dx,
              clientY: 200 + dy,
            }),
          );
          await flushMicrotasks(4);
        });
      };
    };

    // 1. Mixed multi-selection (member m-back + free f1) dragged over g-front never highlights or adopts.
    await act(async () => {
      canvasStore.getState().selectOnlyNodes(["m-back", "f1"]);
      await flushMicrotasks();
    });
    const finishMixed = await dragMultiSelection(-100, 0, 11);
    expect(canvasStore.getState().dropTargetGroupID).toBeNull();
    expect(document.querySelector(".canvas-group.is-drop-target")).toBeNull();
    await finishMixed();
    await waitFor(
      () => calls.some((call) => call.method === "Projects.UpdateNodePositions"),
      "mixed drag commits regular UpdateNodePositions",
    );
    expect(calls.some((call) => call.method === "Projects.AddNodesToGroup")).toBe(false);

    // 2. Existing single member m-back moved over g-front never highlights or adopts.
    calls.length = 0;
    await act(async () => {
      canvasStore.getState().selectOnlyNodes(["m-back"]);
      await flushMicrotasks();
    });
    const mBackEl = document.querySelector<HTMLElement>('[data-id="m-back"]')!;
    await act(async () => {
      mBackEl.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          clientX: 120,
          clientY: 140,
        }),
      );
      window.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          cancelable: true,
          view: window,
          buttons: 1,
          clientX: 250,
          clientY: 140,
        }),
      );
      await flushMicrotasks();
    });
    expect(canvasStore.getState().dropTargetGroupID).toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("mouseup", {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          clientX: 250,
          clientY: 140,
        }),
      );
      await flushMicrotasks(4);
    });
    expect(calls.some((call) => call.method === "Projects.AddNodesToGroup")).toBe(false);

    // 3. Multi-selection of all free nodes [f1, f2] dragged so joint center hits overlap zone:
    // highlights g-front (higher z_index), commits ONLY AddNodesToGroup (ZERO UpdateNodePositions).
    calls.length = 0;
    await act(async () => {
      canvasStore.getState().selectOnlyNodes(["f1", "f2"]);
      await flushMicrotasks();
    });
    const finishFreeBatch = await dragMultiSelection(-440, -90, 12);
    expect(canvasStore.getState().dropTargetGroupID).toBe("g-front");
    expect(
      document
        .querySelector('[data-testid="canvas-group-g-front"]')
        ?.classList.contains("is-drop-target"),
    ).toBe(true);
    expect(
      document
        .querySelector('[data-testid="canvas-group-g-back"]')
        ?.classList.contains("is-drop-target"),
    ).toBe(false);

    failNextCanvasReload = true;
    await finishFreeBatch();
    await waitFor(
      () => calls.some((call) => call.method === "Projects.AddNodesToGroup"),
      "single-shot AddNodesToGroup committed",
    );
    expect(calls.some((call) => call.method === "Projects.UpdateNodePositions")).toBe(false);
    expect(canvasStore.getState().dropTargetGroupID).toBeNull();
    // Existing member m-front coordinates untouched; adopted nodes placed at neat non-overlapping slots.
    expect(nodes.find((entry) => entry.node.id === "m-front")?.x).toBe(200);
    expect(nodes.find((entry) => entry.node.id === "m-front")?.y).toBe(100);
    expect(nodes.find((entry) => entry.node.id === "f1")).toMatchObject({
      x: 452,
      y: 100,
      group_id: "g-front",
    });
    expect(nodes.find((entry) => entry.node.id === "f2")).toMatchObject({
      x: 200,
      y: 254,
      group_id: "g-front",
    });
    // Adopted nodes keep folded groupID overlay while reload failed.
    expect(canvasStore.getState().activeLayoutOverlays.f1?.groupID).toBe("g-front");
    expect(canvasStore.getState().activeLayoutOverlays.f2?.groupID).toBe("g-front");

    // 4. Consecutive drag of f1 before reload completes sees folded groupID overlay and does NOT queue a second AddNodesToGroup.
    const adoptCallsBefore = calls.filter((call) => call.method === "Projects.AddNodesToGroup").length;
    await act(async () => {
      canvasStore.getState().selectOnlyNodes(["f1"]);
      await flushMicrotasks();
    });
    const f1El = document.querySelector<HTMLElement>('[data-id="f1"]')!;
    await act(async () => {
      f1El.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          clientX: 500,
          clientY: 140,
        }),
      );
      window.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          cancelable: true,
          view: window,
          buttons: 1,
          clientX: 300,
          clientY: 140,
        }),
      );
      await flushMicrotasks();
    });
    expect(canvasStore.getState().dropTargetGroupID).toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("mouseup", {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          clientX: 300,
          clientY: 140,
        }),
      );
      await flushMicrotasks(4);
    });
    expect(calls.filter((call) => call.method === "Projects.AddNodesToGroup").length).toBe(
      adoptCallsBefore,
    );

    // 5. Active minimap drag gesture suppresses drop-target preview for free node f3.
    const minimapEl = document.querySelector<HTMLElement>('[data-testid="canvas-minimap"]');
    if (minimapEl) {
      await act(async () => {
        minimapEl.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 33,
            clientX: 10,
            clientY: 10,
          }),
        );
        minimapEl.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            cancelable: true,
            buttons: 1,
            pointerId: 33,
            clientX: 40,
            clientY: 20,
          }),
        );
        await flushMicrotasks();
      });
      const f3El = document.querySelector<HTMLElement>('[data-id="f3"]')!;
      await act(async () => {
        f3El.dispatchEvent(
          new MouseEvent("mousedown", {
            bubbles: true,
            cancelable: true,
            view: window,
            button: 0,
            clientX: 1000,
            clientY: 140,
          }),
        );
        window.dispatchEvent(
          new MouseEvent("mousemove", {
            bubbles: true,
            cancelable: true,
            view: window,
            buttons: 1,
            clientX: 280,
            clientY: 140,
          }),
        );
        await flushMicrotasks();
      });
      expect(canvasStore.getState().dropTargetGroupID).toBeNull();
      await act(async () => {
        window.dispatchEvent(
          new MouseEvent("mouseup", {
            bubbles: true,
            cancelable: true,
            view: window,
            button: 0,
            clientX: 280,
            clientY: 140,
          }),
        );
        minimapEl.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 33,
            clientX: 40,
            clientY: 20,
          }),
        );
        await flushMicrotasks();
      });
    }
  });

  test("node and multi-selection context menus expose Remove from group (task-lock-exempt), keep coordinates, and auto-dissolve empty group", async () => {
    const project: Project = makeProject({ name: "右键移出编组" });
    let nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({ id: "n1", name: "锁定成员", type: "image" }),
        x: 60,
        y: 120,
        z_index: 1,
        group_id: "g1",
      }),
      makeCanvasNode({
        node: makeNode({ id: "n2", name: "剩余成员", type: "image" }),
        x: 340,
        y: 120,
        z_index: 2,
        group_id: "g1",
      }),
      makeCanvasNode({
        node: makeNode({ id: "n3", name: "自由节点", type: "image" }),
        x: 680,
        y: 120,
        z_index: 3,
      }),
    ];
    let groups: CanvasGroup[] = [makeGroup({ id: "g1", project_id: project.id, name: "编组 1" })];
    const removedCalls: string[][] = [];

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
        if (method === "Projects.RemoveNodesFromGroup") {
          const [, targetIDs] = args as [string, string[]];
          removedCalls.push(targetIDs);
          const targetSet = new Set(targetIDs);
          nodes = nodes.map((entry) =>
            targetSet.has(entry.node.id) ? { ...entry, group_id: "" } : entry,
          );
          groups = groups.filter((group) => nodes.some((entry) => entry.group_id === group.id));
          return {
            changed: true,
            applied_changes: [],
            previous_changes: [],
            affected_groups: [],
            created_group_ids: [],
            deleted_group_ids: groups.length === 0 ? ["g1"] : [],
          };
        }
        if (method === "Generation.ListProjectTasks") {
          return [
            {
              id: "task-lock-n1",
              project_id: project.id,
              node_id: "n1",
              node_kind: "image",
              provider_id: "provider",
              model_id: "model",
              status: "running",
              submit_evidence: "sent",
              cancel_capability: "none",
              allowed_actions: [],
              protected_mode: false,
              remote_task_id: "",
              progress: 0.5,
              finish_reason: "",
              error_code: "",
              error_params: {},
              output_asset_id: "",
              created_at: 1,
              updated_at: 1,
              finished_at: 0,
            },
          ];
        }
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });

    await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-g1"]')),
      "group g1 rendered",
    );

    // 1. Free node menu hides Remove from group.
    await act(async () => {
      document.querySelector('[data-id="n3"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 700, clientY: 140 }),
      );
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="node-context-menu"]')),
      "free node menu",
    );
    expect(document.querySelector('[data-testid="node-context-remove-from-group"]')).toBeNull();
    await pressKey(document.querySelector('[data-testid="node-context-menu"]')!, "Escape");
    await waitFor(() => !document.querySelector('[data-testid="node-context-menu"]'), "menu closed");

    // 2. Task-locked grouped member menu shows enabled Remove from group; clicking ejects while preserving position.
    await act(async () => {
      document.querySelector('[data-id="n1"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 140 }),
      );
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="node-context-remove-from-group"]')),
      "remove from group on single locked member",
    );
    const removeSingle = document.querySelector<HTMLElement>(
      '[data-testid="node-context-remove-from-group"]',
    )!;
    expect(removeSingle.getAttribute("aria-disabled")).not.toBe("true");
    await click(removeSingle);
    await waitFor(() => removedCalls.length === 1, "single eject committed");
    expect(removedCalls[0]).toEqual(["n1"]);
    expect(nodes.find((entry) => entry.node.id === "n1")).toMatchObject({
      x: 60,
      y: 120,
      group_id: "",
    });
    await waitFor(
      () => canvasStore.getState().records.find((entry) => entry.node.id === "n1")?.group_id === "",
      "n1 refreshed free",
    );
    expect(document.querySelector('[data-testid="canvas-group-g1"]')).not.toBeNull();

    // 3. Mixed multi-selection [n2 (grouped), n3 (free)] shows both Remove from group and Group; clicking eject dissolves g1.
    await act(async () => {
      canvasStore.getState().selectOnlyNodes(["n2", "n3"]);
      await flushMicrotasks();
    });
    await act(async () => {
      document.querySelector('[data-id="n2"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 360, clientY: 140 }),
      );
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="selection-context-remove-from-group"]')),
      "remove from group on mixed selection",
    );
    expect(document.querySelector('[data-testid="selection-context-group"]')).not.toBeNull();
    await click(
      document.querySelector<HTMLElement>('[data-testid="selection-context-remove-from-group"]')!,
    );
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-group-g1"]'),
      "g1 auto-dissolved after last member ejected",
    );
    expect(nodes.find((entry) => entry.node.id === "n2")).toMatchObject({
      x: 340,
      y: 120,
      group_id: "",
    });
  });
});
