import { expect, mock, test } from "bun:test";
import { act, type ReactNode, StrictMode } from "react";
import { useProviderManager } from "@/components/shared/providerManagerContext";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import type { ProviderSummary } from "@/mygo";
import { click, flushMicrotasks, pressKey, render, setInput } from "./helpers/dom";
import { makeProvider } from "./helpers/factories";
import { registerCleanup } from "./setup";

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
