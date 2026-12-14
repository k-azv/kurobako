import { expect, mock, test } from "bun:test";
import { act, type ReactNode, StrictMode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { bridgeResourceChangesToQueries, createAppQueryClient, queryKeys } from "@/api/queries";
import { useProviderManager } from "@/components/shared/providerManagerContext";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import { setLocaleForTest } from "@/lib/i18n";
import type { ProviderSummary } from "@/mygo";
import { click, composeIME, flushMicrotasks, pressKey, render, setInput } from "./helpers/dom";
import { makeProvider } from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const provA = makeProvider({
  id: "provider-a",
  name: "服务商 A",
  base_url: "https://a.example/v1",
});
const provB = makeProvider({
  id: "provider-b",
  name: "服务商 B",
  base_url: "https://b.example/v1",
  has_api_key: false,
  api_key_masked: "",
  models: ["model-b"],
});
const wrap = (node: ReactNode) => (
  <StrictMode>
    <ProviderManagerProvider>{node}</ProviderManagerProvider>
  </StrictMode>
);

async function mountPM(
  list: () => ProviderSummary[] = () => [provA, provB],
  extra: Record<string, (...args: unknown[]) => unknown> = {},
  onClose = () => {},
) {
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  const call = async (method: string, ...args: unknown[]) => {
    if (method === "Generation.ListProviders") return list();
    if (extra[method]) return extra[method](...args);
    throw new Error(`unexpected call ${method}`);
  };
  Object.assign(globalThis, { mygo: { call, on: () => () => {} } });
  function Entry() {
    const { openProviderManager } = useProviderManager();
    return <button onClick={() => openProviderManager({ onClose })}>打开</button>;
  }
  const tree = (
    <>
      <Entry />
      <Entry />
    </>
  );
  const view = await render(wrap(tree));
  const open = async (idx = 0) => {
    await click(view.container.querySelectorAll("button")[idx]!);
    await flushMicrotasks();
  };
  const go = (id: string) => click(view.byTestID(`provider-${id}`));
  const fill = (id: string, text: string) =>
    setInput(view.byTestID<HTMLInputElement>(`provider-${id}-input`), text);
  const val = (id: string) => view.byTestID<HTMLInputElement>(`provider-${id}-input`).value;
  const dlg = (id: string) =>
    document.querySelector<HTMLElement>(`[data-testid="provider-${id}-dialog"][data-open]`);
  const pick = (which: "a" | "b") => go(`item-provider-${which}`);
  const clean = (name: string) => expect([dlg("dirty"), val("name")]).toEqual([null, name]);
  const guardFlow = async (trigger: () => Promise<void>, resolve: string, name: string) => {
    await trigger();
    expect(dlg("dirty")).not.toBeNull();
    await go(resolve);
    clean(name);
  };
  const openA = async () => {
    await open(0);
    await pick("a");
  };
  const [modal, dirty] = [() => dlg("manager"), () => dlg("dirty")];
  return { ...view, open, go, fill, val, pick, clean, guardFlow, openA, modal, dirty };
}

test("provider manager stays open, calls onClose, and closes when its owner unmounts", async () => {
  const onClose = mock(() => {});
  const pm = await mountPM(() => [], {}, onClose);
  await pm.open();
  expect(pm.modal()).not.toBeNull();
  expect(onClose).not.toHaveBeenCalled();

  await pm.go("close-button");
  expect(pm.modal()).toBeNull();
  expect(onClose).toHaveBeenCalledTimes(1);

  await pm.open();
  expect(pm.modal()).not.toBeNull();
  await pm.rerender(wrap(null));
  expect(pm.queryTestID("provider-manager-dialog")).toBeNull();
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("dirty provider session blocks switching and Escape closes only the guard", async () => {
  const pm = await mountPM();
  await pm.openA();
  expect(pm.val("name")).toBe("服务商 A");
  await pm.fill("name", "服务商 A 修改");
  await pm.fill("api-key", "sk-unsaved");
  await pm.fill("manual-model", "manual-model");
  await pm.go("add-manual-model");
  await pm.pick("b");
  expect(pm.dirty()).not.toBeNull();
  expect(pm.val("name")).toBe("服务商 A 修改");
  expect(pm.val("api-key")).toBe("sk-unsaved");
  expect(pm.val("manual-model")).toBe("");
  expect(document.body.textContent).toContain("manual-model");

  await pressKey(pm.dirty()!, "Escape");
  expect(pm.dirty()).toBeNull();
  expect(pm.modal()).not.toBeNull();
  expect(pm.val("name")).toBe("服务商 A 修改");
  expect(pm.val("api-key")).toBe("sk-unsaved");

  await pm.guardFlow(() => pm.pick("b"), "dirty-discard", "服务商 B");
  expect(pm.modal()).not.toBeNull();
  expect(pm.val("api-key")).toBe("");
});

test("switching provider manager owners keeps the dirty session until discard", async () => {
  const pm = await mountPM();
  await pm.openA();
  await pm.fill("name", "入口切换前未保存");
  await pm.open(1);
  expect(pm.dirty()).not.toBeNull();
  expect(pm.val("name")).toBe("入口切换前未保存");
  await pm.go("dirty-continue");
  await pm.guardFlow(() => pm.open(1), "dirty-discard", "");
  expect(pm.modal()).not.toBeNull();
});

test("dirty detection covers connection, key, and manual model fields", async () => {
  const pm = await mountPM();
  const mutations = [
    () => pm.fill("name", "名称已修改"),
    () => pm.fill("base-url", "https://changed.example/v1"),
    () => pm.fill("manual-model", "manual-model").then(() => pm.go("add-manual-model")),
    () => pm.fill("api-key", "sk-unsaved"),
    () => pm.go("clear-key"),
    () => pm.fill("manual-model", "unsubmitted-model"),
  ];
  await pm.open();
  for (const mutate of mutations) {
    await pm.pick("a");
    await mutate();
    await pm.guardFlow(() => pm.pick("b"), "dirty-discard", "服务商 B");
  }
  await pm.pick("a");
  await pm.pick("b");
  pm.clean("服务商 B");
});

test("catalog refresh does not replace the dirty comparison baseline", async () => {
  let providers = [provA, provB];
  const pm = await mountPM(() => providers);
  await pm.openA();
  await pm.fill("name", "本地未保存名称");
  const nextA = { ...provA, name: "目录刷新后的名称", base_url: "https://refreshed.example/v1" };
  const focus = async () => {
    await act(async () => void window.dispatchEvent(new Event("focus")));
    await flushMicrotasks();
  };
  providers = [nextA, provB];
  await focus();
  expect(pm.val("name")).toBe("本地未保存名称");
  await pm.guardFlow(() => pm.pick("b"), "dirty-discard", "服务商 B");

  providers = [nextA, { ...provB, base_url: "https://b-refreshed.example/v1" }];
  await focus();
  await pm.pick("a");
  pm.clean("目录刷新后的名称");
});

test("save in flight locks session controls and successful save clears dirty state", async () => {
  const save = Promise.withResolvers<ProviderSummary>();
  let providers = [provA, provB];
  const pm = await mountPM(() => providers, { "Generation.UpdateProvider": () => save.promise });
  await pm.openA();
  await pm.fill("name", "服务商 A 已保存");
  await pm.go("save-button");
  const locked =
    "name-input base-url-input api-key-input manual-model-input new-button item-provider-b close-button";
  for (const id of locked.split(" "))
    expect(pm.byTestID<HTMLInputElement>(`provider-${id}`).disabled).toBe(true);
  const saved = { ...provA, name: "服务商 A 已保存", updated_at: 2 };
  providers = [saved, provB];
  await act(async () => save.resolve(saved));
  await flushMicrotasks();
  expect(pm.val("name")).toBe("服务商 A 已保存");
  expect(pm.byTestID<HTMLInputElement>("provider-name-input").disabled).toBe(false);
  await pm.pick("b");
  pm.clean("服务商 B");
});

test("reload, new, and close confirm dirty edits before resetting", async () => {
  const onClose = mock(() => {});
  const pm = await mountPM(() => [provA, provB], {}, onClose);
  await pm.openA();
  for (const [draft, trigger, res, expected] of [
    ["未保存修改", () => pm.pick("a"), "dirty-continue", "未保存修改"],
    [null, () => pm.go("edit-shortcut"), "dirty-discard", "服务商 A"],
    ["再次修改", () => pm.go("new-button"), "dirty-continue", "再次修改"],
    [null, () => pm.go("new-button"), "dirty-discard", ""],
  ] as const) {
    if (draft !== null) await pm.fill("name", draft);
    await pm.guardFlow(trigger, res, expected);
  }
  expect(document.body.textContent).toContain("新建服务商");

  await pm.fill("name", "新建会话未保存");
  const checkGuardClose = async (trigger: () => Promise<void>) => {
    await trigger();
    expect(pm.dirty()).not.toBeNull();
    await pressKey(pm.dirty()!, "Escape");
    expect(pm.dirty()).toBeNull();
    expect(pm.modal()).not.toBeNull();
    expect(pm.val("name")).toBe("新建会话未保存");
  };
  await checkGuardClose(() => pm.go("close-button"));
  await checkGuardClose(() => pressKey(document.body, "Escape"));
  await pm.go("close-button");
  await pm.go("dirty-discard");
  expect(pm.modal()).toBeNull();
  expect(onClose).toHaveBeenCalledTimes(1);

  await pm.open();
  expect(pm.val("name")).toBe("");
  await pm.pick("b");
  pm.clean("服务商 B");
});

test("deleting the current provider resets dirty state without a form guard", async () => {
  let providers = [provA, provB];
  const del = () => void (providers = [provB]);
  const pm = await mountPM(() => providers, { "Generation.DeleteProvider": del });
  await pm.openA();
  await pm.fill("name", "即将删除的未保存名称");
  await pm.go("delete-button");
  expect(pm.byTestID("provider-delete-button").textContent).toContain("确认删除");
  await pm.go("delete-button");
  await flushMicrotasks();
  pm.clean("");
  expect(document.body.textContent).toContain("新建服务商");
  await pm.pick("b");
  pm.clean("服务商 B");
});

test("switching between media and LLM tracks updates copy, MiniMax fields, and darkroom protocol select", async () => {
  const pm = await mountPM(() => []);
  await pm.open();

  const dialog = pm.modal()!;
  expect(dialog.textContent).toContain("暂无服务商");
  expect(pm.byTestID("provider-track-media").textContent).toBe("媒体");
  expect(pm.byTestID("provider-track-text").textContent).toBe("LLM");
  expect(pm.byTestID<HTMLInputElement>("provider-name-input").placeholder).toBe(
    "例如 MiniMax 媒体账号",
  );
  expect(dialog.textContent).toContain("MiniMax");
  expect(dialog.textContent).not.toContain("MiniMax 官方预设");
  expect(dialog.textContent).toContain("内置图片、视频、音频模型");
  expect(dialog.textContent).toContain("https://api.minimaxi.com");
  expect(pm.queryTestID("provider-base-url-input")).toBeNull();
  expect(pm.queryTestID("provider-advanced-toggle")).toBeNull();

  await pm.go("track-text");
  expect(pm.byTestID<HTMLInputElement>("provider-name-input").placeholder).toBe(
    "例如 OpenAI 主账号",
  );
  expect(pm.byTestID("provider-preset-minimax").textContent).toBe("MiniMax");
  expect(pm.byTestID("provider-custom").textContent).toBe("自定义");
  expect(dialog.textContent).toContain("接口协议");
  expect(dialog.textContent).toContain("可用模型");
  expect(dialog.textContent).toContain("手动添加");
  expect(dialog.textContent).toContain("远端拉取");
  expect(pm.queryTestID("provider-base-url-input")).not.toBeNull();
  expect(pm.queryTestID("provider-advanced-toggle")).toBeNull();

  const protocolTrigger = pm.byTestID("provider-protocol");
  expect(protocolTrigger.tagName).toBe("BUTTON");
  await click(protocolTrigger);
  await click(pm.byTestID("provider-protocol-option-anthropic_messages"));
  expect(protocolTrigger.textContent).toContain("Anthropic Messages");

  await pm.go("preset-minimax");
  expect(pm.queryTestID("provider-protocol")).toBeNull();
  expect(pm.queryTestID("provider-base-url-input")).toBeNull();
  expect(dialog.textContent).toContain("https://api.minimaxi.com");
  await pm.go("site-intl");
  expect(dialog.textContent).toContain("https://api.minimax.io");
});

test("save merges unsubmitted manualModel, skips IME Enter, and preserves list cache when undefined", async () => {
  const createdCalls: unknown[] = [];
  const client = createAppQueryClient();
  const initialList = Promise.withResolvers<ProviderSummary[]>();
  const savedProvider = makeProvider({
    id: "provider-created",
    name: "新建文本服务商",
    manual_models: ["m-existing", "m-pending"],
    models: ["m-existing", "m-pending"],
  });

  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
    client.clear();
  });
  Object.assign(globalThis, {
    mygo: {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Generation.ListProviders") return initialList.promise;
        if (method === "Generation.CreateProvider") {
          createdCalls.push(args[0]);
          return savedProvider;
        }
        throw new Error(`unexpected call ${method}`);
      },
      on: () => () => {},
    },
  });

  function Entry() {
    const { openProviderManager } = useProviderManager();
    return <button onClick={() => openProviderManager()}>打开</button>;
  }
  const view = await render(
    <QueryClientProvider client={client}>
      <ProviderManagerProvider>
        <Entry />
      </ProviderManagerProvider>
    </QueryClientProvider>,
  );
  await click(view.container.querySelector("button")!);
  await flushMicrotasks();

  await setInput(view.byTestID<HTMLInputElement>("provider-name-input"), "新建文本服务商");
  await click(view.byTestID("provider-track-text"));
  await click(view.byTestID("provider-custom"));
  await setInput(
    view.byTestID<HTMLInputElement>("provider-base-url-input"),
    "https://text.example/v1",
  );

  const manualInput = view.byTestID<HTMLInputElement>("provider-manual-model-input");
  // IME 组合输入期间按 Enter 不应提交手动模型
  await composeIME(manualInput, {
    update: () => {
      manualInput.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", keyCode: 229 }),
      );
    },
  });
  expect(view.byTestID<HTMLInputElement>("provider-manual-model-input").value).toBe("");

  await setInput(manualInput, "m-existing");
  await click(view.byTestID("provider-add-manual-model"));
  await setInput(manualInput, "m-pending");
  await click(view.byTestID("provider-save-button"));
  await flushMicrotasks();

  expect(createdCalls).toHaveLength(1);
  expect((createdCalls[0] as { manual_models: string[] }).manual_models).toEqual([
    "m-existing",
    "m-pending",
  ]);
  // 初始目录查询尚未返回时，不得把单条 saved 写成全量目录缓存
  expect(client.getQueryData(queryKeys.providers.list())).toBeUndefined();

  await act(async () => {
    initialList.resolve([savedProvider]);
  });
  await flushMicrotasks();
});

test("reopen protects connection and delete controls while refreshing lock state, discoverModels uses catalog, and delete updates cache immediately", async () => {
  let providers = [provA, provB];
  let listDeferred: (() => ReturnType<typeof Promise.withResolvers<ProviderSummary[]>>) | null = null;
  const pendingLists: Array<ReturnType<typeof Promise.withResolvers<ProviderSummary[]>>> = [];
  const methods: string[] = [];
  const deleteListDeferred = Promise.withResolvers<ProviderSummary[]>();
  let holdNextListForDelete = false;

  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  Object.assign(globalThis, {
    mygo: {
      call: async (method: string) => {
        methods.push(method);
        if (method === "Generation.ListProviders") {
          if (holdNextListForDelete) {
            holdNextListForDelete = false;
            return deleteListDeferred.promise;
          }
          if (listDeferred) {
            const deferred = listDeferred();
            pendingLists.push(deferred);
            return deferred.promise;
          }
          return providers;
        }
        if (method === "Generation.DiscoverProviderModels") {
          providers = [
            {
              ...provA,
              discovered_models: ["remote-model-1"],
              models: ["model-a", "remote-model-1"],
              locked_by_tasks: true,
            },
            provB,
          ];
          return { discovered_models: ["remote-model-1"], supported: true };
        }
        if (method === "Generation.DeleteProvider") {
          providers = [provA];
          return undefined;
        }
        throw new Error(`unexpected call ${method}`);
      },
      on: () => () => {},
    },
  });

  function Entry() {
    const { openProviderManager } = useProviderManager();
    return <button onClick={() => openProviderManager()}>打开</button>;
  }
  const view = await render(
    <ProviderManagerProvider>
      <Entry />
    </ProviderManagerProvider>,
  );

  // 首次打开并选中 provA，调用拉取模型应经 ListProviders 更新而不调用 GetProviderSummary
  await click(view.container.querySelector("button")!);
  await flushMicrotasks(2);
  await click(view.byTestID("provider-item-provider-a"));
  await click(view.byTestID("provider-discover-models"));
  await flushMicrotasks(2);
  expect(methods).not.toContain("Generation.GetProviderSummary");
  expect(document.body.textContent).toContain("remote-model-1");
  expect(view.byTestID<HTMLButtonElement>("provider-delete-button").disabled).toBe(true);

  // 删除 provB 时在目录重查返回前立即从列表缓存移除
  await click(view.byTestID("provider-item-provider-b"));
  await click(view.byTestID("provider-delete-button"));
  holdNextListForDelete = true;
  await click(view.byTestID("provider-delete-button"));
  await flushMicrotasks();
  expect(view.queryTestID("provider-item-provider-b")).toBeNull();
  await act(async () => {
    deleteListDeferred.resolve([provA]);
  });
  await flushMicrotasks(2);

  // 选中未锁定的 provA，关闭后在重开刷新完成前应保持连接字段与删除保护，刷新完成后恢复
  providers = [{ ...provA, locked_by_tasks: false }];
  await click(view.byTestID("provider-item-provider-a"));
  await click(view.byTestID("provider-close-button"));
  await flushMicrotasks();

  listDeferred = () => Promise.withResolvers<ProviderSummary[]>();
  await click(view.container.querySelector("button")!);
  await flushMicrotasks();
  expect(view.queryTestID("provider-lock-refreshing")).not.toBeNull();
  expect(view.byTestID<HTMLButtonElement>("provider-delete-button").disabled).toBe(true);
  expect(view.byTestID<HTMLButtonElement>("provider-track-media").disabled).toBe(true);

  const reopened = pendingLists.shift()!;
  await act(async () => {
    reopened.resolve([{ ...provA, locked_by_tasks: false }]);
  });
  await flushMicrotasks(2);
  expect(view.queryTestID("provider-lock-refreshing")).toBeNull();
  expect(view.byTestID<HTMLButtonElement>("provider-delete-button").disabled).toBe(false);
  expect(view.byTestID<HTMLButtonElement>("provider-track-media").disabled).toBe(false);
});

test("uncached initial provider load re-fetches latest locked_by_tasks when task event arrives in-flight", async () => {
  const client = createAppQueryClient();
  const firstList = Promise.withResolvers<ProviderSummary[]>();
  let listCalls = 0;
  let emitResourceChange: ((change: Record<string, unknown>) => void) | undefined;
  const unlocked = { ...provA, locked_by_tasks: false };
  const locked = { ...provA, locked_by_tasks: true };

  Object.assign(globalThis, {
    mygo: {
      call: async (method: string) => {
        if (method === "Generation.ListProviders") {
          listCalls += 1;
          if (listCalls === 1) return firstList.promise;
          return [locked];
        }
        throw new Error(`unexpected call ${method}`);
      },
      on: (name: string, listener: (change: Record<string, unknown>) => void) => {
        if (name === "resourceChanged") {
          emitResourceChange = listener;
        }
        return () => {};
      },
    },
  });
  const unsub = bridgeResourceChangesToQueries(client);
  registerCleanup(() => {
    unsub();
    Reflect.deleteProperty(globalThis, "mygo");
    client.clear();
  });

  function Entry() {
    const { openProviderManager } = useProviderManager();
    return <button onClick={() => openProviderManager()}>打开</button>;
  }
  const view = await render(
    <QueryClientProvider client={client}>
      <ProviderManagerProvider>
        <Entry />
      </ProviderManagerProvider>
    </QueryClientProvider>,
  );

  await click(view.container.querySelector("button")!);
  await flushMicrotasks();
  expect(listCalls).toBe(1);
  expect(client.getQueryData(queryKeys.providers.list())).toBeUndefined();
  expect(emitResourceChange).toBeDefined();

  await act(async () => {
    emitResourceChange!({ resource: "task", id: "task-1", kind: "created", revision: 1 });
  });
  await act(async () => {
    firstList.resolve([unlocked]);
  });
  await flushMicrotasks(2);

  expect(listCalls).toBe(2);
  const item = view.byTestID("provider-item-provider-a");
  expect(item.querySelector('[data-testid="provider-lock"]')).not.toBeNull();
  await click(item);
  expect(view.byTestID<HTMLButtonElement>("provider-delete-button").disabled).toBe(true);
  expect(view.byTestID<HTMLButtonElement>("provider-track-media").disabled).toBe(true);
});

test("renders provider manager, validation, and ping/discovery feedback in en and zh-Hans and updates live", async () => {
  let pingOk = true;
  const pm = await mountPM(
    () => [provA],
    {
      "Generation.PingProviderInput": () => ({ ok: pingOk, discovery_supported: true }),
      "Generation.DiscoverProviderModels": () => ({
        discovered_models: ["remote-model"],
        models: ["remote-model"],
        supported: true,
      }),
    },
  );
  await pm.open();
  await click(pm.byTestID("provider-item-provider-a"));
  await flushMicrotasks();

  const dialog = pm.byTestID("provider-manager-dialog");
  const list = pm.byTestID("provider-list");
  const nameInput = pm.byTestID<HTMLInputElement>("provider-name-input");
  expect(dialog.textContent).toContain("服务商");
  expect(dialog.textContent).toContain("配置服务商连接、API Key 与可用模型");
  expect(list.getAttribute("aria-label")).toBe("服务商列表");
  expect(list.textContent).toContain("已配置");
  expect(pm.byTestID("provider-new-button").textContent).toBe("新建");
  expect(pm.byTestID("provider-item-provider-a").textContent).toContain("1 个模型");
  expect(nameInput.placeholder).toBe("例如 OpenAI 主账号");
  expect(pm.byTestID("provider-save-button").textContent).toBe("保存");
  expect(pm.byTestID("provider-ping-button").textContent).toBe("测试连接");
  expect(pm.byTestID("provider-edit-shortcut").textContent).toBe("还原已保存配置");
  expect(dialog.textContent).toContain("可用模型");
  expect(dialog.textContent).toContain("拉取模型");
  expect(dialog.textContent).toContain("手动添加");
  expect(dialog.textContent).toContain("远端拉取");
  expect(dialog.textContent).toContain("暂无模型");
  expect(
    pm.byTestID<HTMLInputElement>("provider-manual-model-input").placeholder,
  ).toBe("输入模型 ID，回车添加");
  expect(pm.byTestID("provider-add-manual-model").textContent).toBe("添加");

  await click(pm.byTestID("provider-ping-button"));
  await flushMicrotasks();
  expect(pm.byTestID("provider-feedback").textContent).toBe("连通性测试成功");
  expect(pm.byTestID("provider-feedback").getAttribute("role")).toBe("status");

  await click(pm.byTestID("provider-discover-models"));
  await flushMicrotasks(2);
  expect(pm.byTestID("provider-feedback").textContent).toBe("已拉取 1 个模型");

  await setInput(nameInput, "");
  await click(pm.byTestID("provider-save-button"));
  await flushMicrotasks();
  expect(pm.byTestID("provider-feedback").textContent).toBe("请填写服务商名称");
  expect(pm.byTestID("provider-feedback").getAttribute("role")).toBe("alert");

  pingOk = false;
  await click(pm.byTestID("provider-ping-button"));
  await flushMicrotasks();
  expect(pm.byTestID("provider-feedback").textContent).toBe("连接失败");

  await act(async () => {
    setLocaleForTest("en");
  });
  expect(dialog.textContent).toContain("Providers");
  expect(dialog.textContent).toContain("Configure provider connections, API keys, and available models");
  expect(list.getAttribute("aria-label")).toBe("Provider list");
  expect(list.textContent).toContain("Configured");
  expect(pm.byTestID("provider-new-button").textContent).toBe("New");
  expect(pm.byTestID("provider-item-provider-a").textContent).toContain("1 model");
  expect(nameInput.placeholder).toBe("e.g. OpenAI Primary");
  expect(pm.byTestID("provider-save-button").textContent).toBe("Save");
  expect(pm.byTestID("provider-ping-button").textContent).toBe("Test Connection");
  expect(pm.byTestID("provider-edit-shortcut").textContent).toBe("Revert to saved config");
  expect(dialog.textContent).toContain("Available Models");
  expect(dialog.textContent).toContain("Fetch Models");
  expect(dialog.textContent).toContain("Added manually");
  expect(dialog.textContent).toContain("Fetched remotely");
  expect(dialog.textContent).toContain("No models");
  expect(pm.byTestID<HTMLInputElement>("provider-manual-model-input").placeholder).toBe(
    "Enter model ID and press Enter",
  );
  expect(pm.byTestID("provider-add-manual-model").textContent).toBe("Add");
  expect(pm.byTestID("provider-feedback").textContent).toBe("Connection failed");

  await click(pm.byTestID("provider-save-button"));
  await flushMicrotasks();
  expect(pm.byTestID("provider-feedback").textContent).toBe("Enter a provider name");

  pingOk = true;
  await click(pm.byTestID("provider-ping-button"));
  await flushMicrotasks();
  expect(pm.byTestID("provider-feedback").textContent).toBe("Connection test succeeded");

  await setInput(nameInput, "Renamed");
  await click(pm.byTestID("provider-item-provider-a"));
  await flushMicrotasks();
  expect(pm.dirty()).not.toBeNull();
  expect(pm.dirty()?.textContent).toContain("Discard unsaved changes?");
  expect(pm.dirty()?.textContent).toContain("Keep Editing");
  expect(pm.dirty()?.textContent).toContain("Discard Changes");
});

test("decodes structured provider errors and updates them live across locales", async () => {
  const pm = await mountPM(
    () => [],
    {
      "Generation.CreateProvider": () => {
        throw new Error('kurobako_err:{"code":"provider_name_conflict"}');
      },
    },
  );
  await pm.open();
  await setInput(pm.byTestID<HTMLInputElement>("provider-name-input"), "Duplicate");
  await click(pm.byTestID("provider-save-button"));
  await flushMicrotasks();
  expect(pm.byTestID("provider-feedback").textContent).toBe("服务商名称已存在");

  await act(async () => {
    setLocaleForTest("en");
  });
  expect(pm.byTestID("provider-feedback").textContent).toBe("Provider name already exists");
});
