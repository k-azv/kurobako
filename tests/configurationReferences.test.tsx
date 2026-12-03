import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";

let renderConfigurationReferences: typeof import("@/features/configuration/configurationReferences").renderConfigurationReferences;
type RenderConfigurationReferencesProps = Parameters<typeof renderConfigurationReferences>[0];

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ renderConfigurationReferences } = await import(
    "@/features/configuration/configurationReferences"
  ));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function referenceProps(
  overrides: Partial<RenderConfigurationReferencesProps> = {},
): RenderConfigurationReferencesProps {
  return {
    dropHover: false,
    readOnly: false,
    setDropHover: () => {},
    addBrowserFile: async () => {},
    addLocalPath: async () => {},
    active: { current: true },
    nodeDeleted: { current: false },
    setError: () => {},
    acceptedKinds: new Set(["image"]),
    remainingAcceptedKinds: [],
    referenceError: () => "该输入模式最多支持 1 个图片参考",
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
    changeReferenceRole: () => undefined,
    removeReferenceSlot: () => undefined,
    activeSlotValue: undefined,
    ...overrides,
  };
}

async function renderProps(props: RenderConfigurationReferencesProps) {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  let root: Root | undefined = createRoot(container);
  await act(async () => root!.render(renderConfigurationReferences(props)));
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
