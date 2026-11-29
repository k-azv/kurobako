import { describe, expect, test } from "bun:test";
import {
  decideCanvasBubbleShortcut,
  decideCanvasCaptureShortcut,
  type CanvasBubbleAction,
  type CanvasBubbleShortcutDecision,
  type CanvasBubbleShortcutFacts,
  type CanvasCaptureAction,
  type CanvasCaptureShortcutDecision,
  type CanvasCaptureShortcutFacts,
  type CanvasShortcutKeyEvent,
} from "@/features/canvas/canvasShortcuts";

const captureDelegate = (): CanvasCaptureShortcutDecision => ({ kind: "delegate_to_editor" });
const captureBlock = (): CanvasCaptureShortcutDecision => ({ kind: "block_penetration" });
const captureExecute = (action: CanvasCaptureAction): CanvasCaptureShortcutDecision => ({
  kind: "execute_canvas_action",
  action,
});
const bubbleDelegate = (): CanvasBubbleShortcutDecision => ({ kind: "delegate_to_editor" });
const bubbleBlock = (): CanvasBubbleShortcutDecision => ({ kind: "block_penetration" });
const bubbleExecute = (action: CanvasBubbleAction): CanvasBubbleShortcutDecision => ({
  kind: "execute_canvas_action",
  action,
});

function keyEvent(overrides: Partial<CanvasShortcutKeyEvent> = {}): CanvasShortcutKeyEvent {
  return {
    key: "",
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    ...overrides,
  };
}

function captureFacts(
  overrides: Partial<CanvasCaptureShortcutFacts> = {},
): CanvasCaptureShortcutFacts {
  return {
    keyEvent: keyEvent(),
    hasBlockingOverlay: false,
    insideBlockingOverlayTextEntry: false,
    hasOpenEscapeLayer: false,
    insideConfigurationDock: false,
    hasContextMenu: false,
    hasCanvasLayer: false,
    ...overrides,
  };
}

function bubbleFacts(
  overrides: Partial<CanvasBubbleShortcutFacts> = {},
): CanvasBubbleShortcutFacts {
  return {
    keyEvent: keyEvent(),
    hasBlockingOverlay: false,
    insideBlockingOverlayTextEntry: false,
    isTextEntryTarget: false,
    insideConfigurationDock: false,
    hasSelection: false,
    ...overrides,
  };
}

const overlayUndoKeys = [
  keyEvent({ key: "z", ctrlKey: true }),
  keyEvent({ key: "Z", metaKey: true }),
  keyEvent({ key: "z", ctrlKey: true, shiftKey: true }),
  keyEvent({ key: "Z", metaKey: true, shiftKey: true }),
  keyEvent({ key: "y", ctrlKey: true }),
  keyEvent({ key: "Y", metaKey: true }),
];

describe("decideCanvasCaptureShortcut overlay undo isolation", () => {
  test("delegates undo and redo inside blocking overlay text entry", () => {
    for (const event of overlayUndoKeys) {
      expect(
        decideCanvasCaptureShortcut(
          captureFacts({
            keyEvent: event,
            hasBlockingOverlay: true,
            insideBlockingOverlayTextEntry: true,
          }),
        ),
      ).toEqual(captureDelegate());
    }
  });

  test("blocks undo and redo outside overlay text entry", () => {
    for (const event of overlayUndoKeys) {
      expect(
        decideCanvasCaptureShortcut(
          captureFacts({
            keyEvent: event,
            hasBlockingOverlay: true,
          }),
        ),
      ).toEqual(captureBlock());
    }
  });

  test("delegates ordinary shortcuts when no blocking overlay is visible", () => {
    expect(
      decideCanvasCaptureShortcut(
        captureFacts({
          keyEvent: keyEvent({ key: "z", ctrlKey: true }),
        }),
      ),
    ).toEqual(captureDelegate());
  });

  test("does not read overlay or escape facts for ordinary keys", () => {
    let overlayReads = 0;
    let escapeReads = 0;

    const decision = decideCanvasCaptureShortcut(
      captureFacts({
        keyEvent: keyEvent({ key: "a" }),
        hasBlockingOverlay: () => {
          overlayReads += 1;
          return true;
        },
        hasOpenEscapeLayer: () => {
          escapeReads += 1;
          return true;
        },
      }),
    );

    expect(decision).toEqual(captureDelegate());
    expect(overlayReads).toBe(0);
    expect(escapeReads).toBe(0);
  });
});

describe("decideCanvasCaptureShortcut Escape", () => {
  test("delegates Escape to a default-prevented editor", () => {
    expect(
      decideCanvasCaptureShortcut(
        captureFacts({
          keyEvent: keyEvent({ key: "Escape", defaultPrevented: true }),
          hasContextMenu: true,
        }),
      ),
    ).toEqual(captureDelegate());
  });

  test("delegates Escape when the escape layer is open even if no blocking overlay matches", () => {
    expect(
      decideCanvasCaptureShortcut(
        captureFacts({
          keyEvent: keyEvent({ key: "Escape" }),
          hasBlockingOverlay: true,
          hasOpenEscapeLayer: true,
          hasContextMenu: true,
        }),
      ),
    ).toEqual(captureDelegate());
  });

  test("delegates Escape inside the configuration dock", () => {
    expect(
      decideCanvasCaptureShortcut(
        captureFacts({
          keyEvent: keyEvent({ key: "Escape" }),
          insideConfigurationDock: true,
          hasCanvasLayer: true,
        }),
      ),
    ).toEqual(captureDelegate());
  });

  test("closes the context menu before the canvas layer", () => {
    expect(
      decideCanvasCaptureShortcut(
        captureFacts({
          keyEvent: keyEvent({ key: "Escape" }),
          hasBlockingOverlay: true,
          hasContextMenu: true,
          hasCanvasLayer: true,
        }),
      ),
    ).toEqual(captureExecute("close_context_menu"));
  });

  test("closes the canvas layer when no context menu is open", () => {
    expect(
      decideCanvasCaptureShortcut(
        captureFacts({
          keyEvent: keyEvent({ key: "Escape" }),
          hasBlockingOverlay: true,
          hasCanvasLayer: true,
        }),
      ),
    ).toEqual(captureExecute("close_canvas_layer"));
  });

  test("cancels a pending configuration click when no layer is open", () => {
    expect(
      decideCanvasCaptureShortcut(captureFacts({ keyEvent: keyEvent({ key: "Escape" }) })),
    ).toEqual(captureExecute("cancel_pending_configuration_click"));
  });
});

describe("decideCanvasBubbleShortcut overlay isolation", () => {
  test("blocks undo and redo outside overlay text entry", () => {
    for (const event of overlayUndoKeys) {
      expect(
        decideCanvasBubbleShortcut(
          bubbleFacts({
            keyEvent: event,
            hasBlockingOverlay: true,
          }),
        ),
      ).toEqual(bubbleBlock());
    }
  });

  test("delegates undo and redo inside overlay text entry", () => {
    for (const event of overlayUndoKeys) {
      expect(
        decideCanvasBubbleShortcut(
          bubbleFacts({
            keyEvent: event,
            hasBlockingOverlay: true,
            insideBlockingOverlayTextEntry: true,
            isTextEntryTarget: true,
          }),
        ),
      ).toEqual(bubbleDelegate());
    }
  });
});

describe("decideCanvasBubbleShortcut canvas actions", () => {
  test("delegates when the target must keep its own shortcut handling", () => {
    const facts = [
      bubbleFacts({
        keyEvent: keyEvent({ key: "z", ctrlKey: true, defaultPrevented: true }),
      }),
      bubbleFacts({
        keyEvent: keyEvent({ key: "a" }),
        hasBlockingOverlay: true,
      }),
      bubbleFacts({
        keyEvent: keyEvent({ key: "z", ctrlKey: true }),
        isTextEntryTarget: true,
      }),
      bubbleFacts({
        keyEvent: keyEvent({ key: "z", ctrlKey: true }),
        insideConfigurationDock: true,
      }),
    ];

    for (const value of facts) {
      expect(decideCanvasBubbleShortcut(value)).toEqual(bubbleDelegate());
    }
  });

  test("executes canvas undo for Ctrl+Z and Cmd+Z", () => {
    expect(
      decideCanvasBubbleShortcut(bubbleFacts({ keyEvent: keyEvent({ key: "z", ctrlKey: true }) })),
    ).toEqual(bubbleExecute("undo"));
    expect(
      decideCanvasBubbleShortcut(bubbleFacts({ keyEvent: keyEvent({ key: "Z", metaKey: true }) })),
    ).toEqual(bubbleExecute("undo"));
  });

  test("does not execute canvas undo for shifted, alt, or redo shortcuts", () => {
    const events = [
      keyEvent({ key: "z", ctrlKey: true, shiftKey: true }),
      keyEvent({ key: "z", ctrlKey: true, altKey: true }),
      keyEvent({ key: "y", ctrlKey: true }),
      keyEvent({ key: "y", metaKey: true }),
    ];

    for (const event of events) {
      expect(decideCanvasBubbleShortcut(bubbleFacts({ keyEvent: event }))).toEqual(
        bubbleDelegate(),
      );
    }
  });

  test("deletes a selection for Delete and Backspace only when something is selected", () => {
    for (const key of ["Delete", "Backspace"]) {
      expect(
        decideCanvasBubbleShortcut(
          bubbleFacts({
            keyEvent: keyEvent({ key }),
            hasSelection: true,
          }),
        ),
      ).toEqual(bubbleExecute("delete_selection"));
      expect(
        decideCanvasBubbleShortcut(
          bubbleFacts({
            keyEvent: keyEvent({ key }),
          }),
        ),
      ).toEqual(bubbleDelegate());
    }
  });

  test("delegates unrelated keys even when a selection exists", () => {
    expect(
      decideCanvasBubbleShortcut(
        bubbleFacts({
          keyEvent: keyEvent({ key: "a", ctrlKey: true }),
          hasSelection: true,
        }),
      ),
    ).toEqual(bubbleDelegate());
  });

  test("does not read overlay or selection facts for ordinary keys", () => {
    let overlayReads = 0;
    let selectionReads = 0;

    const decision = decideCanvasBubbleShortcut(
      bubbleFacts({
        keyEvent: keyEvent({ key: "a" }),
        hasBlockingOverlay: () => {
          overlayReads += 1;
          return true;
        },
        hasSelection: () => {
          selectionReads += 1;
          return true;
        },
      }),
    );

    expect(decision).toEqual(bubbleDelegate());
    expect(overlayReads).toBe(0);
    expect(selectionReads).toBe(0);
  });
});
