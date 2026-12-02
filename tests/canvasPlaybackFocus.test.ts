import { describe, expect, test } from "bun:test";
import {
  createCanvasPlaybackFocus,
  type DocumentFocusTarget,
  type FocusEventLike,
  type WindowBlurTarget,
} from "@/features/canvas/canvasPlaybackFocus";

type Listener = (event: FocusEventLike) => void;

function addListener(
  listeners: Map<string, Set<Listener>>,
  type: string,
  listener: Listener,
): void {
  const group = listeners.get(type) ?? new Set<Listener>();
  group.add(listener);
  listeners.set(type, group);
}

function removeListener(
  listeners: Map<string, Set<Listener>>,
  type: string,
  listener: Listener,
): void {
  const group = listeners.get(type);
  group?.delete(listener);
  if (group?.size === 0) listeners.delete(type);
}

function emit(listeners: Map<string, Set<Listener>>, event: FocusEventLike): void {
  for (const listener of Array.from(listeners.get(event.type) ?? [])) listener(event);
}

function createFocusTargets(initialHidden = false) {
  let hidden = initialHidden;
  const documentListeners = new Map<string, Set<Listener>>();
  const windowListeners = new Map<string, Set<Listener>>();

  const documentTarget: DocumentFocusTarget = {
    get hidden() {
      return hidden;
    },
    addEventListener(type, listener) {
      addListener(documentListeners, type, listener);
    },
    removeEventListener(type, listener) {
      removeListener(documentListeners, type, listener);
    },
  };
  const windowTarget: WindowBlurTarget = {
    addEventListener(type, listener) {
      addListener(windowListeners, type, listener);
    },
    removeEventListener(type, listener) {
      removeListener(windowListeners, type, listener);
    },
  };

  return {
    documentTarget,
    windowTarget,
    setHidden(value: boolean) {
      hidden = value;
    },
    emitFocus(
      type: "focusin" | "focusout",
      target: EventTarget | null,
      relatedTarget: EventTarget | null = null,
    ) {
      emit(documentListeners, { type, target, relatedTarget });
    },
    emitVisibilityChange() {
      emit(documentListeners, { type: "visibilitychange", target: null });
    },
    emitBlur() {
      emit(windowListeners, { type: "blur", target: null });
    },
    documentListenerCount(type: string) {
      return documentListeners.get(type)?.size ?? 0;
    },
    windowListenerCount(type: string) {
      return windowListeners.get(type)?.size ?? 0;
    },
  };
}

describe("CanvasPlaybackFocus", () => {
  test("reads focusin targets and focusout destinations", () => {
    const targets = createFocusTargets();
    const suspendedTarget = {} as EventTarget;
    const otherTarget = {} as EventTarget;
    const focus = createCanvasPlaybackFocus({
      isSuspendedTarget: (target) => target === suspendedTarget,
    });
    const states: boolean[] = [];
    focus.registerFocusListener((suspended) => {
      states.push(suspended);
    });
    focus.connect(targets);

    targets.emitFocus("focusin", suspendedTarget);
    targets.emitFocus("focusout", suspendedTarget, null);
    targets.emitFocus("focusout", suspendedTarget, otherTarget);
    targets.emitFocus("focusin", otherTarget);

    expect(states).toEqual([true, false, false, false]);
  });

  test("broadcasts to current subscribers without replaying historical focus state", () => {
    const targets = createFocusTargets();
    const focus = createCanvasPlaybackFocus({
      isSuspendedTarget: (target) => target !== null,
    });
    const first: boolean[] = [];
    const second: boolean[] = [];
    const late: boolean[] = [];
    focus.registerFocusListener((suspended) => {
      first.push(suspended);
    });
    focus.registerFocusListener((suspended) => {
      second.push(suspended);
    });
    focus.connect(targets);

    targets.emitFocus("focusin", {} as EventTarget);
    focus.registerFocusListener((suspended) => {
      late.push(suspended);
    });

    expect(first).toEqual([true]);
    expect(second).toEqual([true]);
    expect(late).toEqual([]);

    targets.emitFocus("focusout", null, null);
    expect(first).toEqual([true, false]);
    expect(second).toEqual([true, false]);
    expect(late).toEqual([false]);
  });

  test("uses blur for pause handlers and visibility changes only while hidden", () => {
    const targets = createFocusTargets();
    const focus = createCanvasPlaybackFocus({ isSuspendedTarget: () => true });
    const focusStates: boolean[] = [];
    let pauses = 0;
    focus.registerFocusListener((suspended) => {
      focusStates.push(suspended);
    });
    focus.registerPauseHandler(() => {
      pauses += 1;
    });
    focus.connect(targets);

    targets.setHidden(false);
    targets.emitVisibilityChange();
    expect(pauses).toBe(0);

    targets.setHidden(true);
    targets.emitVisibilityChange();
    targets.emitBlur();
    targets.emitBlur();
    expect(pauses).toBe(3);
    expect(focusStates).toEqual([]);
  });

  test("unregisters duplicate callbacks through unique keys in any order", () => {
    const targets = createFocusTargets();
    const focus = createCanvasPlaybackFocus({ isSuspendedTarget: () => true });
    const focusStates: boolean[] = [];
    let pauses = 0;
    const onFocus = (suspended: boolean): void => {
      focusStates.push(suspended);
    };
    const onPause = (): void => {
      pauses += 1;
    };
    const removeFirstFocus = focus.registerFocusListener(onFocus);
    const removeSecondFocus = focus.registerFocusListener(onFocus);
    const removeFirstPause = focus.registerPauseHandler(onPause);
    const removeSecondPause = focus.registerPauseHandler(onPause);
    focus.connect(targets);

    removeSecondFocus();
    removeSecondPause();
    targets.emitFocus("focusin", {} as EventTarget);
    targets.emitBlur();
    expect(focusStates).toEqual([true]);
    expect(pauses).toBe(1);

    removeFirstFocus();
    removeFirstPause();
    targets.emitFocus("focusout", null, null);
    targets.emitBlur();
    expect(focusStates).toEqual([true]);
    expect(pauses).toBe(1);
  });
});

describe("CanvasPlaybackFocus", () => {

  test("reconnects without clearing subscribers or letting stale disconnects win", () => {
    const firstTargets = createFocusTargets();
    const secondTargets = createFocusTargets();
    const focus = createCanvasPlaybackFocus({
      isSuspendedTarget: (target) => target !== null,
    });
    const states: boolean[] = [];
    focus.registerFocusListener((suspended) => {
      states.push(suspended);
    });

    const disconnectFirst = focus.connect(firstTargets);
    firstTargets.emitFocus("focusin", {} as EventTarget);
    expect(states).toEqual([true]);

    const disconnectSecond = focus.connect(secondTargets);
    expect(firstTargets.documentListenerCount("focusin")).toBe(0);
    expect(firstTargets.documentListenerCount("focusout")).toBe(0);
    expect(firstTargets.documentListenerCount("visibilitychange")).toBe(0);
    expect(firstTargets.windowListenerCount("blur")).toBe(0);
    firstTargets.emitFocus("focusout", null, null);
    expect(states).toEqual([true]);

    secondTargets.emitFocus("focusout", null, null);
    expect(states).toEqual([true, false]);

    disconnectFirst();
    secondTargets.emitFocus("focusin", {} as EventTarget);
    expect(states).toEqual([true, false, true]);

    disconnectSecond();
    expect(secondTargets.documentListenerCount("focusin")).toBe(0);
    expect(secondTargets.documentListenerCount("focusout")).toBe(0);
    expect(secondTargets.documentListenerCount("visibilitychange")).toBe(0);
    expect(secondTargets.windowListenerCount("blur")).toBe(0);

    focus.connect(secondTargets);
    secondTargets.emitFocus("focusout", null, null);
    expect(states).toEqual([true, false, true, false]);
  });

  test("auto-connects when both targets are supplied and dispose stops distribution", () => {
    const targets = createFocusTargets();
    const focus = createCanvasPlaybackFocus({
      isSuspendedTarget: () => true,
      documentTarget: targets.documentTarget,
      windowTarget: targets.windowTarget,
    });
    const states: boolean[] = [];
    let pauses = 0;
    focus.registerFocusListener((suspended) => {
      states.push(suspended);
    });
    focus.registerPauseHandler(() => {
      pauses += 1;
    });

    targets.emitFocus("focusin", {} as EventTarget);
    targets.emitBlur();
    expect(states).toEqual([true]);
    expect(pauses).toBe(1);

    focus.dispose();
    targets.emitFocus("focusin", {} as EventTarget);
    targets.emitBlur();
    focus.registerFocusListener(() => {
      states.push(false);
    });
    focus.registerPauseHandler(() => {
      pauses += 100;
    });
    targets.emitBlur();
    focus.dispose();
    focus.connect(targets);
    targets.emitFocus("focusin", {} as EventTarget);

    expect(states).toEqual([true]);
    expect(pauses).toBe(1);
    expect(targets.documentListenerCount("focusin")).toBe(0);
    expect(targets.documentListenerCount("focusout")).toBe(0);
    expect(targets.documentListenerCount("visibilitychange")).toBe(0);
    expect(targets.windowListenerCount("blur")).toBe(0);
  });
});
