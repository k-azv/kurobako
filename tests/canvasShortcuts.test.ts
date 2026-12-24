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
import { isRedoShortcut, isUndoRedoShortcut } from "@/lib/uiTargets";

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
  isConnectionDragging: false,
  isTextEntryTarget: false,
  insideSearchBar: false,
  isSearchOpen: false,
  isSearchComposing: false,
  ...ov,
});
const bubFacts = (ov: Partial<CanvasBubbleShortcutFacts> = {}): CanvasBubbleShortcutFacts => ({
  keyEvent: keyEvt(),
  hasBlockingOverlay: false,
  insideBlockingOverlayTextEntry: false,
  isTextEntryTarget: false,
  insideConfigurationDock: false,
  insideSearchBar: false,
  insideNodeNameEditor: false,
  isGestureActive: false,
  hasNonCollapsedTextSelection: false,
  hasNodeSelection: false,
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
  toolMode: "select",
  spacePanActive: false,
  ...ov,
});

const delegate = { kind: "delegate_to_editor" } as const;
const block = { kind: "block_penetration" } as const;
const closeLayer = { kind: "execute_canvas_action", action: "close_canvas_layer" } as const;
const openSearch = { kind: "execute_canvas_action", action: "open_search" } as const;
const closeSearch = { kind: "execute_canvas_action", action: "close_search" } as const;
const undoAct = { kind: "execute_canvas_action", action: "undo" } as const;
const redoAct = { kind: "execute_canvas_action", action: "redo" } as const;
const copyAct = { kind: "execute_canvas_action", action: "copy_selection" } as const;
const duplicateAct = { kind: "execute_canvas_action", action: "duplicate_selection" } as const;
const deleteAct = { kind: "execute_canvas_action", action: "delete_selection" } as const;

describe("isRedoShortcut & isUndoRedoShortcut predicate matrix", () => {
  test.each<[string, KeyOv, boolean, boolean]>([
    ["Ctrl+Z undo", { key: "z", ctrlKey: true }, false, true],
    ["Cmd+Z undo", { key: "Z", metaKey: true }, false, true],
    ["Ctrl+Shift+Z redo", { key: "z", ctrlKey: true, shiftKey: true }, true, true],
    ["Cmd+Shift+Z redo", { key: "Z", metaKey: true, shiftKey: true }, true, true],
    ["Ctrl+Y redo", { key: "y", ctrlKey: true }, true, true],
    ["Cmd+Y redo", { key: "Y", metaKey: true }, true, true],
    ["Ctrl+Shift+Y excluded", { key: "y", ctrlKey: true, shiftKey: true }, false, false],
    ["Ctrl+Alt+Z excluded", { key: "z", ctrlKey: true, altKey: true }, false, false],
    ["Ctrl+Alt+Shift+Z excluded", { key: "z", ctrlKey: true, shiftKey: true, altKey: true }, false, false],
    ["Ctrl+Alt+Y excluded", { key: "y", ctrlKey: true, altKey: true }, false, false],
    ["plain Z", { key: "z" }, false, false],
    ["Shift+Z", { key: "Z", shiftKey: true }, false, false],
    ["Shift+Y", { key: "Y", shiftKey: true }, false, false],
    ["Ctrl+Shift+F", { key: "f", ctrlKey: true, shiftKey: true }, false, false],
  ])("%s", (_label, evt, wantRedo, wantUndoRedo) => {
    const event = keyEvt(evt);
    expect(isRedoShortcut(event)).toBe(wantRedo);
    expect(isUndoRedoShortcut(event)).toBe(wantUndoRedo);
  });
});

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
    for (const evt of [
      { key: "y", ctrlKey: true, shiftKey: true },
      { key: "z", ctrlKey: true, altKey: true },
      { key: "y", ctrlKey: true, altKey: true },
    ]) {
      const keyEvent = keyEvt(evt);
      expect(decideCanvasCaptureShortcut(capFacts({ keyEvent, hasBlockingOverlay: true }))).toEqual(
        delegate,
      );
      expect(decideCanvasBubbleShortcut(bubFacts({ keyEvent, hasBlockingOverlay: true }))).toEqual(
        delegate,
      );
    }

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
    ["search bar input closes search", {}, { insideSearchBar: true, isSearchOpen: true }, closeSearch],
    [
      "search bar input while canvas layer is open closes only search",
      {},
      { insideSearchBar: true, isSearchOpen: true, hasCanvasLayer: true },
      closeSearch,
    ],
    ["canvas focus closes open search before selection", {}, { isSearchOpen: true }, closeSearch],
    [
      "canvas layer closes before open search when canvas focused",
      {},
      { isSearchOpen: true, hasCanvasLayer: true },
      closeLayer,
    ],
    ["no canvas layer", {}, {}, delegate],
    ["unowned canvas layer", {}, { hasBlockingOverlay: true, hasCanvasLayer: true }, closeLayer],
    ["composing Escape delegates", { isComposing: true }, { insideSearchBar: true, isSearchOpen: true }, delegate],
    ["keyCode 229 Escape delegates", { keyCode: 229 }, { isSearchOpen: true }, delegate],
    ["search composing Escape delegates", {}, { isSearchComposing: true, isSearchOpen: true }, delegate],
  ])("Capture Escape (%s)", (_label, evt, facts, expected) =>
    expect(
      decideCanvasCaptureShortcut(
        capFacts({ keyEvent: keyEvt({ key: "Escape", ...evt }), ...facts }),
      ),
    ).toEqual(expected),
  );

  test.each<[string, KeyOv, Partial<CanvasCaptureShortcutFacts>, CanvasCaptureShortcutDecision]>([
    ["Ctrl/Cmd+F opens search", { key: "f", ctrlKey: true }, {}, openSearch],
    [
      "Ctrl+F inside open search bar refocuses",
      { key: "f", ctrlKey: true },
      { insideSearchBar: true, isSearchOpen: true },
      openSearch,
    ],
    [
      "Ctrl+F inside search input refocuses",
      { key: "f", ctrlKey: true },
      { insideSearchBar: true, isTextEntryTarget: true, isSearchOpen: true },
      openSearch,
    ],
    [
      "Ctrl+F in configuration dock non-text area opens search",
      { key: "f", ctrlKey: true },
      { insideConfigurationDock: true },
      openSearch,
    ],
    [
      "Ctrl+F with blocked modifiers delegates",
      { key: "f", ctrlKey: true, shiftKey: true },
      {},
      delegate,
    ],
    ["Ctrl+Alt+F delegates", { key: "f", ctrlKey: true, altKey: true }, {}, delegate],
    ["prevented Ctrl+F delegates", { key: "f", ctrlKey: true, defaultPrevented: true }, {}, delegate],
    ["composing Ctrl+F delegates", { key: "f", ctrlKey: true, isComposing: true }, {}, delegate],
    ["keyCode 229 Ctrl+F delegates", { key: "f", ctrlKey: true, keyCode: 229 }, {}, delegate],
    ["dragging connection blocks Ctrl+F", { key: "f", ctrlKey: true }, { isConnectionDragging: true }, delegate],
    ["blocking overlay blocks Ctrl+F", { key: "f", ctrlKey: true }, { hasBlockingOverlay: true }, delegate],
    ["escape layer blocks Ctrl+F", { key: "f", ctrlKey: true }, { hasOpenEscapeLayer: true }, delegate],
    ["node name editor blocks Ctrl+F", { key: "f", ctrlKey: true }, { insideNodeNameEditor: true }, delegate],
    [
      "prompt or rename input blocks Ctrl+F",
      { key: "f", ctrlKey: true },
      { isTextEntryTarget: true },
      delegate,
    ],
  ])("Capture search shortcut (%s)", (_label, evt, facts, expected) =>
    expect(
      decideCanvasCaptureShortcut(
        capFacts({ keyEvent: keyEvt(evt), ...facts }),
      ),
    ).toEqual(expected),
  );

  test("reads no lazy facts for ordinary keys and Ctrl+F allowed path avoids unrelated facts", () => {
    let reads = 0;
    const read = () => ((reads += 1), true);
    expect(
      decideCanvasCaptureShortcut(
        capFacts({
          keyEvent: keyEvt({ key: "f" }),
          hasBlockingOverlay: read,
          hasOpenEscapeLayer: read,
          isSearchOpen: read,
        }),
      ),
    ).toEqual(delegate);
    expect(reads).toBe(0);

    expect(
      decideCanvasCaptureShortcut(
        capFacts({
          keyEvent: keyEvt({ key: "f", ctrlKey: true }),
          hasBlockingOverlay: false,
          isConnectionDragging: false,
          hasOpenEscapeLayer: false,
          insideNodeNameEditor: false,
          isTextEntryTarget: false,
          insideSearchBar: false,
          isSearchOpen: read,
          isSearchComposing: read,
        }),
      ),
    ).toEqual(openSearch);
    expect(reads).toBe(0);
  });

  test.each<[string, KeyOv, Partial<CanvasBubbleShortcutFacts>, CanvasBubbleShortcutDecision]>([
    ["default prevented", { key: "z", ctrlKey: true, defaultPrevented: true }, {}, delegate],
    ["blocking overlay ordinary key", { key: "a" }, { hasBlockingOverlay: true }, delegate],
    ["text entry target", { key: "z", ctrlKey: true }, { isTextEntryTarget: true }, delegate],
    [
      "search bar button blocks undo",
      { key: "z", ctrlKey: true },
      { insideSearchBar: true },
      delegate,
    ],
    [
      "search bar button blocks delete",
      { key: "Delete" },
      { insideSearchBar: true, hasSelection: true },
      delegate,
    ],
    [
      "configuration dock",
      { key: "z", ctrlKey: true },
      { insideConfigurationDock: true },
      delegate,
    ],
    [
      "configuration dock blocks redo",
      { key: "y", ctrlKey: true },
      { insideConfigurationDock: true },
      delegate,
    ],
    ["Ctrl+Z undo", { key: "z", ctrlKey: true }, {}, undoAct],
    ["Cmd+Z undo", { key: "Z", metaKey: true }, {}, undoAct],
    ["composing Ctrl+Z delegates", { key: "z", ctrlKey: true, isComposing: true }, {}, delegate],
    ["keyCode 229 Ctrl+Z delegates", { key: "z", ctrlKey: true, keyCode: 229 }, {}, delegate],
    ["Ctrl+Shift+Z redo", { key: "z", ctrlKey: true, shiftKey: true }, {}, redoAct],
    ["Cmd+Shift+Z redo", { key: "Z", metaKey: true, shiftKey: true }, {}, redoAct],
    ["composing Ctrl+Shift+Z delegates", { key: "z", ctrlKey: true, shiftKey: true, isComposing: true }, {}, delegate],
    ["keyCode 229 Ctrl+Shift+Z delegates", { key: "z", ctrlKey: true, shiftKey: true, keyCode: 229 }, {}, delegate],
    ["Ctrl+Y redo", { key: "y", ctrlKey: true }, {}, redoAct],
    ["Cmd+Y redo", { key: "Y", metaKey: true }, {}, redoAct],
    ["composing Ctrl+Y delegates", { key: "y", ctrlKey: true, isComposing: true }, {}, delegate],
    ["Ctrl+Shift+Y excluded", { key: "y", ctrlKey: true, shiftKey: true }, {}, delegate],
    ["Ctrl+Alt+Z excluded", { key: "z", ctrlKey: true, altKey: true }, {}, delegate],
    ["Ctrl+Alt+Y excluded", { key: "y", ctrlKey: true, altKey: true }, {}, delegate],
    ["Ctrl+Alt+Shift+Z excluded", { key: "z", ctrlKey: true, shiftKey: true, altKey: true }, {}, delegate],
    ["Delete with selection", { key: "Delete" }, { hasSelection: true }, deleteAct],
    ["Backspace with selection", { key: "Backspace" }, { hasSelection: true }, deleteAct],
    ["Delete without selection", { key: "Delete" }, {}, delegate],
    ["Backspace without selection", { key: "Backspace" }, {}, delegate],
    ["Ctrl+C copies selected nodes", { key: "c", ctrlKey: true }, { hasNodeSelection: true, hasSelection: true }, copyAct],
    ["Cmd+C copies selected nodes", { key: "C", metaKey: true }, { hasNodeSelection: true, hasSelection: true }, copyAct],
    [
      "Ctrl+C allowed on configuration dock non-text area",
      { key: "c", ctrlKey: true },
      { insideConfigurationDock: true, hasNodeSelection: true, hasSelection: true },
      copyAct,
    ],
    [
      "Ctrl+C delegates when only edges are selected",
      { key: "c", ctrlKey: true },
      { hasNodeSelection: false, hasSelection: true },
      delegate,
    ],
    [
      "Ctrl+C delegates when non-collapsed text selection exists",
      { key: "c", ctrlKey: true },
      { hasNodeSelection: true, hasSelection: true, hasNonCollapsedTextSelection: true },
      delegate,
    ],
    [
      "Ctrl+C delegates inside text entry target",
      { key: "c", ctrlKey: true },
      { hasNodeSelection: true, isTextEntryTarget: true },
      delegate,
    ],
    [
      "Ctrl+C delegates inside search bar",
      { key: "c", ctrlKey: true },
      { hasNodeSelection: true, insideSearchBar: true },
      delegate,
    ],
    [
      "Ctrl+C delegates inside node name editor",
      { key: "c", ctrlKey: true },
      { hasNodeSelection: true, insideNodeNameEditor: true },
      delegate,
    ],
    [
      "Ctrl+C delegates during active canvas gesture",
      { key: "c", ctrlKey: true },
      { hasNodeSelection: true, isGestureActive: true },
      delegate,
    ],
    [
      "Ctrl+C delegates when blocking overlay is open",
      { key: "c", ctrlKey: true },
      { hasNodeSelection: true, hasBlockingOverlay: true },
      delegate,
    ],
    ["Ctrl+Shift+C excluded", { key: "c", ctrlKey: true, shiftKey: true }, { hasNodeSelection: true }, delegate],
    ["Ctrl+Alt+C excluded", { key: "c", ctrlKey: true, altKey: true }, { hasNodeSelection: true }, delegate],
    ["composing Ctrl+C delegates", { key: "c", ctrlKey: true, isComposing: true }, { hasNodeSelection: true }, delegate],
    ["keyCode 229 Ctrl+C delegates", { key: "c", ctrlKey: true, keyCode: 229 }, { hasNodeSelection: true }, delegate],
    ["Ctrl+V is never intercepted in keydown", { key: "v", ctrlKey: true }, { hasNodeSelection: true, hasSelection: true }, delegate],
    ["Cmd+V is never intercepted in keydown", { key: "V", metaKey: true }, { hasNodeSelection: true, hasSelection: true }, delegate],
    ["Ctrl+D duplicates selected nodes", { key: "d", ctrlKey: true }, { hasNodeSelection: true, hasSelection: true }, duplicateAct],
    ["Cmd+D duplicates selected nodes", { key: "D", metaKey: true }, { hasNodeSelection: true, hasSelection: true }, duplicateAct],
    [
      "Ctrl+D allowed despite non-collapsed text selection",
      { key: "d", ctrlKey: true },
      { hasNodeSelection: true, hasSelection: true, hasNonCollapsedTextSelection: true },
      duplicateAct,
    ],
    [
      "Ctrl+D delegates inside configuration dock non-text area",
      { key: "d", ctrlKey: true },
      { insideConfigurationDock: true, hasNodeSelection: true, hasSelection: true },
      delegate,
    ],
    [
      "Ctrl+D delegates when only edges are selected",
      { key: "d", ctrlKey: true },
      { hasNodeSelection: false, hasSelection: true },
      delegate,
    ],
    [
      "Ctrl+D delegates inside text entry target",
      { key: "d", ctrlKey: true },
      { hasNodeSelection: true, isTextEntryTarget: true },
      delegate,
    ],
    [
      "Ctrl+D delegates inside search bar",
      { key: "d", ctrlKey: true },
      { hasNodeSelection: true, insideSearchBar: true },
      delegate,
    ],
    [
      "Ctrl+D delegates inside node name editor",
      { key: "d", ctrlKey: true },
      { hasNodeSelection: true, insideNodeNameEditor: true },
      delegate,
    ],
    [
      "Ctrl+D delegates during active canvas gesture",
      { key: "d", ctrlKey: true },
      { hasNodeSelection: true, isGestureActive: true },
      delegate,
    ],
    [
      "Ctrl+D delegates when blocking overlay is open",
      { key: "d", ctrlKey: true },
      { hasNodeSelection: true, hasBlockingOverlay: true },
      delegate,
    ],
    ["Ctrl+Shift+D excluded", { key: "d", ctrlKey: true, shiftKey: true }, { hasNodeSelection: true }, delegate],
    ["Ctrl+Alt+D excluded", { key: "d", ctrlKey: true, altKey: true }, { hasNodeSelection: true }, delegate],
    ["composing Ctrl+D delegates", { key: "d", ctrlKey: true, isComposing: true }, { hasNodeSelection: true }, delegate],
    ["keyCode 229 Ctrl+D delegates", { key: "d", ctrlKey: true, keyCode: 229 }, { hasNodeSelection: true }, delegate],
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
    ["select mode clears a single selection", { hasSelection: true }, clearSelection],
    ["hand clears selection before falling back to select", { toolMode: "hand", hasSelection: true }, clearSelection],
    ["space quasimode keeps selection on Escape", { spacePanActive: true, hasSelection: true }, toolDelegate],
    [
      "open menus keep the selection",
      { hasSelection: true, hasOpenEscapeLayer: true },
      toolDelegate,
    ],
    ["hand keeps layers open", { toolMode: "hand", hasCanvasLayer: true }, toolDelegate],
    ["hand keeps escape layers open", { toolMode: "hand", hasOpenEscapeLayer: true }, toolDelegate],
    [
      "hand keeps blocking overlays open",
      { toolMode: "hand", hasBlockingOverlay: true },
      toolDelegate,
    ],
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
        }),
      ),
    ).toEqual(toolDelegate);
    expect(reads).toBe(0);
  });
});
