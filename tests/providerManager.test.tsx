import { expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, StrictMode } from "react";
import type { Root } from "react-dom/client";
import type { ProviderSummary } from "@/mygo";

interface ProviderManagerHarness {
  open: () => Promise<void>;
  openOther: () => Promise<void>;
  hideEntry: () => Promise<void>;
  flush: () => Promise<void>;
  unmount: () => Promise<void>;
}

function provider(overrides: Partial<ProviderSummary>): ProviderSummary {
  return {
    id: "provider-a",
    name: "服务商 A",
    track: "text",
    preset_id: "",
    site_id: "",
    protocol: "openai",
    base_url: "https://a.example/v1",
    has_api_key: true,
    api_key_masked: "sk-••••",
    effective_base_url: "https://a.example/v1",
    manual_models: [],
    discovered_models: [],
    models: ["model-a"],
    locked_by_tasks: false,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

const providerA = provider({ id: "provider-a" });
const providerB = provider({
  id: "provider-b",
  name: "服务商 B",
  base_url: "https://b.example/v1",
  effective_base_url: "https://b.example/v1",
  has_api_key: false,
  api_key_masked: "",
  models: ["model-b"],
});

async function mountProviderManager(
  handleCall: (method: string, args: unknown[]) => unknown,
  onClose: () => void = () => {},
): Promise<ProviderManagerHarness> {
  GlobalRegistrator.register();
  const globals = Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    mygo: {
      call: async (method: string, ...args: unknown[]) => handleCall(method, args),
      on: () => () => {},
    },
  });
  let root: Root | undefined;
  let disposed = false;

  try {
    const { createRoot } = await import("react-dom/client");
    const { ProviderManagerProvider, useProviderManager } =
      await import("@/features/providers/ProviderManagerContext");

    function Entry() {
      const { openProviderManager } = useProviderManager();
      return <button onClick={() => openProviderManager({ onClose })}>打开</button>;
    }

    const container = document.body.appendChild(document.createElement("div"));
    const testRoot = createRoot(container);
    root = testRoot;
    await act(async () => {
      testRoot.render(
        <StrictMode>
          <ProviderManagerProvider>
            <Entry />
            <Entry />
          </ProviderManagerProvider>
        </StrictMode>,
      );
    });

    return {
      open: async () => {
        await act(async () => container.querySelectorAll("button")[0]!.click());
        await flush();
      },
      openOther: async () => {
        await act(async () => container.querySelectorAll("button")[1]!.click());
        await flush();
      },
      hideEntry: async () => {
        await act(async () => {
          testRoot.render(
            <StrictMode>
              <ProviderManagerProvider />
            </StrictMode>,
          );
        });
      },
      flush,
      unmount: async () => {
        if (disposed) return;
        disposed = true;
        try {
          await act(async () => testRoot.unmount());
        } finally {
          container.remove();
          Reflect.deleteProperty(globals, "mygo");
          Reflect.deleteProperty(globals, "IS_REACT_ACT_ENVIRONMENT");
          await GlobalRegistrator.unregister();
        }
      },
    };
  } catch (cause) {
    if (!disposed) {
      disposed = true;
      await act(async () => root?.unmount());
      Reflect.deleteProperty(globals, "mygo");
      Reflect.deleteProperty(globals, "IS_REACT_ACT_ENVIRONMENT");
      await GlobalRegistrator.unregister();
    }
    throw cause;
  }
}

function element(testID: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
  if (!found) throw new Error(`missing ${testID}`);
  return found;
}

function input(testID: string): HTMLInputElement {
  const found = element(testID);
  if (!(found instanceof HTMLInputElement)) throw new Error(`${testID} is not an input`);
  return found;
}

async function click(testID: string): Promise<void> {
  await act(async () => element(testID).click());
}

async function setValue(testID: string, value: string): Promise<void> {
  const target = input(testID);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEscape(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function openDialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    '[data-testid="provider-manager-dialog"][data-open]',
  );
}

function dirtyDialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="provider-dirty-dialog"][data-open]');
}

test("provider manager stays open, calls onClose, and closes when its owner unmounts", async () => {
  const onClose = mock(() => {});
  const harness = await mountProviderManager(() => [], onClose);
  try {
    await harness.open();
    expect(openDialog()).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await click("provider-close-button");
    expect(openDialog()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    await harness.open();
    expect(openDialog()).not.toBeNull();
    await harness.hideEntry();
    expect(document.querySelector('[data-testid="provider-manager-dialog"]')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await harness.unmount();
  }
});

test("dirty provider session blocks switching and Escape closes only the guard", async () => {
  const providers = [providerA, providerB];
  const harness = await mountProviderManager((method) => {
    if (method === "Generation.ListProviders") return providers;
    throw new Error(`unexpected call ${method}`);
  });

  try {
    await harness.open();
    await click("provider-item-provider-a");
    expect(input("provider-name-input").value).toBe("服务商 A");

    await setValue("provider-name-input", "服务商 A 修改");
    await setValue("provider-api-key-input", "sk-unsaved");
    await setValue("provider-manual-model-input", "manual-model");
    await click("provider-add-manual-model");

    await click("provider-item-provider-b");
    expect(dirtyDialog()).not.toBeNull();
    expect(openDialog()).not.toBeNull();
    expect(input("provider-name-input").value).toBe("服务商 A 修改");
    expect(input("provider-api-key-input").value).toBe("sk-unsaved");
    expect(input("provider-manual-model-input").value).toBe("");
    expect(document.body.textContent).toContain("manual-model");

    await pressEscape(dirtyDialog()!);
    expect(dirtyDialog()).toBeNull();
    expect(openDialog()).not.toBeNull();
    expect(input("provider-name-input").value).toBe("服务商 A 修改");
    expect(input("provider-api-key-input").value).toBe("sk-unsaved");

    await click("provider-item-provider-b");
    expect(dirtyDialog()).not.toBeNull();
    await click("provider-dirty-discard");
    expect(dirtyDialog()).toBeNull();
    expect(openDialog()).not.toBeNull();
    expect(input("provider-name-input").value).toBe("服务商 B");
    expect(input("provider-api-key-input").value).toBe("");
  } finally {
    await harness.unmount();
  }
});

test("switching provider manager owners keeps the dirty session until discard", async () => {
  const providers = [providerA, providerB];
  const harness = await mountProviderManager((method) => {
    if (method === "Generation.ListProviders") return providers;
    throw new Error(`unexpected call ${method}`);
  });

  try {
    await harness.open();
    await click("provider-item-provider-a");
    await setValue("provider-name-input", "入口切换前未保存");

    await harness.openOther();
    expect(dirtyDialog()).not.toBeNull();
    expect(openDialog()).not.toBeNull();
    expect(input("provider-name-input").value).toBe("入口切换前未保存");

    await click("provider-dirty-continue");
    await harness.openOther();
    expect(dirtyDialog()).not.toBeNull();
    await click("provider-dirty-discard");
    expect(dirtyDialog()).toBeNull();
    expect(openDialog()).not.toBeNull();
    expect(input("provider-name-input").value).toBe("");
  } finally {
    await harness.unmount();
  }
});

test("dirty detection covers connection, key, and manual model fields", async () => {
  const providers = [providerA, providerB];
  const harness = await mountProviderManager((method) => {
    if (method === "Generation.ListProviders") return providers;
    throw new Error(`unexpected call ${method}`);
  });

  const expectGuardFor = async (mutate: () => Promise<void>) => {
    await click("provider-item-provider-a");
    await mutate();
    await click("provider-item-provider-b");
    expect(dirtyDialog()).not.toBeNull();
    await click("provider-dirty-discard");
    expect(input("provider-name-input").value).toBe("服务商 B");
  };

  try {
    await harness.open();
    await expectGuardFor(() => setValue("provider-name-input", "名称已修改"));
    await expectGuardFor(() => setValue("provider-base-url-input", "https://changed.example/v1"));
    await expectGuardFor(async () => {
      await setValue("provider-manual-model-input", "manual-model");
      await click("provider-add-manual-model");
    });
    await expectGuardFor(() => setValue("provider-api-key-input", "sk-unsaved"));
    await expectGuardFor(async () => {
      await click("provider-clear-key");
    });
    await expectGuardFor(() => setValue("provider-manual-model-input", "unsubmitted-model"));

    await click("provider-item-provider-a");
    await click("provider-item-provider-b");
    expect(dirtyDialog()).toBeNull();
    expect(input("provider-name-input").value).toBe("服务商 B");
  } finally {
    await harness.unmount();
  }
});

test("catalog refresh does not replace the dirty comparison baseline", async () => {
  let providers = [providerA, providerB];
  const harness = await mountProviderManager((method) => {
    if (method === "Generation.ListProviders") return providers;
    throw new Error(`unexpected call ${method}`);
  });

  try {
    await harness.open();
    await click("provider-item-provider-a");
    await setValue("provider-name-input", "本地未保存名称");
    providers = [
      { ...providerA, name: "目录刷新后的名称", base_url: "https://refreshed.example/v1" },
      providerB,
    ];
    await act(async () => window.dispatchEvent(new Event("focus")));
    await harness.flush();

    expect(input("provider-name-input").value).toBe("本地未保存名称");
    await click("provider-item-provider-b");
    expect(dirtyDialog()).not.toBeNull();
    await click("provider-dirty-discard");

    providers = [
      providers[0]!,
      { ...providerB, base_url: "https://b-refreshed.example/v1" },
    ];
    await act(async () => window.dispatchEvent(new Event("focus")));
    await harness.flush();
    await click("provider-item-provider-a");
    expect(dirtyDialog()).toBeNull();
    expect(input("provider-name-input").value).toBe("目录刷新后的名称");
  } finally {
    await harness.unmount();
  }
});

test("save in flight locks session controls and successful save clears dirty state", async () => {
  const save = Promise.withResolvers<ProviderSummary>();
  let providers = [providerA, providerB];
  const harness = await mountProviderManager((method) => {
    if (method === "Generation.ListProviders") return providers;
    if (method === "Generation.UpdateProvider") return save.promise;
    throw new Error(`unexpected call ${method}`);
  });

  try {
    await harness.open();
    await click("provider-item-provider-a");
    await setValue("provider-name-input", "服务商 A 已保存");
    await click("provider-save-button");

    expect(input("provider-name-input").disabled).toBe(true);
    expect(input("provider-base-url-input").disabled).toBe(true);
    expect(input("provider-api-key-input").disabled).toBe(true);
    expect(input("provider-manual-model-input").disabled).toBe(true);
    expect((element("provider-new-button") as HTMLButtonElement).disabled).toBe(true);
    expect((element("provider-item-provider-b") as HTMLButtonElement).disabled).toBe(true);
    expect((element("provider-close-button") as HTMLButtonElement).disabled).toBe(true);

    const saved = { ...providerA, name: "服务商 A 已保存", updated_at: 2 };
    providers = [saved, providerB];
    await act(async () => save.resolve(saved));
    await harness.flush();
    expect(input("provider-name-input").value).toBe("服务商 A 已保存");
    expect(input("provider-name-input").disabled).toBe(false);

    await click("provider-item-provider-b");
    expect(dirtyDialog()).toBeNull();
    expect(input("provider-name-input").value).toBe("服务商 B");
  } finally {
    await harness.unmount();
  }
});

test("reload, new, and close confirm dirty edits before resetting", async () => {
  const providers = [providerA, providerB];
  const onClose = mock(() => {});
  const harness = await mountProviderManager((method) => {
    if (method === "Generation.ListProviders") return providers;
    throw new Error(`unexpected call ${method}`);
  }, onClose);

  try {
    await harness.open();
    await click("provider-item-provider-a");
    await setValue("provider-name-input", "未保存修改");

    await click("provider-item-provider-a");
    expect(dirtyDialog()).not.toBeNull();
    await click("provider-dirty-continue");
    expect(dirtyDialog()).toBeNull();
    expect(input("provider-name-input").value).toBe("未保存修改");

    await click("provider-edit-shortcut");
    expect(dirtyDialog()).not.toBeNull();
    await click("provider-dirty-discard");
    expect(input("provider-name-input").value).toBe("服务商 A");

    await setValue("provider-name-input", "再次修改");
    await click("provider-new-button");
    expect(dirtyDialog()).not.toBeNull();
    await click("provider-dirty-continue");
    expect(dirtyDialog()).toBeNull();
    expect(openDialog()).not.toBeNull();
    expect(input("provider-name-input").value).toBe("再次修改");

    await click("provider-new-button");
    expect(dirtyDialog()).not.toBeNull();
    await click("provider-dirty-discard");
    expect(input("provider-name-input").value).toBe("");
    expect(document.body.textContent).toContain("新建服务商");

    await setValue("provider-name-input", "新建会话未保存");
    await click("provider-close-button");
    expect(dirtyDialog()).not.toBeNull();
    await pressEscape(dirtyDialog()!);
    expect(dirtyDialog()).toBeNull();
    expect(openDialog()).not.toBeNull();
    expect(input("provider-name-input").value).toBe("新建会话未保存");

    await pressEscape(document.body);
    expect(dirtyDialog()).not.toBeNull();
    await pressEscape(dirtyDialog()!);
    expect(dirtyDialog()).toBeNull();
    expect(openDialog()).not.toBeNull();
    expect(input("provider-name-input").value).toBe("新建会话未保存");

    await click("provider-close-button");
    await click("provider-dirty-discard");
    expect(openDialog()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    await harness.open();
    expect(openDialog()).not.toBeNull();
    expect(input("provider-name-input").value).toBe("");
    await click("provider-item-provider-b");
    expect(dirtyDialog()).toBeNull();
    expect(input("provider-name-input").value).toBe("服务商 B");
  } finally {
    await harness.unmount();
  }
});

test("deleting the current provider resets dirty state without a form guard", async () => {
  let providers = [providerA, providerB];
  const harness = await mountProviderManager((method) => {
    if (method === "Generation.ListProviders") return providers;
    if (method === "Generation.DeleteProvider") {
      providers = [providerB];
      return undefined;
    }
    throw new Error(`unexpected call ${method}`);
  });

  try {
    await harness.open();
    await click("provider-item-provider-a");
    await setValue("provider-name-input", "即将删除的未保存名称");
    await click("provider-delete-button");
    expect(element("provider-delete-button").textContent).toContain("确认删除");
    await click("provider-delete-button");
    await harness.flush();

    expect(dirtyDialog()).toBeNull();
    expect(input("provider-name-input").value).toBe("");
    expect(document.body.textContent).toContain("新建服务商");
    await click("provider-item-provider-b");
    expect(dirtyDialog()).toBeNull();
    expect(input("provider-name-input").value).toBe("服务商 B");
  } finally {
    await harness.unmount();
  }
});
