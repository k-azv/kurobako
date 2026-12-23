import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { registerCleanup, runRegisteredCleanups } from "../setup";

const IMPLICIT_ROLE_SELECTORS: Record<string, string> = {
  button: 'button, input[type="button"], input[type="submit"], input[type="reset"]',
  checkbox: 'input[type="checkbox"]',
  combobox: "select",
  dialog: "dialog",
  heading: "h1, h2, h3, h4, h5, h6",
  img: "img",
  link: "a[href]",
  list: "ul, ol",
  listitem: "li",
  option: "option",
  radio: 'input[type="radio"]',
  textbox: 'textarea, input:not([type]), input[type="text"], input[type="search"]',
};

export interface RenderedView {
  container: HTMLDivElement;
  rerender: (ui: ReactElement) => Promise<void>;
  unmount: () => Promise<void>;
  byTestID: <ElementType extends HTMLElement = HTMLElement>(testID: string) => ElementType;
  queryTestID: <ElementType extends HTMLElement = HTMLElement>(
    testID: string,
  ) => ElementType | null;
  byRole: <ElementType extends HTMLElement = HTMLElement>(
    role: string,
    name?: string | RegExp,
  ) => ElementType;
  queryRole: <ElementType extends HTMLElement = HTMLElement>(
    role: string,
    name?: string | RegExp,
  ) => ElementType | null;
}

export interface ComposeIMEOptions {
  data?: string;
  update?: () => void;
  commit?: () => void;
}

export interface WaitForOptions {
  timeoutMs?: number;
  intervalMs?: number;
  label?: string;
}

function accessibleName(element: HTMLElement): string {
  const ariaLabel = element.getAttribute("aria-label");
  if (ariaLabel) return ariaLabel.trim();
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
      .filter(Boolean);
    if (parts.length > 0) return parts.join(" ");
  }
  return (element.getAttribute("title") ?? element.textContent ?? "").trim();
}

function findByRole<ElementType extends HTMLElement>(
  scope: ParentNode,
  role: string,
  name?: string | RegExp,
): ElementType | null {
  const implicit = IMPLICIT_ROLE_SELECTORS[role];
  const selector = implicit ? `[role="${role}"], ${implicit}` : `[role="${role}"]`;
  for (const element of Array.from(scope.querySelectorAll<ElementType>(selector))) {
    const explicit = element.getAttribute("role");
    if (explicit && explicit !== role) continue;
    if (name === undefined) return element;
    const label = accessibleName(element);
    if (typeof name === "string" ? label === name : name.test(label)) return element;
  }
  return null;
}

export async function cleanupDom(): Promise<void> {
  await runRegisteredCleanups();
}

export async function render(ui: ReactElement): Promise<RenderedView> {
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  let unmounted = false;
  let unregister = () => {};

  const unmount = async (): Promise<void> => {
    if (unmounted) return;
    unmounted = true;
    unregister();
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
    }
  };

  unregister = registerCleanup(unmount);
  try {
    await act(async () => root.render(ui));
  } catch (cause) {
    await unmount();
    throw cause;
  }

  const queryTestID = <ElementType extends HTMLElement = HTMLElement>(testID: string) =>
    container.querySelector<ElementType>(`[data-testid="${testID}"]`) ??
    document.querySelector<ElementType>(`[data-testid="${testID}"]`);

  const byTestID = <ElementType extends HTMLElement = HTMLElement>(testID: string): ElementType => {
    const found = queryTestID<ElementType>(testID);
    if (!found) throw new Error(`element with data-testid="${testID}" not found`);
    return found;
  };

  const queryRole = <ElementType extends HTMLElement = HTMLElement>(
    role: string,
    name?: string | RegExp,
  ) =>
    findByRole<ElementType>(container, role, name) ?? findByRole<ElementType>(document, role, name);

  const byRole = <ElementType extends HTMLElement = HTMLElement>(
    role: string,
    name?: string | RegExp,
  ): ElementType => {
    const found = queryRole<ElementType>(role, name);
    if (!found) {
      throw new Error(
        `element with role="${role}"${name === undefined ? "" : ` and name ${String(name)}`} not found`,
      );
    }
    return found;
  };

  return {
    container,
    rerender: async (next: ReactElement) => {
      await act(async () => root.render(next));
    },
    unmount,
    byTestID,
    queryTestID,
    byRole,
    queryRole,
  };
}

export async function click(target: Element): Promise<void> {
  await act(async () => {
    if (target instanceof HTMLElement) target.click();
    else target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

export async function pressKey(
  target: EventTarget,
  key: string,
  options: KeyboardEventInit = {},
): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...options }),
    );
  });
}

export async function setInput(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    if (setter) setter.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

export async function dispatchPointer(
  target: EventTarget,
  type: string,
  init: PointerEventInit & MouseEventInit = {},
): Promise<void> {
  await act(async () => {
    const eventInit = { bubbles: true, cancelable: true, button: 0, ...init };
    let event: Event;
    if (typeof PointerEvent === "function") {
      event = new PointerEvent(type, eventInit);
    } else {
      event = new MouseEvent(type, eventInit);
      if (init.pointerId !== undefined) {
        Object.defineProperty(event, "pointerId", { value: init.pointerId });
      }
    }
    target.dispatchEvent(event);
  });
}

export async function composeIME(
  target: HTMLElement,
  options: ComposeIMEOptions = {},
): Promise<void> {
  await act(async () => {
    target.focus();
    target.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    options.update?.();
    if (options.data !== undefined) {
      target.dispatchEvent(
        new CompositionEvent("compositionupdate", { bubbles: true, data: options.data }),
      );
    }
  });
  await act(async () => {
    options.commit?.();
    target.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data: options.data ?? "" }),
    );
  });
  await flushMicrotasks();
}

export async function flushMicrotasks(turns = 1): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

export async function waitFor(
  condition: () => boolean,
  options: WaitForOptions | string = {},
): Promise<void> {
  const resolved = typeof options === "string" ? { label: options } : options;
  const deadline = Date.now() + (resolved.timeoutMs ?? 3000);
  const intervalMs = resolved.intervalMs ?? 15;
  while (Date.now() < deadline) {
    if (condition()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    });
  }
  if (condition()) return;
  throw new Error(`timed out waiting for ${resolved.label ?? "condition"}`);
}
