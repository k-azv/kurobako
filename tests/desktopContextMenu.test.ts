import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  installDesktopContextMenuFallback,
  isNativeTextEditingTarget,
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";

beforeAll(() => {
  GlobalRegistrator.register();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  document.body.replaceChildren();
  document.getSelection()?.removeAllRanges();
});

function contextMenu(target: Element, clientX = 10, clientY = 10) {
  return new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
  });
}

function pointAt(node: Node, offset = 0) {
  Object.defineProperty(document, "caretPositionFromPoint", {
    configurable: true,
    value: () => ({ offsetNode: node, offset }),
  });
}

function useRangeRect(range: Range) {
  Object.defineProperty(range, "getClientRects", {
    value: () => [new DOMRect(5, 5, 30, 12)],
  });
}

describe("desktop context menu text exceptions", () => {
  test("recognizes text-editing controls without releasing non-text inputs", () => {
    const textarea = document.createElement("textarea");
    const textInput = document.createElement("input");
    textInput.type = "text";
    const emailInput = document.createElement("input");
    emailInput.type = "email";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    const range = document.createElement("input");
    range.type = "range";
    const select = document.createElement("select");
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    const editableChild = document.createElement("span");
    editable.append(editableChild);
    const button = document.createElement("button");
    document.body.append(
      textarea,
      textInput,
      emailInput,
      checkbox,
      range,
      select,
      editable,
      button,
    );

    for (const target of [textarea, textInput, emailInput, editable, editableChild]) {
      expect(isNativeTextEditingTarget(target)).toBe(true);
    }
    for (const target of [checkbox, range, select, button]) {
      expect(isNativeTextEditingTarget(target)).toBe(false);
    }
  });

  test("preserves the native menu only when the pointer directly hits selected text", () => {
    const selected = document.createElement("p");
    const selectedText = document.createTextNode("复制这一段");
    selected.append(selectedText);
    const elsewhere = document.createElement("p");
    const elsewhereText = document.createTextNode("其他段落");
    elsewhere.append(elsewhereText);
    document.body.append(selected, elsewhere);

    const range = document.createRange();
    range.selectNodeContents(selectedText);
    useRangeRect(range);
    const selection = document.getSelection()!;
    selection.addRange(range);

    pointAt(selectedText);
    expect(shouldPreserveNativeContextMenu({ target: selected, clientX: 10, clientY: 10 })).toBe(
      true,
    );

    pointAt(elsewhereText);
    expect(shouldPreserveNativeContextMenu({ target: elsewhere, clientX: 10, clientY: 10 })).toBe(
      false,
    );

    selection.removeAllRanges();
    pointAt(selectedText);
    expect(shouldPreserveNativeContextMenu({ target: selected, clientX: 10, clientY: 10 })).toBe(
      false,
    );
  });

  test("checks the caret offset within a selected text range", () => {
    const paragraph = document.createElement("p");
    const text = document.createTextNode("01234567890123456789");
    paragraph.append(text);
    document.body.append(paragraph);

    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 5);
    useRangeRect(range);
    document.getSelection()!.addRange(range);

    pointAt(text, 2);
    expect(shouldPreserveNativeContextMenu({ target: paragraph, clientX: 10, clientY: 10 })).toBe(
      true,
    );

    pointAt(text, 18);
    expect(shouldPreserveNativeContextMenu({ target: paragraph, clientX: 10, clientY: 10 })).toBe(
      false,
    );

    pointAt(text, 5);
    expect(shouldPreserveNativeContextMenu({ target: paragraph, clientX: 35, clientY: 10 })).toBe(
      false,
    );
  });

  test("uses the focused text context for keyboard invocation", () => {
    const input = document.createElement("input");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    document.body.append(input, checkbox);

    expect(shouldPreserveNativeContextMenuForKeyboard(input)).toBe(true);
    expect(shouldPreserveNativeContextMenuForKeyboard(checkbox)).toBe(false);
  });

  test("preserves keyboard menus only for a selection inside the focused context", () => {
    const node = document.createElement("div");
    const paragraph = document.createElement("p");
    const text = document.createTextNode("焦点内的选区");
    paragraph.append(text);
    node.append(paragraph);
    const button = document.createElement("button");
    document.body.append(node, button);

    const range = document.createRange();
    range.selectNodeContents(text);
    document.getSelection()!.addRange(range);

    expect(shouldPreserveNativeContextMenuForKeyboard(node)).toBe(true);
    expect(shouldPreserveNativeContextMenuForKeyboard(button)).toBe(false);

    document.getSelection()!.removeAllRanges();
    expect(shouldPreserveNativeContextMenuForKeyboard(node)).toBe(false);
  });
});

describe("desktop context menu DOM fallback", () => {
  test("cancels remaining non-text menus and leaves text menus untouched", () => {
    const dispose = installDesktopContextMenuFallback(window);
    try {
      const shell = document.createElement("div");
      const input = document.createElement("input");
      document.body.append(shell, input);

      const shellEvent = contextMenu(shell);
      expect(shell.dispatchEvent(shellEvent)).toBe(false);
      expect(shellEvent.defaultPrevented).toBe(true);

      const inputEvent = contextMenu(input);
      expect(input.dispatchEvent(inputEvent)).toBe(true);
      expect(inputEvent.defaultPrevented).toBe(false);
    } finally {
      dispose();
    }
  });
});
