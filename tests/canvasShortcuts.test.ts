import { describe, expect, test } from "bun:test";
import {
  decideCanvasBubbleShortcut,
  decideCanvasCaptureShortcut,
  type CanvasBubbleShortcutDecision,
  type CanvasBubbleShortcutFacts,
  type CanvasCaptureShortcutDecision,
  type CanvasCaptureShortcutFacts,
  type CanvasShortcutKeyEvent,
} from "@/features/canvas/canvasShortcuts";

type KeyOv = Partial<CanvasShortcutKeyEvent>;
const keyEvt = (ov: KeyOv = {}): CanvasShortcutKeyEvent => ({
  key: "",
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  defaultPrevented: false,
  ...ov,
});
const capFacts = (ov: Partial<CanvasCaptureShortcutFacts> = {}): CanvasCaptureShortcutFacts => ({
  keyEvent: keyEvt(),
  hasBlockingOverlay: false,
  insideBlockingOverlayTextEntry: false,
  hasOpenEscapeLayer: false,
  insideConfigurationDock: false,
  insideNodeNameEditor: false,
  hasCanvasLayer: false,
  ...ov,
});
const bubFacts = (ov: Partial<CanvasBubbleShortcutFacts> = {}): CanvasBubbleShortcutFacts => ({
  keyEvent: keyEvt(),
  hasBlockingOverlay: false,
  insideBlockingOverlayTextEntry: false,
  isTextEntryTarget: false,
  insideConfigurationDock: false,
  hasSelection: false,
  ...ov,
});

const delegate = { kind: "delegate_to_editor" } as const;
const block = { kind: "block_penetration" } as const;
const closeLayer = { kind: "execute_canvas_action", action: "close_canvas_layer" } as const;
const undoAct = { kind: "execute_canvas_action", action: "undo" } as const;
const deleteAct = { kind: "execute_canvas_action", action: "delete_selection" } as const;

describe("decideCanvasCaptureShortcut & decideCanvasBubbleShortcut", () => {
  test("isolates overlay undo/redo and skips lazy overlay/escape/selection facts on ordinary keys", () => {
    const keys: KeyOv[] = [
      { key: "z", ctrlKey: true },
      { key: "Z", metaKey: true },
      { key: "z", ctrlKey: true, shiftKey: true },
      { key: "Z", metaKey: true, shiftKey: true },
      { key: "y", ctrlKey: true },
      { key: "Y", metaKey: true },
    ];
    for (const evt of keys) {
      const keyEvent = keyEvt(evt);
      expect(
        decideCanvasCaptureShortcut(
          capFacts({ keyEvent, hasBlockingOverlay: true, insideBlockingOverlayTextEntry: true }),
        ),
      ).toEqual(delegate);
      expect(decideCanvasCaptureShortcut(capFacts({ keyEvent, hasBlockingOverlay: true }))).toEqual(
        block,
      );
      expect(decideCanvasBubbleShortcut(bubFacts({ keyEvent, hasBlockingOverlay: true }))).toEqual(
        block,
      );
      expect(
        decideCanvasBubbleShortcut(
          bubFacts({
            keyEvent,
            hasBlockingOverlay: true,
            insideBlockingOverlayTextEntry: true,
            isTextEntryTarget: true,
          }),
        ),
      ).toEqual(delegate);
    }
    expect(
      decideCanvasCaptureShortcut(capFacts({ keyEvent: keyEvt({ key: "z", ctrlKey: true }) })),
    ).toEqual(delegate);

    let lazyReads = 0;
    const read = () => ((lazyReads += 1), true);
    expect(
      decideCanvasCaptureShortcut(
        capFacts({
          keyEvent: keyEvt({ key: "a" }),
          hasBlockingOverlay: read,
          hasOpenEscapeLayer: read,
        }),
      ),
    ).toEqual(delegate);
    expect(
      decideCanvasBubbleShortcut(
        bubFacts({ keyEvent: keyEvt({ key: "a" }), hasBlockingOverlay: read, hasSelection: read }),
      ),
    ).toEqual(delegate);
    expect(lazyReads).toBe(0);
  });

  test.each<[string, KeyOv, Partial<CanvasCaptureShortcutFacts>, CanvasCaptureShortcutDecision]>([
    ["default-prevented editor", { defaultPrevented: true }, {}, delegate],
    ["open escape layer", {}, { hasBlockingOverlay: true, hasOpenEscapeLayer: true }, delegate],
    ["configuration dock", {}, { insideConfigurationDock: true, hasCanvasLayer: true }, delegate],
    ["node name editor", {}, { insideNodeNameEditor: true, hasCanvasLayer: true }, delegate],
    ["no canvas layer", {}, {}, delegate],
    ["unowned canvas layer", {}, { hasBlockingOverlay: true, hasCanvasLayer: true }, closeLayer],
  ])("Capture Escape (%s)", (_label, evt, facts, expected) =>
    expect(
      decideCanvasCaptureShortcut(
        capFacts({ keyEvent: keyEvt({ key: "Escape", ...evt }), ...facts }),
      ),
    ).toEqual(expected),
  );

  test.each<[string, KeyOv, Partial<CanvasBubbleShortcutFacts>, CanvasBubbleShortcutDecision]>([
    ["default prevented", { key: "z", ctrlKey: true, defaultPrevented: true }, {}, delegate],
    ["blocking overlay ordinary key", { key: "a" }, { hasBlockingOverlay: true }, delegate],
    ["text entry target", { key: "z", ctrlKey: true }, { isTextEntryTarget: true }, delegate],
    [
      "configuration dock",
      { key: "z", ctrlKey: true },
      { insideConfigurationDock: true },
      delegate,
    ],
    ["Ctrl+Z undo", { key: "z", ctrlKey: true }, {}, undoAct],
    ["Cmd+Z undo", { key: "Z", metaKey: true }, {}, undoAct],
    ["Ctrl+Shift+Z", { key: "z", ctrlKey: true, shiftKey: true }, {}, delegate],
    ["Ctrl+Alt+Z", { key: "z", ctrlKey: true, altKey: true }, {}, delegate],
    ["Ctrl+Y", { key: "y", ctrlKey: true }, {}, delegate],
    ["Cmd+Y", { key: "y", metaKey: true }, {}, delegate],
    ["Delete with selection", { key: "Delete" }, { hasSelection: true }, deleteAct],
    ["Backspace with selection", { key: "Backspace" }, { hasSelection: true }, deleteAct],
    ["Delete without selection", { key: "Delete" }, {}, delegate],
    ["Backspace without selection", { key: "Backspace" }, {}, delegate],
    ["unrelated key with selection", { key: "a", ctrlKey: true }, { hasSelection: true }, delegate],
  ])("Bubble action (%s)", (_label, evt, facts, expected) =>
    expect(decideCanvasBubbleShortcut(bubFacts({ keyEvent: keyEvt(evt), ...facts }))).toEqual(
      expected,
    ),
  );
});
