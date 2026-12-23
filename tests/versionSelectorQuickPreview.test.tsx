import { act } from "react";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  buildInlineStackSnapshot,
  type MeasuredStripGeometry,
} from "@/features/canvas/nodes/InlineVersionTransition";
import { VersionSelector } from "@/features/canvas/nodes/VersionSelector";
import { createStore } from "zustand/vanilla";
import { VersionSelectorContext, type ExpandedVersionStoreState } from "@/features/canvas/contexts";
import { Nodes, type NodeVersion } from "@/mygo";
import { click, flushMicrotasks, render, type RenderedView } from "./helpers/dom";
import { makeMediaPreview, makeVersion } from "./helpers/factories";

let activeSpy: ReturnType<typeof spyOn<typeof Nodes, "listNodeVersions">> | undefined;
let restoreClock: (() => void) | undefined;
afterEach(() => {
  restoreClock?.();
  restoreClock = undefined;
  activeSpy?.mockRestore();
  activeSpy = undefined;
});

function installPointerClock() {
  const [realSet, realClear] = [window.setTimeout, window.clearTimeout];
  const pending = new Map<number, { dueAt: number; callback: () => void }>();
  let [now, nextID] = [0, 100_000];
  window.setTimeout = ((fn: TimerHandler, ms = 0, ...args: unknown[]) => {
    if (typeof fn !== "function" || ms < 200) return realSet(fn, ms, ...args);
    const id = nextID++;
    pending.set(id, {
      dueAt: now + ms,
      callback: () => (fn as (...params: unknown[]) => void)(...args),
    });
    return id;
  }) as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) =>
    id !== undefined && pending.delete(id)
      ? undefined
      : realClear(id)) as typeof window.clearTimeout;
  restoreClock = () => {
    pending.clear();
    window.setTimeout = realSet;
    window.clearTimeout = realClear;
  };
  return {
    advance: async (ms: number) => {
      now += ms;
      await act(async () => {
        for (const [id, entry] of [...pending.entries()].sort(
          (lhs, rhs) => lhs[1].dueAt - rhs[1].dueAt,
        )) {
          if (entry.dueAt <= now && pending.delete(id)) entry.callback();
        }
        await Promise.resolve();
      });
      await flushMicrotasks(1);
    },
  };
}

const audio = makeMediaPreview({
  duration_ms: 12_000,
  name: "版本音频",
  mime_type: "audio/mpeg",
  media_url: "/version-2.mp3",
  width: 0,
  height: 0,
});
const ver = (id: string, num: number) =>
  makeVersion({ id, version_number: num, created_at: num, media: num === 2 ? audio : undefined });

interface Props {
  initialVersions: NodeVersion[];
  selectedVersionID: string;
  versionCount?: number;
  kind?: "image" | "video" | "audio";
  placement?: "inline" | "audio";
  taskLocked?: boolean;
  onPublish?: (versions: NodeVersion[]) => void;
  onSwitch?: (id: string) => Promise<void>;
  onOpenViewer?: (id: string) => void;
}
const okApply = async () => ({ status: "applied" as const, message: "" });
function makeHarness(props: Props) {
  const expandedStore = createStore<ExpandedVersionStoreState>(() => ({ expandedNodeID: null }));
  const setExpandedNodeID = (next: string | null) => {
    if (expandedStore.getState().expandedNodeID !== next) {
      expandedStore.setState({ expandedNodeID: next });
    }
  };
  const node = (cur: Props) => (
    <VersionSelectorContext
      value={{
        expandedStore,
        setExpandedNodeID,
        onRequestSwitchVersion: async (_n, target) => (
          await cur.onSwitch?.(target.id),
          { apply: null }
        ),
        onPreviewVersionConfig: async () => ({ basis: { revision: 0, wire_signature: "[]" }, preview: null }),
        onApplyVersionConfig: okApply,
        onRetryVersionConfig: okApply,
        onRetryVersionCanvasReload: okApply,
        onBranchVersion: async () => ({ status: "failed", message: "" }),
        onStartVersionDrag: () => {},
        onDeleteVersion: async () => ({ remaining: cur.initialVersions, collapsed: false }),
        onOpenVersionViewer: (_n, id) => cur.onOpenViewer?.(id),
        onAudioDrawerResize: () => {},
        onVersionListChange: (_n, next) => cur.onPublish?.(next),
      }}
    >
      <VersionSelector
        nodeID="node"
        kind={cur.kind ?? "image"}
        versionCount={cur.versionCount ?? cur.initialVersions.length}
        selectedVersionID={cur.selectedVersionID}
        taskLocked={cur.taskLocked ?? false}
        placement={cur.placement ?? "inline"}
      />
      <button type="button" data-testid="collapse-versions" onClick={() => setExpandedNodeID(null)}>
        收起版本
      </button>
    </VersionSelectorContext>
  );
  return { first: node(props), render: node };
}

async function mount(props: Props) {
  activeSpy?.mockRestore();
  activeSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue(props.initialVersions);
  const harness = makeHarness(props);
  const view = await render(harness.first);
  await click(view.byTestID("version-trigger-node"));
  await flushMicrotasks(1);
  return { view, rerender: (next: Props) => view.rerender(harness.render(next)) };
}

const sendMouse = async (el: HTMLElement, events: Array<[string, MouseEventInit]>) => {
  await act(
    async () =>
      void events.forEach(([type, init]) =>
        el.dispatchEvent(
          new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }),
        ),
      ),
  );
  await flushMicrotasks(1);
};
const clickOne = (el: HTMLElement) => sendMouse(el, [["click", { detail: 1 }]]);
const thumbOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[data-version-id="v2"] .version-thumbnail-select')!;
const hasSw = (view: RenderedView, shown = true) =>
  shown
    ? expect(view.queryTestID("version-switch-dialog")).not.toBeNull()
    : expect(view.queryTestID("version-switch-dialog")).toBeNull();

describe("version selector pointer preview, menu, and shared list", () => {
  test("defers pointer single click beyond 300ms, lets double click open viewer, and keeps keyboard immediate", async () => {
    const clock = installPointerClock();
    const [switched, previewed]: [string[], string[]] = [[], []];
    const { view } = await mount({
      initialVersions: [ver("v1", 1), ver("v2", 2), ver("v3", 3)],
      selectedVersionID: "v3",
      onSwitch: async (id) => void switched.push(id),
      onOpenViewer: (id) => previewed.push(id),
    });
    const thumb = thumbOf(view.container);
    await clickOne(thumb);
    hasSw(view, false);
    await clock.advance(300);
    hasSw(view, false);
    await sendMouse(thumb, [
      ["click", { detail: 2 }],
      ["dblclick", { detail: 2 }],
    ]);
    expect(previewed).toEqual(["v2"]);
    await clock.advance(650);
    hasSw(view, false);
    expect(switched).toEqual([]);

    await clickOne(thumb);
    await clock.advance(650);
    hasSw(view);
    await click(view.byTestID("version-switch-cancel"));
    expect(switched).toEqual([]);
    await view.unmount();

    const { view: keyView } = await mount({
      initialVersions: [ver("v1", 1), ver("v2", 2)],
      selectedVersionID: "v1",
    });
    await click(thumbOf(keyView.container));
    await flushMicrotasks(1);
    hasSw(keyView);
  });

  test("cancels pending pointer switch on collapse or task lock, but not on unrelated keys", async () => {
    const clock = installPointerClock();
    const baseProps: Props = {
      initialVersions: [ver("v1", 1), ver("v2", 2)],
      selectedVersionID: "v1",
    };
    const run = async (
      action: (mounted: Awaited<ReturnType<typeof mount>>) => Promise<void>,
      shown: boolean,
    ) => {
      const mounted = await mount(baseProps);
      await clickOne(thumbOf(mounted.view.container));
      await action(mounted);
      await clock.advance(650);
      hasSw(mounted.view, shown);
      await mounted.view.unmount();
    };
    await run(async ({ view }) => click(view.byTestID("collapse-versions")), false);
    await run(async ({ rerender }) => rerender({ ...baseProps, taskLocked: true }), false);
    await run(async ({ view }) => click(view.byTestID("version-delete-v2")), false);
    await run(async ({ view }) => click(view.byTestID("version-apply-v2")), false);
    await run(
      async ({ view }) =>
        void (await act(
          async () =>
            void thumbOf(view.container)
              .closest('[data-version-id="v2"]')!
              .dispatchEvent(
                new KeyboardEvent("keydown", {
                  key: "ArrowRight",
                  bubbles: true,
                  cancelable: true,
                }),
              ),
        )),
      true,
    );
    await run(
      async ({ view }) =>
        void (await act(
          async () =>
            void thumbOf(view.container)
              .closest('[data-version-id="v2"]')!
              .dispatchEvent(
                new KeyboardEvent("keydown", {
                  key: "F10",
                  shiftKey: true,
                  bubbles: true,
                  cancelable: true,
                }),
              ),
        )),
      false,
    );
  });

  test("previews context-menu item while locked, isolates audio audition, and republishes completed list", async () => {
    const clock = installPointerClock();
    const versions = [ver("v1", 1), ver("v2", 2)];
    const previewed: string[] = [];
    const { view: viewL } = await mount({
      initialVersions: versions,
      selectedVersionID: "v2",
      taskLocked: true,
      onOpenViewer: (id) => previewed.push(id),
    });
    await sendMouse(viewL.container.querySelector<HTMLElement>('[data-version-id="v2"]')!, [
      ["contextmenu", { clientX: 20, clientY: 24 }],
    ]);
    const items = [
      ...viewL
        .byTestID("version-context-menu")
        .querySelectorAll<HTMLElement>('[role="menuitem"], [role="separator"]'),
    ].map((el) => (el.getAttribute("role") === "separator" ? "separator" : el.dataset.testid));
    expect(items).toEqual([
      "version-context-preview",
      "separator",
      "version-context-switch",
      "version-context-apply",
      "version-context-branch",
      "separator",
      "version-context-delete",
    ]);
    expect(viewL.byTestID("version-context-preview").getAttribute("aria-disabled")).not.toBe(
      "true",
    );
    expect(viewL.byTestID("version-context-branch").getAttribute("aria-disabled")).not.toBe(
      "true",
    );
    await click(viewL.byTestID("version-context-preview"));
    expect(previewed).toEqual(["v2"]);
    await viewL.unmount();

    previewed.length = 0;
    const { view: viewA } = await mount({
      initialVersions: versions,
      selectedVersionID: "v2",
      kind: "audio",
      placement: "audio",
      onOpenViewer: (id) => previewed.push(id),
    });
    await clickOne(viewA.byTestID("version-audio-play-v1"));
    await clock.advance(650);
    hasSw(viewA, false);
    expect(previewed).toEqual([]);
    await viewA.unmount();

    const published: NodeVersion[][] = [];
    const listProps: Props = {
      initialVersions: versions,
      selectedVersionID: "v2",
      onPublish: (next) => published.push(next),
    };
    const { rerender } = await mount(listProps);
    expect(activeSpy).toHaveBeenCalledTimes(1);
    expect(published.map((items) => items.map((item) => item.id))).toEqual([["v1", "v2"]]);
    activeSpy!.mockResolvedValue([...versions, ver("v3", 3)]);
    await rerender({ ...listProps, selectedVersionID: "v3", versionCount: 3 });
    await flushMicrotasks(1);
    expect(activeSpy).toHaveBeenCalledTimes(2);
    expect(published.map((items) => items.map((item) => item.id))).toEqual([
      ["v1", "v2"],
      ["v1", "v2", "v3"],
    ]);
  });

  test("computes zoom-invariant stack-to-strip card geometry across 3 and 5 scrolled versions", () => {
    const makeGeom = (versions: NodeVersion[], scrollLeft = 0): MeasuredStripGeometry => {
      const contentWidth = versions.length * 44 + Math.max(0, versions.length - 1) * 5;
      const clientWidth = Math.min(contentWidth, 184);
      return { stripWidth: clientWidth + 24, scrollLeft, clientWidth };
    };

    const three = [ver("v1", 1), ver("v2", 2), ver("v3", 3)];
    const snap3 = buildInlineStackSnapshot(three, "v3", makeGeom(three), true)!;
    expect(snap3.hasOverflow).toBe(false);
    expect(snap3.cards).toHaveLength(3);
    expect(snap3.cards[0]).toMatchObject({
      stackX: -10,
      stackY: -4,
      stripX: -120,
      inStack: true,
      stripOpacity: 1,
    });
    expect(snap3.cards[2]).toMatchObject({
      stackX: 0,
      stackY: 0,
      stripX: -22,
      selected: true,
    });
    expect(snap3.cards[0]!.delaySec).toBe(0);
    expect(snap3.cards[0]!.delaySec).toBeLessThan(snap3.cards[2]!.delaySec);
    expect(snap3.collapsedShellWidth).toBe(54);

    const five = [ver("v1", 1), ver("v2", 2), ver("v3", 3), ver("v4", 4), ver("v5", 5)];
    const snap5 = buildInlineStackSnapshot(five, "v5", makeGeom(five, 56))!;
    expect(snap5.hasOverflow).toBe(true);
    expect(snap5.cards.map((card) => card.version.id)).toEqual(["v2", "v3", "v4", "v5"]);
    expect(snap5.cards[0]!.inStack).toBe(false);
    expect(snap5.cards[0]!.stripOpacity).toBe(1);
    expect(snap5.collapsedClipLeft).toBeGreaterThan(2);
  });

  test("renders collapsed stack cards and collapse/expand transitions without border-canvas while preserving shadows and rims", async () => {
    const versions = [ver("v1", 1), ver("v2", 2)];
    activeSpy?.mockRestore();
    activeSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const harness = makeHarness({ initialVersions: versions, selectedVersionID: "v1" });
    const view = await render(harness.first);
    const trigger = view.byTestID("version-trigger-node");

    const assertBorderlessCard = (frame: HTMLElement) => {
      expect(frame.classList.contains("border-canvas")).toBe(false);
      expect(frame.classList.contains("border")).toBe(false);
      expect(frame.classList.contains("shadow-card-sm")).toBe(true);
      expect(frame.classList.contains("rounded-xs")).toBe(true);
      expect(frame.classList.contains("overflow-hidden")).toBe(true);
    };

    const placeholders = trigger.querySelectorAll<HTMLElement>(":scope > span.version-stack-card");
    expect(placeholders).toHaveLength(2);
    placeholders.forEach(assertBorderlessCard);

    await act(async () => {
      trigger.focus();
    });
    await flushMicrotasks(2);
    const stackCards = trigger.querySelectorAll<HTMLElement>(":scope > span.version-stack-card");
    expect(stackCards).toHaveLength(2);
    stackCards.forEach(assertBorderlessCard);

    await click(trigger);
    await flushMicrotasks(1);
    const strip = view.byTestID("version-strip-node");
    const scroll = strip.querySelector<HTMLElement>(".version-strip-scroll")!;
    Object.defineProperty(strip, "offsetWidth", { configurable: true, value: 160 });
    Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 136 });
    expect(view.container.querySelector('[data-version-id="v2"] .shadow-rim-subtle')).not.toBeNull();
    expect(view.container.querySelector('[data-version-id="v1"] .bg-ink-primary svg')).not.toBeNull();

    const assertStage = (direction: "collapse" | "expand") => {
      const stage = view.container.querySelector<HTMLElement>(".version-transition-stage");
      expect(stage).not.toBeNull();
      expect(stage!.dataset.transitionDirection).toBe(direction);
      expect(stage!.querySelectorAll(".border-canvas")).toHaveLength(0);
      const cards = Array.from(stage!.querySelectorAll<HTMLElement>(".origin-bottom-right"));
      expect(cards).toHaveLength(2);
      for (const card of cards) {
        const shadow = card.querySelector<HTMLElement>(":scope > span.shadow-card-sm");
        expect(shadow).not.toBeNull();
        expect(shadow!.classList.contains("rounded-xs")).toBe(true);
      }
      const selectedCard = cards.find((card) => card.textContent?.includes("V1"))!;
      const unselectedCard = cards.find((card) => card.textContent?.includes("V2"))!;
      expect(selectedCard.querySelector(".border-ink-primary .bg-ink-primary svg")).not.toBeNull();
      expect(selectedCard.querySelector(".shadow-rim-subtle")).toBeNull();
      expect(unselectedCard.querySelector(".shadow-rim-subtle")).not.toBeNull();
      expect(unselectedCard.querySelector(".border-ink-primary")).toBeNull();
    };

    await click(view.byTestID("version-collapse-node"));
    await flushMicrotasks(1);
    assertStage("collapse");
    await click(view.byTestID("version-trigger-node"));
    await flushMicrotasks(1);
    assertStage("expand");
  });
});
