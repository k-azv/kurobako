import { describe, expect, test } from "bun:test";
import { CanvasPlaybackCoordinator } from "@/features/canvas/canvasPlaybackCoordinator";
import {
  createCanvasPlaybackFocus,
  type FocusEventLike,
} from "@/features/canvas/canvasPlaybackFocus";

type Listener = (event: FocusEventLike) => void;
function makeTargets() {
  let hidden = false;
  const [doc, win] = [new Map<string, Set<Listener>>(), new Map<string, Set<Listener>>()];
  const add = (map: Map<string, Set<Listener>>, type: string, fn: Listener) =>
    map.set(type, (map.get(type) ?? new Set()).add(fn));
  const del = (map: Map<string, Set<Listener>>, type: string, fn: Listener) => {
    const grp = map.get(type);
    grp?.delete(fn);
    if (grp?.size === 0) map.delete(type);
  };
  const emit = (map: Map<string, Set<Listener>>, ev: FocusEventLike) =>
    [...(map.get(ev.type) ?? [])].forEach((fn) => fn(ev));
  return {
    documentTarget: {
      get hidden() {
        return hidden;
      },
      addEventListener: (tp: string, fn: Listener) => add(doc, tp, fn),
      removeEventListener: (tp: string, fn: Listener) => del(doc, tp, fn),
    },
    windowTarget: {
      addEventListener: (tp: string, fn: Listener) => add(win, tp, fn),
      removeEventListener: (tp: string, fn: Listener) => del(win, tp, fn),
    },
    setHidden: (val: boolean) => {
      hidden = val;
    },
    emitFocus: (
      type: "focusin" | "focusout",
      target: EventTarget | null,
      relatedTarget: EventTarget | null = null,
    ) => emit(doc, { type, target, relatedTarget }),
    emitVis: () => emit(doc, { type: "visibilitychange", target: null }),
    emitBlur: () => emit(win, { type: "blur", target: null }),
    docCount: (type: string) => doc.get(type)?.size ?? 0,
    winCount: (type: string) => win.get(type)?.size ?? 0,
  };
}

describe("CanvasPlaybackCoordinator", () => {
  test("publishes requests, isolates coordinators, and arbitrates stale/audio version tracks", () => {
    const coord1 = new CanvasPlaybackCoordinator();
    const published: Array<string | null> = [];
    const unsubscribe = coord1.subscribe(() => published.push(coord1.getPlayingID()));
    const { startPlayback, reportPlayback, finishPlayback, getPlayingID } = coord1;

    startPlayback("node-a");
    reportPlayback("node-a");
    startPlayback("node-a");
    finishPlayback("node-b");
    expect(getPlayingID()).toBe("node-a");
    expect(published).toEqual(["node-a"]);

    finishPlayback("node-a");
    finishPlayback("node-a");
    unsubscribe();
    startPlayback("node-b");
    expect(published).toEqual(["node-a", null]);

    const coord2 = new CanvasPlaybackCoordinator();
    coord2.startPlayback("node-c");
    finishPlayback("node-b");
    expect(getPlayingID()).toBeNull();
    expect(coord2.getPlayingID()).toBe("node-c");

    const events: Array<string | null> = [];
    coord1.subscribe(() => events.push(getPlayingID()));
    startPlayback("node-a");
    startPlayback("node-b");
    reportPlayback("node-a");
    finishPlayback("node-a");
    expect(getPlayingID()).toBe("node-b");
    finishPlayback("node-b");
    reportPlayback("node-b");
    expect(getPlayingID()).toBeNull();
    expect(events).toEqual(["node-a", "node-b", null]);

    const [nodeID, versionID] = ["node-audio", "node-audio:version:v1"];
    startPlayback(nodeID);
    startPlayback(versionID);
    expect(getPlayingID()).toBe(versionID);
    finishPlayback(versionID);
    expect(getPlayingID()).toBeNull();
    startPlayback(nodeID);
    finishPlayback(versionID);
    expect(getPlayingID()).toBe(nodeID);
    startPlayback(versionID);
    finishPlayback(nodeID);
    expect(getPlayingID()).toBe(versionID);
  });
});

describe("CanvasPlaybackFocus", () => {
  test("broadcasts focus transitions, gates pause on blur/hidden, reconnects, and disposes", () => {
    const targets = makeTargets();
    const [suspended, other] = [{} as EventTarget, {} as EventTarget];
    const focus = createCanvasPlaybackFocus({
      isSuspendedTarget: (target) => target === suspended,
    });
    const [first, late]: [boolean[], boolean[]] = [[], []];
    let pauses = 0;
    focus.registerFocusListener((val) => first.push(val));
    focus.registerPauseHandler(() => {
      pauses += 1;
    });
    focus.connect(targets);

    targets.emitFocus("focusin", suspended);
    focus.registerFocusListener((val) => late.push(val));
    expect(first).toEqual([true]);
    expect(late).toEqual([]);
    targets.emitFocus("focusout", suspended, null);
    targets.emitFocus("focusout", suspended, other);
    targets.emitFocus("focusin", other);
    expect(first).toEqual([true, false, false, false]);
    expect(late).toEqual([false, false, false]);

    targets.setHidden(false);
    targets.emitVis();
    expect(pauses).toBe(0);
    targets.setHidden(true);
    targets.emitVis();
    targets.emitBlur();
    targets.emitBlur();
    expect(pauses).toBe(3);

    const [t1, t2] = [makeTargets(), makeTargets()];
    const autoFocus = createCanvasPlaybackFocus({
      isSuspendedTarget: (target) => target !== null,
      documentTarget: t1.documentTarget,
      windowTarget: t1.windowTarget,
    });
    const states: boolean[] = [];
    let autoPauses = 0;
    const onFocus = (val: boolean) => states.push(val);
    const onPause = () => {
      autoPauses += 1;
    };
    const [rmFocusA, rmFocusB, rmPauseA, rmPauseB] = [
      autoFocus.registerFocusListener(onFocus),
      autoFocus.registerFocusListener(onFocus),
      autoFocus.registerPauseHandler(onPause),
      autoFocus.registerPauseHandler(onPause),
    ];
    rmFocusB();
    rmPauseB();
    t1.emitFocus("focusin", {} as EventTarget);
    t1.emitBlur();
    expect(states).toEqual([true]);
    expect(autoPauses).toBe(1);

    const disconnectSecond = autoFocus.connect(t2);
    expect([t1.docCount("focusin"), t1.winCount("blur")]).toEqual([0, 0]);
    t1.emitFocus("focusout", null, null);
    t2.emitFocus("focusout", null, null);
    expect(states).toEqual([true, false]);
    disconnectSecond();
    expect(t2.docCount("focusin")).toBe(0);

    rmFocusA();
    rmPauseA();
    autoFocus.dispose();
    autoFocus.connect(t2);
    autoFocus.registerFocusListener(() => states.push(true));
    t2.emitFocus("focusin", {} as EventTarget);
    t2.emitBlur();
    expect(states).toEqual([true, false]);
    expect(autoPauses).toBe(1);
    expect(t2.docCount("focusin")).toBe(0);
  });
});
