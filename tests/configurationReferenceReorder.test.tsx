import { describe, expect, test } from "bun:test";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import type {
  NodeConfigPatch,
  NodeConfig,
  PlanNodeConfigEditRequest,
} from "@/mygo";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import {
  independentReferenceSlot,
  makeConfig,
  makeEvaluatedConfig,
  makeInputMode,
  makeMediaPreview,
  makeModelSummary,
  makeNode,
  nodeReferenceSlot,
} from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function installMockMygo(call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = { call, on: () => () => {} };
  registerCleanup(async () => {
    await act(async () => flushAllEntityWriters());
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });
}

function makeDockAnchor(nodeID: string, type: "image" | "video" = "video") {
  return {
    nodeID,
    type,
    x: 100,
    y: 100,
    width: 240,
    height: 160,
    right: 340,
    bottom: 260,
    centerX: 220,
    centerY: 180,
  };
}

function renderDock(nodeID: string) {
  return render(
    <SettingsModalProvider>
      <NodeConfiguration
        nodeID={nodeID}
        projectID="project"
        anchor={makeDockAnchor(nodeID, "video")}
        suspended={false}
        failureTask={null}
        enqueue={(work) => work()}
        close={() => {}}
        closeCanvasLayer={() => {}}
      />
    </SettingsModalProvider>,
  );
}

describe("reference slot drag reorder & transitions", () => {
  function mockReducedMotion(initial: boolean) {
    let matches = initial;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const orig = window.matchMedia;
    const list = {
      media: "(prefers-reduced-motion: reduce)",
      get matches() {
        return matches;
      },
      onchange: null,
      addEventListener: (_type: string, fn: (event: MediaQueryListEvent) => void) =>
        listeners.add(fn),
      removeEventListener: (_type: string, fn: (event: MediaQueryListEvent) => void) =>
        listeners.delete(fn),
      addListener: (fn: (event: MediaQueryListEvent) => void) => listeners.add(fn),
      removeListener: (fn: (event: MediaQueryListEvent) => void) => listeners.delete(fn),
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
    window.matchMedia = ((query: string) =>
      query === "(prefers-reduced-motion: reduce)"
        ? list
        : orig.call(window, query)) as typeof window.matchMedia;
    registerCleanup(() => {
      window.matchMedia = orig;
    });
    return {
      setMatches: async (next: boolean) => {
        matches = next;
        const event = new MediaQueryListEvent("change", { matches: next, media: list.media });
        await act(async () => {
          listeners.forEach((fn) => fn(event));
        });
      },
    };
  }

  function spyElementAnimations() {
    const records: Array<{
      el: Element;
      anim: Animation;
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null;
      options: number | KeyframeAnimationOptions | undefined;
      cancels: number;
    }> = [];
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ) {
      const anim = origAnimate.call(this, keyframes, options);
      const entry = { el: this, anim, keyframes, options, cancels: 0 };
      const origCancel = anim.cancel.bind(anim);
      anim.cancel = () => {
        entry.cancels += 1;
        origCancel();
      };
      records.push(entry);
      return anim;
    };
    registerCleanup(() => {
      Element.prototype.animate = origAnimate;
    });
    return records;
  }

  function setupReorderEnv(
    nodeID: string,
    initialConfig: NodeConfig,
    mode: ReturnType<typeof makeInputMode>,
    onUpdate?: (config: NodeConfig, patch: NodeConfigPatch, callIndex: number) => Promise<NodeConfig>,
    hooks?: {
      onGetConfig?: (targetNodeID: string, callIndex: number) => Promise<void>;
      onPlanEdit?: () => Promise<void>;
      onChangeNodeType?: (targetNodeID: string, kind: string) => Promise<void>;
      midTransformX?: (slotNumber: number) => number;
    },
  ) {
    const origRect = Element.prototype.getBoundingClientRect;
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const match = /^reference-slot-(\d+)$/.exec(this.getAttribute("data-testid") ?? "");
      if (match) {
        const slotNumber = Number(match[1]);
        const trMatch = /translate3d\(([^p]+)px,\s*([^p]+)px/.exec(
          this instanceof HTMLElement ? this.style.transform || "" : "",
        );
        const inlineDx = trMatch ? Number.parseFloat(trMatch[1] ?? "0") : 0;
        const extraDx = inlineDx !== 0 && hooks?.midTransformX ? hooks.midTransformX(slotNumber) : inlineDx;
        return new DOMRect((slotNumber - 1) * 63 + extraDx, 100, 54, 70);
      }
      if (this instanceof HTMLElement && this.style.position === "fixed") {
        const left = Number.parseFloat(this.style.left || "0");
        const top = Number.parseFloat(this.style.top || "0");
        const tr = /translate3d\(([^p]+)px,\s*([^p]+)px/.exec(this.style.transform || "");
        const dx = tr ? Number.parseFloat(tr[1] ?? "0") : 0;
        const dy = tr ? Number.parseFloat(tr[2] ?? "0") : 0;
        return new DOMRect(left + dx, top + dy, 54, 70);
      }
      if (this.classList.contains("reference-slot-drag-overlay")) {
        return this.parentElement?.getBoundingClientRect() ?? new DOMRect(0, 100, 54, 70);
      }
      return origRect.call(this);
    };
    // Happy-DOM getComputedStyle 不转换 translate3d 为 matrix，@dnd-kit parseTransform 依赖 matrix 字符串
    window.getComputedStyle = ((elt: Element, pseudoElt?: string | null) => {
      const style = origGetComputedStyle(elt, pseudoElt);
      const tr = elt instanceof HTMLElement ? elt.style.transform : "";
      const match = /^translate3d\(([^p]+)px,\s*([^p]+)px/.exec(tr);
      if (!match) return style;
      return new Proxy(style, {
        get(target, prop) {
          if (prop === "transform") return `matrix(1, 0, 0, 1, ${match[1]}, ${match[2]})`;
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }) as typeof window.getComputedStyle;
    registerCleanup(() => {
      Element.prototype.getBoundingClientRect = origRect;
      window.getComputedStyle = origGetComputedStyle;
    });

    initialConfig = {
      ...initialConfig,
      evaluated: makeEvaluatedConfig({
        ...initialConfig.evaluated,
        provider_name: initialConfig.provider_name,
        model_display_name: "视频模型",
        active_mode: initialConfig.input_mode,
        modes: [mode],
      }),
    };
    let config = structuredClone(initialConfig);
    let updateCalls = 0;
    let planCalls = 0;
    let getConfigCalls = 0;
    const modelSummary = makeModelSummary({
      provider_id: config.provider_id,
      provider_name: config.provider_name,
      model_id: config.model_id,
      display_name: "视频模型",
      node_kind: "video",
    });
    installMockMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]), type: "video" });
      if (method === "Nodes.ChangeNodeType") {
        const target = String(args[0]);
        const nextType = String(args[1]);
        await hooks?.onChangeNodeType?.(target, nextType);
        return makeNode({ id: target, type: nextType });
      }
      if (method === "Nodes.GetNodeConfig") {
        const target = String(args[0]);
        if (target === nodeID) {
          getConfigCalls += 1;
          await hooks?.onGetConfig?.(target, getConfigCalls);
          return structuredClone(config);
        }
        return makeConfig({ prompt: "其他节点", input_mode: mode.id, references: [] });
      }
      if (method === "Generation.ListModels") return [modelSummary];
      if (method === "Nodes.PlanNodeConfigEdit") {
        await hooks?.onPlanEdit?.();
        planCalls += 1;
        const req = args[1] as PlanNodeConfigEditRequest;
        const nextRefs = [...req.config.references];
        const [moved] = nextRefs.splice(req.from_slot_index ?? 0, 1);
        if (moved) nextRefs.splice(req.to_slot_index ?? 0, 0, moved);
        if (config.ordered_image_mode) {
          nextRefs.forEach((slot, idx) => {
            slot.role = ["first_frame", "last_frame"][idx] ?? "reference";
          });
        }
        return { ...structuredClone(req.config), references: nextRefs };
      }
      if (method === "Nodes.UpdateNodeConfig") {
        updateCalls += 1;
        const patch = args[1] as NodeConfigPatch;
        const nextConfig: NodeConfig = {
          ...structuredClone(config),
          revision: config.revision + 1,
          references: patch.references ? structuredClone(patch.references) : config.references,
        };
        config = onUpdate ? await onUpdate(nextConfig, patch, updateCalls) : nextConfig;
        return structuredClone(config);
      }
      return [];
    });
    return { getCalls: () => ({ updateCalls, planCalls }), getConfig: () => config };
  }

  async function pointerDragSlot(
    view: Awaited<ReturnType<typeof render>>,
    fromNum: number,
    toNum: number,
    offset: { x: number; y: number } = { x: 0, y: 0 },
    pointerId = 7,
  ) {
    const sr = view.byTestID(`reference-slot-${fromNum}`).getBoundingClientRect();
    const tr = view.byTestID(`reference-slot-${toNum}`).getBoundingClientRect();
    const [sx, sy, tx, ty] = [
      sr.left + sr.width / 2,
      sr.top + sr.height / 2,
      tr.left + tr.width / 2 + offset.x,
      tr.top + tr.height / 2 + offset.y,
    ];
    const base = {
      bubbles: true,
      cancelable: true,
      pointerId,
      pointerType: "mouse",
      isPrimary: true,
    };
    const src = view.byTestID(`reference-slot-${fromNum}-drag`);
    await act(async () => {
      src.dispatchEvent(
        new PointerEvent("pointerdown", { ...base, button: 0, buttons: 1, clientX: sx, clientY: sy }),
      );
      document.dispatchEvent(
        new PointerEvent("pointermove", { ...base, buttons: 1, clientX: sx + 8, clientY: sy }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      document.dispatchEvent(
        new PointerEvent("pointermove", { ...base, buttons: 1, clientX: tx, clientY: ty }),
      );
    });
    const during = {
      hasOverlay: Boolean(view.queryTestID("reference-slot-drag-overlay")),
      hasLinkedOnOverlay: Boolean(
        view
          .queryTestID("reference-slot-drag-overlay")
          ?.querySelector('[aria-label="画布连线引用"]'),
      ),
      overlayPointerEvents:
        view.queryTestID("reference-slot-drag-overlay")?.parentElement?.style.pointerEvents ?? "",
      removeSuppressed: !view
        .byTestID(`reference-slot-remove-${toNum}`)
        .className.includes("group-hover:opacity-100"),
      overlayCount: document.querySelectorAll(".reference-slot-drag-overlay").length,
      siblingTransition: view.byTestID(`reference-slot-${toNum}`).style.transition,
    };
    await act(async () => {
      document.dispatchEvent(
        new PointerEvent("pointerup", { ...base, button: 0, buttons: 0, clientX: tx, clientY: ty }),
      );
    });
    // @dnd-kit PointerSensor 在 pointerup 后延迟 50ms 才卸载 document 级 click 捕获拦截，
    // 清理阶段等待其释放以免紧随其后的测试文件首次 click 被吞掉
    registerCleanup(async () => {
      await waitFor(
        () => {
          let reached = false;
          const probe = document.createElement("button");
          probe.addEventListener("click", () => {
            reached = true;
          });
          document.body.appendChild(probe);
          try {
            probe.click();
          } finally {
            probe.remove();
          }
          return reached;
        },
        { timeoutMs: 300, intervalMs: 10, label: "dnd-kit document click listener detached" },
      );
    });
    return during;
  }

  const slotAssets = (view: Awaited<ReturnType<typeof render>>, count: number) =>
    Array.from(
      { length: count },
      (_item, idx) => view.byTestID(`reference-slot-${idx + 1}`).dataset.slotAsset,
    );
  const slotCaptions = (view: Awaited<ReturnType<typeof render>>, count: number) =>
    Array.from({ length: count }, (_item, idx) =>
      view.byTestID(`reference-slot-${idx + 1}-caption`).textContent?.trim(),
    );

  test.each([
    {
      label: "omni-reference keeps immediate order and display name captions without bounce under delayed IPC",
      modeID: "omni-reference",
      ordered: false,
      roles: { reference: ["image"] } as Record<string, string[]>,
      initialRoles: ["reference", "reference"] as const,
      expectedCaptions: ["2", "图片 1"],
    },
    {
      label: "first-last-frame recomputes 首帧/尾帧 immediately on drop under delayed IPC",
      modeID: "first-last-frame",
      ordered: true,
      roles: { first_frame: ["image"], last_frame: ["image"] } as Record<string, string[]>,
      initialRoles: ["first_frame", "last_frame"] as const,
      expectedCaptions: ["首帧", "尾帧"],
    },
  ])("$label", async ({ modeID, ordered, roles, initialRoles, expectedCaptions }) => {
    const pendingWrite = Promise.withResolvers<boolean>();
    const nodeID = `node-reorder-${modeID}`;
    const initialConfig = makeConfig({
      prompt: "提示词",
      input_mode: modeID,
      ordered_image_mode: ordered,
      references: [
        nodeReferenceSlot("img-node", "img-1", initialRoles[0], makeMediaPreview({ name: "1.png" })),
        independentReferenceSlot(
          "img-2",
          initialRoles[1],
          makeMediaPreview({ name: "2.png" }),
        ),
      ],
    });
    const slotIDs = initialConfig.references.map((slot) => slot.id);
    expect(slotIDs.every(Boolean)).toBe(true);
    const env = setupReorderEnv(
      nodeID,
      initialConfig,
      makeInputMode({ id: modeID, roles, limits: { image: 4 } }),
      async (nextConfig) => ((await pendingWrite.promise), nextConfig),
    );
    registerCleanup(() => pendingWrite.resolve(false));

    const view = await renderDock(nodeID);
    await waitFor(() => Boolean(view.queryTestID("reference-slot-2")), "slots mounted");
    const during = await pointerDragSlot(view, 1, 2);
    expect({
      hasOverlay: during.hasOverlay,
      hasLinkedOnOverlay: during.hasLinkedOnOverlay,
      overlayPointerEvents: during.overlayPointerEvents,
      removeSuppressed: during.removeSuppressed,
    }).toEqual({
      hasOverlay: true,
      hasLinkedOnOverlay: true,
      overlayPointerEvents: "none",
      removeSuppressed: true,
    });
    expect(slotAssets(view, 2)).toEqual(["img-2", "img-1"]);
    expect(slotCaptions(view, 2)).toEqual(expectedCaptions);
    expect(view.byTestID("reference-slot-2").style.transition).not.toContain("200ms");

    await act(async () => {
      pendingWrite.resolve(true);
      await flushMicrotasks();
    });
    await waitFor(
      () => !view.byTestID<HTMLButtonElement>("configuration-generate").disabled,
      "settled after IPC",
    );
    expect(slotAssets(view, 2)).toEqual(["img-2", "img-1"]);
    expect(slotCaptions(view, 2)).toEqual(expectedCaptions);
    // 重排后的持久化顺序携带后端槽位 id，而不是前端按素材组合重新猜键
    expect(env.getConfig().references.map((slot) => slot.id)).toEqual([slotIDs[1], slotIDs[0]]);
  });

  test("continues displaced sibling FLIP animation from mid-transition position on fast release", async () => {
    mockReducedMotion(false);
    const animations = spyElementAnimations();
    const nodeID = "node-sibling-flip";
    setupReorderEnv(
      nodeID,
      makeConfig({
        prompt: "提示词",
        input_mode: "omni-reference",
        references: [
          independentReferenceSlot("img-1", "reference", makeMediaPreview({ name: "1.png" })),
          independentReferenceSlot("img-2", "reference", makeMediaPreview({ name: "2.png" })),
        ],
      }),
      makeInputMode({ id: "omni-reference", roles: { reference: ["image"] }, limits: { image: 4 } }),
      undefined,
      {
        midTransformX: (slotNumber) => (slotNumber === 2 ? -28 : 0),
      },
    );

    const view = await renderDock(nodeID);
    await waitFor(() => Boolean(view.queryTestID("reference-slot-2")), "slots mounted");
    await pointerDragSlot(view, 1, 2, { x: 0, y: 0 }, 9);

    const siblingAnim = animations.find((entry) => entry.el.classList.contains("reference-slot"));
    expect(siblingAnim).toBeDefined();
    expect(siblingAnim!.keyframes).toEqual([
      { transform: "translate3d(35px, 0, 0)" },
      { transform: "translate3d(0px, 0, 0)" },
    ]);
    expect(siblingAnim!.options).toMatchObject({ duration: 180 });
    expect((siblingAnim!.options as KeyframeAnimationOptions).fill).toBeUndefined();
  });

  test("rolls back on reorder failure and recovers on retry; cancels chained second drag when first fails", async () => {
    let failFirst = true;
    const firstGate = Promise.withResolvers<boolean>();
    const nodeID = "node-reorder-chain";
    const env = setupReorderEnv(
      nodeID,
      makeConfig({
        prompt: "提示词",
        input_mode: "omni-reference",
        references: [
          independentReferenceSlot("img-1", "reference", makeMediaPreview({ name: "1.png" })),
          independentReferenceSlot("img-2", "reference", makeMediaPreview({ name: "2.png" })),
          independentReferenceSlot("img-3", "reference", makeMediaPreview({ name: "3.png" })),
        ],
      }),
      makeInputMode({ id: "omni-reference", roles: { reference: ["image"] }, limits: { image: 4 } }),
      async (nextConfig) => {
        if (failFirst && (await firstGate.promise)) throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        return nextConfig;
      },
    );
    registerCleanup(() => firstGate.resolve(false));

    const view = await renderDock(nodeID);
    await waitFor(() => Boolean(view.queryTestID("reference-slot-3")), "3 slots mounted");
    await pointerDragSlot(view, 1, 2);
    expect(slotAssets(view, 3)).toEqual(["img-2", "img-1", "img-3"]);
    await pointerDragSlot(view, 2, 3);
    expect(slotAssets(view, 3)).toEqual(["img-2", "img-3", "img-1"]);

    await act(async () => {
      firstGate.resolve(true);
      await flushMicrotasks();
    });
    await waitFor(() => Boolean(view.queryTestID("configuration-feedback")), "error shown");
    expect(view.byTestID("configuration-feedback").textContent).toContain("节点配置已更新，请重新提交");
    expect(view.queryTestID("retry-mutation-error")).not.toBeNull();
    expect(env.getCalls()).toEqual({ updateCalls: 1, planCalls: 1 });
    expect(slotAssets(view, 3)).toEqual(["img-1", "img-2", "img-3"]);

    failFirst = false;
    // @dnd-kit PointerSensor 在 pointerup 后保留 50ms 文档级 click 捕获拦截，等待其卸载后再点击重试按钮
    await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
    await click(view.byTestID("retry-mutation-error"));
    await waitFor(() => view.queryTestID("configuration-feedback") === null, "retry clears feedback");
    expect(slotAssets(view, 3)).toEqual(["img-2", "img-1", "img-3"]);
    expect(env.getCalls().updateCalls).toBe(2);
  });

  test("disables DragOverlay and sortable transitions under prefers-reduced-motion while preserving keyboard reorder", async () => {
    mockReducedMotion(true);
    const animations = spyElementAnimations();

    const nodeID = "node-reduced-motion";
    setupReorderEnv(
      nodeID,
      makeConfig({
        prompt: "提示词",
        input_mode: "first-last-frame",
        ordered_image_mode: true,
        references: [
          independentReferenceSlot("img-1", "first_frame", makeMediaPreview({ name: "1.png" })),
          independentReferenceSlot("img-2", "last_frame", makeMediaPreview({ name: "2.png" })),
        ],
      }),
      makeInputMode({
        id: "first-last-frame",
        roles: { first_frame: ["image"], last_frame: ["image"] },
        limits: { image: 2 },
      }),
    );

    const view = await renderDock(nodeID);
    await waitFor(() => Boolean(view.queryTestID("reference-slot-2")), "slots mounted");
    const slot1 = view.byTestID("reference-slot-1-drag");
    await act(async () => slot1.focus());
    await pressKey(slot1, " ", { code: "Space" });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    await pressKey(slot1, "ArrowRight", { code: "ArrowRight" });

    const overlayWrapper = view.byTestID("reference-slot-drag-overlay").parentElement!;
    expect(overlayWrapper.style.transition).toBe("none");
    expect(overlayWrapper.style.pointerEvents).toBe("none");
    expect(view.byTestID("reference-slot-2").style.transition).toBe("");

    await pressKey(slot1, " ", { code: "Space" });
    await waitFor(
      () => slotAssets(view, 2)[0] === "img-2" && !view.queryTestID("reference-slot-drag-overlay"),
      "keyboard reorder finished without drop animation",
    );
    expect(slotCaptions(view, 2)).toEqual(["首帧", "尾帧"]);
    expect(animations.some((entry) => entry.el === overlayWrapper)).toBe(false);
  });

  test.each(["unmount", "switch-node"] as const)(
    "persists reorder on %s while config/plan IPC is still in flight",
    async (action) => {
      const gate = Promise.withResolvers<void>();
      registerCleanup(() => gate.resolve());
      const nodeID = `node-depart-${action}`;
      const env = setupReorderEnv(
        nodeID,
        makeConfig({
          prompt: "提示词",
          input_mode: "omni-reference",
          references: [
            independentReferenceSlot("img-1", "reference", makeMediaPreview({ name: "1.png" })),
            independentReferenceSlot("img-2", "reference", makeMediaPreview({ name: "2.png" })),
          ],
        }),
        makeInputMode({ id: "omni-reference", roles: { reference: ["image"] }, limits: { image: 4 } }),
        undefined,
        {
          onGetConfig: async (_target, callIndex) => {
            if (action === "unmount" && callIndex === 2) await gate.promise;
          },
          onPlanEdit: async () => {
            if (action === "switch-node") await gate.promise;
          },
        },
      );
      const view = await renderDock(nodeID);
      await waitFor(() => Boolean(view.queryTestID("reference-slot-2")), "slots mounted");
      await pointerDragSlot(view, 1, 2);
      if (action === "unmount") {
        await view.unmount();
      } else {
        await view.rerender(
          <SettingsModalProvider>
            <NodeConfiguration
              nodeID="node-other"
              projectID="project"
              anchor={makeDockAnchor("node-other", "video")}
              suspended={false}
              failureTask={null}
              enqueue={(work) => work()}
              close={() => {}}
              closeCanvasLayer={() => {}}
            />
          </SettingsModalProvider>,
        );
      }
      expect(env.getCalls().updateCalls).toBe(0);
      gate.resolve();
      await act(async () => flushAllEntityWriters());
      expect(env.getCalls().updateCalls).toBe(1);
      expect(env.getConfig().references.map((slot) => slot.asset_id)).toEqual(["img-2", "img-1"]);
    },
  );

  test("dynamically disables drop and sortable transitions on matchMedia reduced-motion change", async () => {
    const mq = mockReducedMotion(false);
    const animations = spyElementAnimations();
    const nodeID = "node-dynamic-reduced";
    setupReorderEnv(
      nodeID,
      makeConfig({
        prompt: "提示词",
        input_mode: "omni-reference",
        references: [
          independentReferenceSlot("img-1", "reference", makeMediaPreview({ name: "1.png" })),
          independentReferenceSlot("img-2", "reference", makeMediaPreview({ name: "2.png" })),
        ],
      }),
      makeInputMode({ id: "omni-reference", roles: { reference: ["image"] }, limits: { image: 4 } }),
    );
    const view = await renderDock(nodeID);
    await waitFor(() => Boolean(view.queryTestID("reference-slot-2")), "slots mounted");
    const duringFirst = await pointerDragSlot(view, 1, 2, { x: 18, y: -10 }, 11);
    expect(duringFirst.siblingTransition).toContain("200ms");
    const overlayAnims = () =>
      animations.filter((entry) => (entry.el as HTMLElement).style.position === "fixed");
    expect(overlayAnims()).toHaveLength(1);
    expect(document.querySelectorAll(".reference-slot-drag-overlay")).toHaveLength(1);

    await mq.setMatches(true);
    await waitFor(
      () => !view.queryTestID("reference-slot-drag-overlay"),
      "in-flight drop clone cancelled",
    );
    expect(overlayAnims()[0]!.cancels).toBeGreaterThanOrEqual(1);

    const animCountBeforeSecond = animations.length;
    const slot1 = view.byTestID("reference-slot-1-drag");
    await act(async () => slot1.focus());
    await pressKey(slot1, " ", { code: "Space" });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    await pressKey(slot1, "ArrowRight", { code: "ArrowRight" });
    expect(view.byTestID("reference-slot-drag-overlay").parentElement!.style.transition).toBe(
      "none",
    );
    expect(view.byTestID("reference-slot-2").style.transition).toBe("");
    await pressKey(slot1, " ", { code: "Space" });
    await waitFor(() => slotAssets(view, 2)[0] === "img-1", "keyboard reorder settled");
    expect(animations).toHaveLength(animCountBeforeSecond);
  });

  test("cancels previous drop clone when starting a second drag mid-drop without double overlay", async () => {
    mockReducedMotion(false);
    const animations = spyElementAnimations();
    const nodeID = "node-interrupt-drop";
    setupReorderEnv(
      nodeID,
      makeConfig({
        prompt: "提示词",
        input_mode: "omni-reference",
        references: [
          independentReferenceSlot("img-1", "reference", makeMediaPreview({ name: "1.png" })),
          independentReferenceSlot("img-2", "reference", makeMediaPreview({ name: "2.png" })),
        ],
      }),
      makeInputMode({ id: "omni-reference", roles: { reference: ["image"] }, limits: { image: 4 } }),
    );
    const view = await renderDock(nodeID);
    await waitFor(() => Boolean(view.queryTestID("reference-slot-2")), "slots mounted");
    await pointerDragSlot(view, 1, 2, { x: 18, y: -10 }, 13);
    const overlayAnims = () =>
      animations.filter((entry) => (entry.el as HTMLElement).style.position === "fixed");
    expect(overlayAnims()).toHaveLength(1);
    expect(document.querySelectorAll(".reference-slot-drag-overlay")).toHaveLength(1);

    const duringSecond = await pointerDragSlot(view, 2, 1, { x: -18, y: 10 }, 14);
    expect(overlayAnims()[0]!.cancels).toBeGreaterThanOrEqual(1);
    expect(duringSecond.overlayCount).toBe(1);
    expect(overlayAnims()).toHaveLength(2);
    expect(document.querySelectorAll(".reference-slot-drag-overlay")).toHaveLength(1);

    await act(async () => {
      overlayAnims()[1]!.anim.finish();
      await flushMicrotasks();
    });
    await waitFor(() => !view.queryTestID("reference-slot-drag-overlay"), "second drop settled");
    expect(slotAssets(view, 2)).toEqual(["img-1", "img-2"]);
  });

  test("aborts queued reorder when node type change resolves after panel unmounts", async () => {
    const typeGate = Promise.withResolvers<void>();
    registerCleanup(() => typeGate.resolve());
    const nodeID = "node-type-switch-unmount";
    const env = setupReorderEnv(
      nodeID,
      makeConfig({
        prompt: "提示词",
        input_mode: "omni-reference",
        references: [
          nodeReferenceSlot("upstream-1", "img-1", "reference", makeMediaPreview({ name: "1.png" })),
          nodeReferenceSlot("upstream-2", "img-2", "reference", makeMediaPreview({ name: "2.png" })),
        ],
      }),
      makeInputMode({ id: "omni-reference", roles: { reference: ["image"] }, limits: { image: 4 } }),
      undefined,
      {
        onChangeNodeType: async () => {
          await typeGate.promise;
        },
      },
    );
    const view = await renderDock(nodeID);
    await waitFor(() => Boolean(view.queryTestID("reference-slot-2")), "slots mounted");

    const typeTrigger = view.container.querySelector<HTMLButtonElement>('[aria-label="节点类型"]')!;
    await act(async () => {
      typeTrigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      typeTrigger.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    });
    await waitFor(
      () =>
        [...document.querySelectorAll('[role="option"]')].some(
          (el) => el.textContent?.trim() === "图片",
        ),
      "image type option rendered",
    );
    const imageOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (el) => el.textContent?.trim() === "图片",
    )!;
    await act(async () => {
      imageOption.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }),
      );
      imageOption.click();
    });

    // 在类型切换 IPC 返回前触发重排并关闭面板，类型切换完成后应中止该排队重排
    await pointerDragSlot(view, 1, 2, { x: 0, y: 0 }, 15);
    await view.unmount();

    typeGate.resolve();
    await act(async () => flushAllEntityWriters());
    expect(env.getCalls().updateCalls).toBe(0);
    expect(env.getConfig().references.map((slot) => slot.asset_id)).toEqual(["img-1", "img-2"]);
  });
});
