import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";

let ConfigurationReferences: typeof import("@/features/configuration/configurationReferences").ConfigurationReferences;
type ConfigurationReferencesProps = import("@/features/configuration/configurationReferences").ConfigurationReferencesProps;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ ConfigurationReferences } = await import(
    "@/features/configuration/configurationReferences"
  ));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function referenceProps(
  overrides: Partial<ConfigurationReferencesProps> = {},
): ConfigurationReferencesProps {
  return {
    dropHover: false,
    readOnly: false,
    setDropHover: () => {},
    addBrowserFile: async () => {},
    addLocalPath: async () => {},
    active: { current: true },
    nodeDeleted: { current: false },
    setError: () => {},
    setPickerOpen: () => {},
    mediaSlots: [],
    sensors: [],
    dragStart: () => {},
    dragEnd: () => {},
    setActiveSlot: () => {},
    slotKind: () => "image",
    suspended: false,
    imageSlots: [],
    roles: ["first_frame"],
    roleKinds: {},
    orderedImageMode: false,
    changeReferenceRole: () => {},
    removeReferenceSlot: () => {},
    activeSlotValue: undefined,
    ...overrides,
  };
}

async function renderProps(props: ConfigurationReferencesProps) {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  let root: Root | undefined = createRoot(container);
  await act(async () => root!.render(<ConfigurationReferences {...props} />));
  return {
    unmount: async () => {
      await act(async () => root?.unmount());
      root = undefined;
      container.remove();
    },
  };
}

describe("configuration reference entry", () => {
  test("opens the picker at full quota instead of rejecting the entry", async () => {
    const setPickerOpen = mock(() => {});
    const setError = mock(() => {});
    const rendered = await renderProps(referenceProps({ setPickerOpen, setError }));
    try {
      const button = document.querySelector<HTMLButtonElement>(
        '[aria-label="添加参考素材"]',
      )!;
      await act(async () => button.click());

      expect(setPickerOpen).toHaveBeenCalledWith(true);
      expect(setError).not.toHaveBeenCalled();
    } finally {
      await rendered.unmount();
    }
  });

  test("keeps the entry disabled in a read-only configuration", async () => {
    const setPickerOpen = mock(() => {});
    const rendered = await renderProps(referenceProps({ readOnly: true, setPickerOpen }));
    try {
      const button = document.querySelector<HTMLButtonElement>(
        '[aria-label="添加参考素材"]',
      )!;
      expect(button.disabled).toBe(true);
      await act(async () => button.click());
      expect(setPickerOpen).not.toHaveBeenCalled();
    } finally {
      await rendered.unmount();
    }
  });
});
