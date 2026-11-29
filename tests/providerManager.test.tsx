import { expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, StrictMode } from "react";
import type { Root } from "react-dom/client";

test("provider manager stays open, calls onClose, and closes when its owner unmounts", async () => {
  GlobalRegistrator.register();
  const globals = Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    mygo: { call: async () => [], on: () => () => {} },
  });
  let root: Root | undefined;

  try {
    const { createRoot } = await import("react-dom/client");
    const { ProviderManagerProvider, useProviderManager } =
      await import("@/features/providers/ProviderManagerContext");
    const onClose = mock(() => {});

    function Entry() {
      const { openProviderManager } = useProviderManager();
      return <button onClick={() => openProviderManager({ onClose })}>打开</button>;
    }

    const container = document.body.appendChild(document.createElement("div"));
    const testRoot = createRoot(container);
    root = testRoot;
    const render = (showEntry: boolean) =>
      act(async () => {
        testRoot.render(
          <StrictMode>
            <ProviderManagerProvider>{showEntry && <Entry />}</ProviderManagerProvider>
          </StrictMode>,
        );
      });
    const openDialog = () =>
      document.querySelector('[data-testid="provider-manager-dialog"][data-open]');

    await render(true);
    await act(async () => container.querySelector("button")!.click());
    expect(openDialog()).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () =>
      openDialog()!
        .querySelector<HTMLButtonElement>('button[aria-label="关闭服务商管理"]')!
        .click(),
    );
    expect(openDialog()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => container.querySelector("button")!.click());
    expect(openDialog()).not.toBeNull();
    await render(false);
    expect(document.querySelector('[data-testid="provider-manager-dialog"]')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      Reflect.deleteProperty(globals, "mygo");
      Reflect.deleteProperty(globals, "IS_REACT_ACT_ENVIRONMENT");
      await GlobalRegistrator.unregister();
    }
  }
});
