import { describe, expect, test } from "bun:test";
import {
  decideCanvasBubbleShortcut,
  decideCanvasCaptureShortcut,
  decideCanvasToolShortcut,
  type CanvasBubbleShortcutDecision,
  type CanvasBubbleShortcutFacts,
  type CanvasCaptureShortcutDecision,
  type CanvasCaptureShortcutFacts,
  type CanvasShortcutKeyEvent,
  type CanvasToolShortcutDecision,
  type CanvasToolShortcutFacts,
} from "@/features/canvas/canvasShortcuts";
import { effectiveCanvasToolMode } from "@/features/canvas/canvasToolMode";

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
const toolFacts = (ov: Partial<CanvasToolShortcutFacts> = {}): CanvasToolShortcutFacts => ({
  keyEvent: keyEvt(),
  hasBlockingOverlay: false,
  blocksToolKey: false,
  blocksSpaceKey: false,
  hasOpenEscapeLayer: false,
  hasCanvasLayer: false,
  hasSelection: false,
  hasMultiSelection: false,
  toolMode: "select",
  spacePanActive: false,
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

const toolDelegate = { kind: "delegate_to_editor" } as const;
const setSelect = { kind: "execute_canvas_tool_action", action: "set_select" } as const;
const setHand = { kind: "execute_canvas_tool_action", action: "set_hand" } as const;
const clearSelection = {
  kind: "execute_canvas_tool_action",
  action: "clear_selection",
} as const;
const activateSpacePan = {
  kind: "execute_canvas_tool_action",
  action: "activate_space_pan",
} as const;

describe("canvas tool mode shortcuts", () => {
  test("derives the effective mode from the persistent mode and Space quasimode", () => {
    expect(effectiveCanvasToolMode({ toolMode: "select", spacePanActive: false })).toBe("select");
    expect(effectiveCanvasToolMode({ toolMode: "select", spacePanActive: true })).toBe("hand");
    expect(effectiveCanvasToolMode({ toolMode: "hand", spacePanActive: false })).toBe("hand");
    expect(effectiveCanvasToolMode({ toolMode: "hand", spacePanActive: true })).toBe("hand");
  });

  test.each<[string, KeyOv, Partial<CanvasToolShortcutFacts>, CanvasToolShortcutDecision]>([
    ["V selects", { key: "v" }, {}, setSelect],
    ["H hands", { key: "h" }, {}, setHand],
    ["uppercase V selects", { key: "V" }, {}, setSelect],
    ["uppercase H hands", { key: "H" }, { toolMode: "select" }, setHand],
    ["Space activates quasimode", { key: " " }, {}, activateSpacePan],
    ["blocking overlay blocks V", { key: "v" }, { hasBlockingOverlay: true }, toolDelegate],
    ["blocking overlay blocks H", { key: "h" }, { hasBlockingOverlay: true }, toolDelegate],
    ["blocking overlay blocks Space", { key: " " }, { hasBlockingOverlay: true }, toolDelegate],
    ["open popover blocks V", { key: "v" }, { hasOpenEscapeLayer: true }, toolDelegate],
    ["open popover blocks Space", { key: " " }, { hasOpenEscapeLayer: true }, toolDelegate],
    ["text entry blocks V", { key: "v" }, { blocksToolKey: true }, toolDelegate],
    ["playback control blocks Space", { key: " " }, { blocksSpaceKey: true }, toolDelegate],
    ["text entry blocks Space", { key: " " }, { blocksToolKey: true }, toolDelegate],
    ["Space does nothing in hand mode", { key: " " }, { toolMode: "hand" }, toolDelegate],
    [
      "Space does nothing while quasimode is active",
      { key: " " },
      { spacePanActive: true },
      toolDelegate,
    ],
    ["Ctrl+V is not a tool shortcut", { key: "v", ctrlKey: true }, {}, toolDelegate],
    ["Cmd+H is not a tool shortcut", { key: "h", metaKey: true }, {}, toolDelegate],
    ["Alt+V is not a tool shortcut", { key: "v", altKey: true }, {}, toolDelegate],
    ["prevented V is not a tool shortcut", { key: "v", defaultPrevented: true }, {}, toolDelegate],
  ])("Tool action (%s)", (_label, evt, facts, expected) =>
    expect(decideCanvasToolShortcut(toolFacts({ keyEvent: keyEvt(evt), ...facts }))).toEqual(
      expected,
    ),
  );

  test.each<[string, Partial<CanvasToolShortcutFacts>, CanvasToolShortcutDecision]>([
    ["hand with nothing left to close", { toolMode: "hand" }, setSelect],
    ["space quasimode with nothing left to close", { spacePanActive: true }, setSelect],
    ["select mode does not consume Escape", {}, toolDelegate],
    ["select mode keeps a single selection", { hasSelection: true }, toolDelegate],
    [
      "select mode clears a multi selection",
      { hasSelection: true, hasMultiSelection: true },
      clearSelection,
    ],
    [
      "hand keeps the multi selection",
      { toolMode: "hand", hasSelection: true, hasMultiSelection: true },
      toolDelegate,
    ],
    [
      "open menus keep the multi selection",
      { hasSelection: true, hasMultiSelection: true, hasOpenEscapeLayer: true },
      toolDelegate,
    ],
    ["hand keeps layers open", { toolMode: "hand", hasCanvasLayer: true }, toolDelegate],
    ["hand keeps escape layers open", { toolMode: "hand", hasOpenEscapeLayer: true }, toolDelegate],
    [
      "hand keeps blocking overlays open",
      { toolMode: "hand", hasBlockingOverlay: true },
      toolDelegate,
    ],
    ["hand keeps the selection", { toolMode: "hand", hasSelection: true }, toolDelegate],
    ["hand keeps text entry focus", { toolMode: "hand", blocksToolKey: true }, toolDelegate],
  ])("Escape fallback (%s)", (_label, facts, expected) =>
    expect(
      decideCanvasToolShortcut(toolFacts({ keyEvent: keyEvt({ key: "Escape" }), ...facts })),
    ).toEqual(expected),
  );

  test("reads no lazy facts for unrelated keys", () => {
    let reads = 0;
    const read = () => ((reads += 1), true);
    expect(
      decideCanvasToolShortcut(
        toolFacts({
          keyEvent: keyEvt({ key: "a" }),
          hasBlockingOverlay: read,
          blocksToolKey: read,
          blocksSpaceKey: read,
          hasOpenEscapeLayer: read,
          hasCanvasLayer: read,
          hasSelection: read,
          hasMultiSelection: read,
        }),
      ),
    ).toEqual(toolDelegate);
    expect(reads).toBe(0);
  });
});
