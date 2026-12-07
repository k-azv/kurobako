import { describe, expect, test } from "bun:test";
import {
  activeFocusElement,
  focusConnectedElement,
  restoreFocusAfterNativeCommand,
} from "@/lib/focus";

function makeButton(testID: string): HTMLButtonElement {
  document.body.tabIndex = -1;
  const element = document.createElement("button");
  element.type = "button";
  element.dataset.testid = testID;
  document.body.append(element);
  return element;
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

describe("native command focus", () => {
  test("does not treat the document body as a trigger", () => {
    const trigger = makeButton("trigger");
    document.body.focus();
    expect(activeFocusElement()).toBeNull();
    trigger.focus();
    expect(activeFocusElement()).toBe(trigger);
  });

  test("restores a connected trigger only when the chooser leaves focus on the body", async () => {
    const trigger = makeButton("trigger");
    const fallback = makeButton("fallback");
    document.body.focus();
    restoreFocusAfterNativeCommand(trigger, fallback);
    await nextFrame();
    expect(document.activeElement).toBe(trigger);

    const newOwner = makeButton("new-owner");
    newOwner.focus();
    restoreFocusAfterNativeCommand(trigger, fallback);
    await nextFrame();
    expect(document.activeElement).toBe(newOwner);
  });

  test("falls back when the recorded trigger disconnected", async () => {
    const trigger = makeButton("trigger");
    const fallback = makeButton("fallback");
    trigger.remove();
    document.body.focus();
    expect(focusConnectedElement(trigger)).toBe(false);
    restoreFocusAfterNativeCommand(trigger, fallback);
    await nextFrame();
    expect(document.activeElement).toBe(fallback);
  });
});
