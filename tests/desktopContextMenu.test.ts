import { describe, expect, test } from "bun:test";
import {
  installDesktopContextMenuFallback,
  isNativeTextEditingTarget,
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { registerCleanup } from "./setup";

const el = (tag: string, init: Record<string, unknown> = {}): HTMLElement =>
  Object.assign(document.createElement(tag), init);
const cmEvent = () =>
  new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
const hit = (target: Element, clientX = 10) =>
  shouldPreserveNativeContextMenu({ target, clientX, clientY: 10 });
const kb = shouldPreserveNativeContextMenuForKeyboard;

function pointAt(node: Node, offset = 0) {
  const prev = Object.getOwnPropertyDescriptor(document, "caretPositionFromPoint");
  const value = () => ({ offsetNode: node, offset });
  Object.defineProperty(document, "caretPositionFromPoint", { configurable: true, value });
  registerCleanup(() => {
    if (prev) Object.defineProperty(document, "caretPositionFromPoint", prev);
    else Reflect.deleteProperty(document, "caretPositionFromPoint");
  });
}

function selectText(node: Text, start = 0, end?: number) {
  const range = document.createRange();
  if (end === undefined) range.selectNodeContents(node);
  else {
    range.setStart(node, start);
    range.setEnd(node, end);
  }
  Object.defineProperty(range, "getClientRects", { value: () => [new DOMRect(5, 5, 30, 12)] });
  const selection = document.getSelection()!;
  selection.addRange(range);
  return selection;
}

describe("desktop context menu", () => {
  test("recognizes text-editing controls without releasing non-text inputs", () => {
    const editable = el("div", { contentEditable: "true" });
    const editableChild = el("span");
    editable.append(editableChild);
    const inputs = (types: string) => types.split(" ").map((type) => el("input", { type }));
    const text = [el("textarea"), ...inputs("text email"), editable, editableChild];
    const nonText = [...inputs("checkbox range"), el("select"), el("button")];
    document.body.append(...text.slice(0, 4), ...nonText);
    for (const target of text) expect(isNativeTextEditingTarget(target)).toBe(true);
    for (const target of nonText) expect(isNativeTextEditingTarget(target)).toBe(false);
  });

  test("preserves native menu only when pointer hits selected text and caret offset matches", () => {
    const selected = el("p");
    const selectedText = document.createTextNode("01234567890123456789");
    selected.append(selectedText);
    const elsewhere = el("p");
    const elsewhereText = document.createTextNode("其他段落");
    elsewhere.append(elsewhereText);
    document.body.append(selected, elsewhere);

    const selection = selectText(selectedText, 0, 5);
    pointAt(selectedText, 2);
    expect(hit(selected)).toBe(true);
    pointAt(selectedText, 18);
    expect(hit(selected)).toBe(false);
    pointAt(selectedText, 5);
    expect(hit(selected, 35)).toBe(false);
    pointAt(elsewhereText);
    expect(hit(elsewhere)).toBe(false);
    selection.removeAllRanges();
    pointAt(selectedText);
    expect(hit(selected)).toBe(false);
  });

  test("uses focused text context and selection for keyboard invocation, and cancels non-text DOM fallback", () => {
    const [input, checkbox, node, paragraph, button] = [
      el("input"),
      el("input", { type: "checkbox" }),
      el("div"),
      el("p"),
      el("button"),
    ];
    const text = document.createTextNode("焦点内的选区");
    paragraph.append(text);
    node.append(paragraph);
    document.body.append(input, checkbox, node, button);

    expect(kb(input)).toBe(true);
    expect(kb(checkbox)).toBe(false);
    const selection = selectText(text);
    expect(kb(node)).toBe(true);
    expect(kb(button)).toBe(false);
    selection.removeAllRanges();
    expect(kb(node)).toBe(false);

    registerCleanup(installDesktopContextMenuFallback(window));
    const shell = el("div");
    document.body.append(shell);
    const shellEvent = cmEvent();
    expect(shell.dispatchEvent(shellEvent)).toBe(false);
    expect(shellEvent.defaultPrevented).toBe(true);
    const inputEvent = cmEvent();
    expect(input.dispatchEvent(inputEvent)).toBe(true);
    expect(inputEvent.defaultPrevented).toBe(false);
  });
});
