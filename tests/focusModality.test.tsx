import { describe, expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { InlineNameInput } from "@/features/library/InlineNameInput";
import { ProjectHome } from "@/features/projects/ProjectHome";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import type { Project } from "@/mygo";
import {
  FOCUS_MODALITY_ATTR,
  enterKeyboardFocusModality,
  getFocusModality,
  installFocusModalityTracking,
} from "@/lib/focusModality";
import { flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { makeProject, makeProvider } from "./helpers/factories";
import { registerCleanup } from "./setup";

function track(): () => void {
  const uninstall = installFocusModalityTracking(window);
  registerCleanup(uninstall);
  return uninstall;
}

const modality = () => getFocusModality(document);
const element = (tag: string, init: Record<string, unknown> = {}): HTMLElement =>
  Object.assign(document.createElement(tag), init);

async function fire(target: EventTarget, event: Event): Promise<void> {
  await act(async () => {
    target.dispatchEvent(event);
  });
}

const keydown = (key: string, init: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
const keydownWithKeyCode = (key: string, keyCode: number): KeyboardEvent => {
  const event = keydown(key);
  Object.defineProperty(event, "keyCode", { get: () => keyCode });
  return event;
};
const mouse = (type: string) => new MouseEvent(type, { bubbles: true, cancelable: true });

async function mouseClick(target: Element): Promise<void> {
  await fire(target, mouse("pointerdown"));
  await fire(target, mouse("mousedown"));
  await fire(target, mouse("click"));
  await flushMicrotasks();
}

describe("focus modality tracking", () => {
  test("defaults to pointer and removes the attribute when uninstalled", () => {
    const uninstall = track();
    expect(modality()).toBe("pointer");
    enterKeyboardFocusModality();
    expect(modality()).toBe("keyboard");
    uninstall();
    expect(document.documentElement.hasAttribute(FOCUS_MODALITY_ATTR)).toBe(false);
    expect(modality()).toBe("pointer");
  });

  test("switches to keyboard on navigation keys and back on pointer presses", async () => {
    track();
    const target = element("button");
    document.body.append(target);
    for (const key of ["Tab", "Escape", "ContextMenu", "F10", "Enter", "ArrowDown", " "]) {
      await fire(target, keydown(key));
      expect(modality()).toBe("keyboard");
      await fire(window, mouse("pointerdown"));
      expect(modality()).toBe("pointer");
    }
    for (const type of ["pointerdown", "mousedown", "touchstart"]) {
      enterKeyboardFocusModality();
      await fire(window, new Event(type, { bubbles: true, cancelable: true }));
      expect(modality()).toBe("pointer");
    }
    enterKeyboardFocusModality();
    await fire(target, mouse("pointermove"));
    expect(modality()).toBe("keyboard");
  });

  test("ignores modifier keys, shortcuts, and IME composition", async () => {
    track();
    const target = element("button");
    document.body.append(target);
    const ignored = [
      "Shift",
      "Control",
      "Alt",
      "Meta",
      "AltGraph",
      "CapsLock",
      "NumLock",
      "ScrollLock",
      "Fn",
      "Super",
      "Hyper",
      "OS",
      "Dead",
      "Process",
      "Unidentified",
    ];
    for (const key of ignored) {
      await fire(target, keydown(key));
      expect([key, modality()]).toEqual([key, "pointer"]);
    }
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      await fire(target, keydown("k", init));
      expect(modality()).toBe("pointer");
    }
    await fire(target, keydown("Enter", { isComposing: true }));
    expect(modality()).toBe("pointer");
    await fire(target, keydownWithKeyCode("Enter", 229));
    expect(modality()).toBe("pointer");
  });

  test("keeps text editing keys inside text controls out of keyboard modality", async () => {
    track();
    const input = element("input") as HTMLInputElement;
    const box = element("div", { role: "combobox" });
    const comboboxInput = element("input") as HTMLInputElement;
    box.append(comboboxInput);
    document.body.append(input, box);

    for (const key of ["a", "Backspace", "ArrowDown", "Home", "End", "Enter"]) {
      await fire(input, keydown(key));
      expect([key, modality()]).toEqual([key, "pointer"]);
    }
    for (const key of ["Tab", "Escape", "ContextMenu"]) {
      await fire(input, keydown(key));
      expect([key, modality()]).toEqual([key, "keyboard"]);
      await fire(window, mouse("pointerdown"));
    }
    await fire(input, keydown("F10", { shiftKey: true }));
    expect(modality()).toBe("keyboard");
    await fire(window, mouse("pointerdown"));

    for (const key of ["ArrowDown", "ArrowUp", "Enter"]) {
      await fire(comboboxInput, keydown(key));
      expect([key, modality()]).toEqual([key, "keyboard"]);
      await fire(window, mouse("pointerdown"));
    }
    await fire(comboboxInput, keydown("Enter", { isComposing: true }));
    expect(modality()).toBe("pointer");
    await fire(comboboxInput, keydownWithKeyCode("Enter", 229));
    expect(modality()).toBe("pointer");
    for (const key of ["a", "ArrowLeft", "Home", "End"]) {
      await fire(comboboxInput, keydown(key));
      expect([key, modality()]).toEqual([key, "pointer"]);
    }

    const editable = element("div", { contentEditable: "true" });
    document.body.append(editable);
    await fire(editable, keydown("a"));
    expect(modality()).toBe("pointer");
    await fire(editable, keydown("Tab"));
    expect(modality()).toBe("keyboard");
  });
});

const provider = () => makeProvider({ id: "provider-a", name: "供应商 A" });

async function mountProviderTrigger(): Promise<() => Promise<void>> {
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  const call = async (method: string) => {
    if (method === "Generation.GetProvidersState") {
      return { status: "ready", providers: [provider()] };
    }
    if (method === "Generation.GetRegistryCatalog") {
      return { presets: [], builtin_media_models: [], media_protocols: [], llm_protocols: [] };
    }
    throw new Error(`unexpected call ${method}`);
  };
  Object.assign(globalThis, { mygo: { call, on: () => () => {} } });
  function Entry() {
    const { openSettings } = useSettingsModalActions();
    return <button onClick={() => openSettings({ section: "providers" })}>打开供应商</button>;
  }
  const view = await render(
    <SettingsModalProvider>
      <Entry />
    </SettingsModalProvider>,
  );
  return async () => {
    await view.unmount();
  };
}

const dirtyDialogOpen = () =>
  document.querySelector<HTMLElement>('[data-testid="providers-dirty-dialog"]') !== null;
const activeTestID = () => document.activeElement?.getAttribute("data-testid");

describe("focus modality in dialogs and inline rename", () => {
  test("pointer-opened dirty confirmation keeps focus without a keyboard ring and Tab restores it", async () => {
    track();
    const unmount = await mountProviderTrigger();
    const trigger = document.querySelector("button")!;
    await mouseClick(trigger);
    await waitFor(
      () => document.querySelector('[data-testid="settings-providers-pane"]') !== null,
      "settings providers pane open",
    );
    const name = document.querySelector<HTMLInputElement>('[data-testid="providers-name-input"]')!;
    await setInput(name, "未保存的名称");
    const newButton = document.querySelector<HTMLElement>('[data-testid="providers-add-button"]')!;
    await mouseClick(newButton);
    await waitFor(dirtyDialogOpen, "dirty dialog open");

    expect(modality()).toBe("pointer");
    expect(activeTestID()).toBe("providers-dirty-continue");

    await pressKey(document.activeElement!, "Escape");
    await flushMicrotasks();
    expect(dirtyDialogOpen()).toBe(false);
    expect(modality()).toBe("keyboard");

    await mouseClick(newButton);
    await waitFor(dirtyDialogOpen, "dirty dialog reopen");
    expect(modality()).toBe("pointer");
    expect(activeTestID()).toBe("providers-dirty-continue");
    await pressKey(document.activeElement!, "Tab");
    expect(modality()).toBe("keyboard");
    await unmount();
  });

  test("IME Enter keeps pointer modality while a committed rename switches to keyboard", async () => {
    track();
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    const projects: Project[] = [makeProject({ id: "alpha", name: "Alpha 街道" })];
    const call = async (method: string, ...args: unknown[]) => {
      if (method === "Projects.ListProjects") return structuredClone(projects);
      if (method === "Projects.RenameProject") {
        const target = projects.find((item) => item.id === args[0])!;
        target.name = String(args[1]);
        return structuredClone(target);
      }
      throw new Error(`unexpected call ${method}`);
    };
    Object.assign(globalThis, { mygo: { call, on: () => () => {} } });
    const view = await render(
      <SettingsModalProvider>
        <ProjectHome />
      </SettingsModalProvider>,
    );
    await waitFor(
      () => document.querySelector('[data-testid="project-list"]') !== null,
      "project list",
    );
    await mouseClick(document.querySelector('[data-testid="project-card-more-alpha"]')!);
    await waitFor(
      () => document.querySelector('[data-testid="project-context-rename"]') !== null,
      "project card menu",
    );
    await mouseClick(document.querySelector('[data-testid="project-context-rename"]')!);
    await waitFor(
      () => document.querySelector('[data-testid="rename-project-input-alpha"]') !== null,
      "rename input",
    );
    const input = document.querySelector<HTMLInputElement>(
      '[data-testid="rename-project-input-alpha"]',
    )!;
    await waitFor(() => document.activeElement === input, "rename input focus");
    expect(modality()).toBe("pointer");
    await setInput(input, "Alpha 新名");

    await pressKey(input, "Enter", { isComposing: true });
    expect(modality()).toBe("pointer");
    expect(document.querySelector('[data-testid="rename-project-input-alpha"]')).toBe(input);

    await pressKey(input, "Enter");
    expect(modality()).toBe("keyboard");
    await waitFor(
      () => document.querySelector('[data-testid="rename-project-input-alpha"]') === null,
      "rename committed",
    );
    await waitFor(
      () => document.activeElement === document.querySelector('[data-testid="open-project-alpha"]'),
      "focus restored to card",
    );
    expect(projects[0]!.name).toBe("Alpha 新名");
    await view.unmount();
  });

  test("InlineNameInput ignores IME Enter and commits a plain Enter into keyboard modality", async () => {
    track();
    const onCommit = mock(() => {});
    const onCancel = mock(() => {});
    const view = await render(
      <InlineNameInput initialValue="Alpha" onCommit={onCommit} onCancel={onCancel} />,
    );
    const input = view.container.querySelector("input")!;
    await waitFor(() => document.activeElement === input, "inline rename input focus");
    expect(modality()).toBe("pointer");
    await setInput(input, "Beta");

    await pressKey(input, "Enter", { isComposing: true });
    expect(onCommit).not.toHaveBeenCalled();
    expect(modality()).toBe("pointer");
    expect(view.container.querySelector("input")).toBe(input);

    await fire(input, keydownWithKeyCode("Enter", 229));
    expect(onCommit).not.toHaveBeenCalled();
    expect(modality()).toBe("pointer");

    await pressKey(input, "Enter");
    expect(onCommit).toHaveBeenCalledWith("Beta");
    expect(onCancel).not.toHaveBeenCalled();
    expect(modality()).toBe("keyboard");
    await view.unmount();
  });
});

describe("focus ring style guard", () => {
  const stylesDir = join(import.meta.dir, "../src/styles");
  const stylesheetNames = readdirSync(stylesDir).filter((name) => name.endsWith(".css"));

  test("limits bare :focus-visible selectors to the pointer-state suppression rule", () => {
    const violations = stylesheetNames.flatMap((file) =>
      readFileSync(join(stylesDir, file), "utf8")
        .split("\n")
        .flatMap((line, index) => {
          if (!line.includes(":focus-visible")) return [];
          if (
            file === "tokens.css" &&
            line.includes(':root:not([data-focus-modality="keyboard"])')
          ) {
            return [];
          }
          return [`${file}:${index + 1}: ${line.trim()}`];
        }),
    );
    expect(violations).toEqual([]);
  });

  test("gates the version thumbnail focus ring on keyboard modality", () => {
    const css = readFileSync(join(stylesDir, "ui-primitives.css"), "utf8");
    expect(css).toContain(
      ':where(:root[data-focus-modality="keyboard"]) .version-thumbnail:focus-within::before',
    );
    const baseCss = readFileSync(join(stylesDir, "tokens.css"), "utf8");
    expect(baseCss).toContain(':where(:root:not([data-focus-modality="keyboard"]) :focus)');
    expect(baseCss).toContain(':where(:root:not([data-focus-modality="keyboard"]) :focus-visible)');
  });
});
