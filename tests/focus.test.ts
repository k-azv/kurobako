import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  activeFocusElement,
  focusConnectedElement,
  restoreFocusAfterNativeCommand,
} from "@/lib/focus";

beforeAll(() => {
  GlobalRegistrator.register();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  document.body.replaceChildren();
  document.body.tabIndex = -1;
});

function button(testID: string): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.dataset.testid = testID;
  document.body.append(element);
  return element;
}

async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

describe("native command focus", () => {
  test("does not treat the document body as a trigger", () => {
    document.body.focus();
    expect(activeFocusElement()).toBeNull();

    const trigger = button("trigger");
    trigger.focus();
    expect(activeFocusElement()).toBe(trigger);
  });

  test("restores a connected trigger only when the chooser leaves focus on the body", async () => {
    const trigger = button("trigger");
    const fallback = button("fallback");
    document.body.focus();

    restoreFocusAfterNativeCommand(trigger, fallback);
    await nextFrame();
    expect(document.activeElement).toBe(trigger);

    const newOwner = button("new-owner");
    newOwner.focus();
    restoreFocusAfterNativeCommand(trigger, fallback);
    await nextFrame();
    expect(document.activeElement).toBe(newOwner);
  });

  test("falls back when the recorded trigger disconnected", async () => {
    const trigger = button("trigger");
    const fallback = button("fallback");
    trigger.remove();
    document.body.focus();

    expect(focusConnectedElement(trigger)).toBe(false);
    restoreFocusAfterNativeCommand(trigger, fallback);
    await nextFrame();
    expect(document.activeElement).toBe(fallback);
  });
});
