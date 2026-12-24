import { describe, expect, mock, test } from "bun:test";
import { act, useRef, useState, useSyncExternalStore } from "react";
import {
  AssetUsageDialog,
  createLibraryAssetUsageActions,
  useAssetUsageReport,
} from "@/features/library/AssetUsageDialog";
import { LibraryModal } from "@/features/library/LibraryModal";
import {
  buildDirectFolderCountMap,
  createProjectAssetOperationGate,
  buildFolderChildrenMap,
  collectAncestorFolderIDs,
  compareFoldersByName,
  descendantFolderIDs,
  directFolderCount,
  flattenFolders,
  folderBreadcrumbChain,
  folderBreadcrumbPath,
  libraryErrorText,
  type ApplyPromptOutcome,
  type LibraryErrorState,
  type UsageReport,
} from "@/features/library/libraryTypes";
import { archivedPromptTokensFromText } from "@/lib/promptTokens";
import type { AssetItem, DeleteAssetResult, Folder, SavedPrompt } from "@/mygo";
import {
  click,
  dispatchPointer,
  flushMicrotasks,
  pressKey,
  render,
  setInput,
} from "./helpers/dom";
import { makeAsset, makeMediaPreview } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

const meta = { scope: "project", created_at: 0, updated_at: 0 } as const;
const dirs = (spec: string): Folder[] =>
  spec.split(",").map((part) => {
    const [id, name, parentID] = part.split(":");
    return { ...meta, id: id!, name: name!, parent_id: parentID || undefined };
  });
const mkItem = (id: string, fid?: string): AssetItem => ({
  ...meta,
  id,
  folder_id: fid,
  kind: "image",
  name: id,
});
const mkPrompt = (id: string, fid?: string): SavedPrompt => ({
  ...meta,
  id,
  folder_id: fid,
  name: id,
  node_kind: "image",
  provider_id: "",
  model_id: "",
  input_mode: "",
  prompt: [],
  params_json: "",
  attachments: [],
});
const ids = (folders: Folder[] | undefined) => (folders ?? []).map((entry) => entry.id);
const sorted = (values: Set<string>) => [...values].sort();

describe("library tree", () => {
  test("sorts zh-CN siblings, normalizes orphans unless disabled, and flattens without cycles", () => {
    const list = dirs("bo:波,a:阿,same-1:同名,same-2:同名");
    const ord = ["a", "bo", "same-1", "same-2"];
    expect([...list].sort(compareFoldersByName).map((item) => item.id)).toEqual(ord);
    expect(ids(buildFolderChildrenMap(list).get(""))).toEqual(ord);

    const norm = buildFolderChildrenMap(
      dirs("root-child:B,orphan:A:missing-parent,missing-grandchild:C:missing-ancestor"),
    );
    expect(ids(norm.get(""))).toEqual(["orphan", "root-child", "missing-grandchild"]);
    expect(norm.has("missing-parent")).toBe(false);

    const raw = buildFolderChildrenMap(
      dirs("root-child:根,orphan:孤儿:missing-parent,nested:孤儿子:orphan"),
      { normalizeOrphansToRoot: false },
    );
    expect(ids(raw.get(""))).toEqual(["root-child"]);
    expect(ids(raw.get("missing-parent"))).toEqual(["orphan"]);
    expect(ids(raw.get("orphan"))).toEqual(["nested"]);

    const flatSrc = dirs("b:B,a2:A2:a,a1-child:A1a:a1,a:A,a1:A1:a,orphan:Orphan:missing-parent");
    const flatStr = flattenFolders(flatSrc).map(({ folder, depth }) => `${folder.id}:${depth}`);
    expect(flatStr.join(",")).toBe("a:0,a1:1,a1-child:2,a2:1,b:0,orphan:0");
    expect(flattenFolders(dirs("root:根,a:甲:b,b:乙:a")).map(({ folder }) => folder.id)).toEqual([
      "root",
    ]);
  });

  test("computes breadcrumbs, ancestors, descendants, counts, and preserves input", () => {
    const [tree, cycle] = [
      dirs("root:根目录,child:素材:root,grandchild:人物:child"),
      dirs("a:甲:b,b:乙:a"),
    ];
    expect(ids(folderBreadcrumbChain(tree, "grandchild"))).toEqual(["root", "child", "grandchild"]);
    expect([folderBreadcrumbChain(tree, ""), folderBreadcrumbChain(tree, "missing")]).toEqual([
      [],
      [],
    ]);
    expect(ids(folderBreadcrumbChain(cycle, "a"))).toEqual(["b", "a"]);
    expect(["grandchild", "", "missing"].map((id) => folderBreadcrumbPath(tree, id))).toEqual([
      "根目录 / 素材 / 人物",
      "根目录",
      "根目录",
    ]);

    expect(sorted(collectAncestorFolderIDs(tree, "grandchild"))).toEqual(["child", "root"]);
    for (const val of ["", "all", "missing"])
      expect(collectAncestorFolderIDs(tree, val)).toEqual(new Set());
    expect(collectAncestorFolderIDs(dirs("self:自身:self"), "self")).toEqual(new Set());
    const anc = collectAncestorFolderIDs(cycle, "a");
    expect([sorted(anc), anc.has("a")]).toEqual([["b"], false]);

    const folders = dirs("a:A,b:B:a,c:C:a,d:D:b,e:E:b,f:F:c");
    expect(sorted(descendantFolderIDs(folders, "a"))).toEqual(["b", "c", "d", "e", "f"]);
    expect([sorted(descendantFolderIDs(folders, "b")), descendantFolderIDs(folders, "f")]).toEqual([
      ["d", "e"],
      new Set(),
    ]);
    const roots = dirs("explicit:显式根,omitted:省略根,nested:嵌套:omitted");
    expect(sorted(descendantFolderIDs(roots, ""))).toEqual(["explicit", "nested", "omitted"]);
    const desc = descendantFolderIDs(dirs("a:甲:b,b:乙:a,c:丙:a"), "a");
    expect([sorted(desc), desc.has("a")]).toEqual([["b", "c"], false]);

    const items = [mkItem("ro"), mkItem("re", ""), mkItem("a", "a"), mkItem("c", "a-child")];
    const prompts = [mkPrompt("r", ""), mkPrompt("p1", "a"), mkPrompt("p2", "a")];
    expect(["", "a", "a-child"].map((id) => directFolderCount(id, items, prompts))).toEqual([
      3, 3, 1,
    ]);
    const countMap = buildDirectFolderCountMap(items, prompts);
    expect(["", "a", "a-child", "missing"].map((id) => countMap.get(id) ?? 0)).toEqual([
      3, 3, 1, 0,
    ]);

    const snap = structuredClone(folders);
    [...folders].sort(compareFoldersByName);
    for (const run of [buildFolderChildrenMap, flattenFolders]) run(folders);
    for (const run of [
      folderBreadcrumbChain,
      folderBreadcrumbPath,
      collectAncestorFolderIDs,
      descendantFolderIDs,
    ])
      run(folders, "a");
    directFolderCount("a", items, prompts);
    expect(folders).toEqual(snap);
  });
});

const refAsset = makeAsset({ id: "asset-reference", name: "参考图", has_metadata: false });
const usageRes = (outID: string, scope_expanded = false): DeleteAssetResult => {
  const usageItem = {
    tier: 2 as const,
    kind: "asset_metadata" as const,
    node_id: "",
    location: "metadata_input:0:reference",
    output_asset_id: outID,
    output_name: `成果 ${outID}`,
  };
  return { deleted: false, blocked_tier: 2, scope_expanded, usages: [usageItem] };
};
const deletedRes: DeleteAssetResult = {
  deleted: true,
  blocked_tier: 0,
  scope_expanded: false,
  usages: [],
};

async function renderDeletion(handleDelete: (args: unknown[]) => Promise<DeleteAssetResult>) {
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  const call = async (method: string, ...args: unknown[]) => {
    if (method !== "Assets.DeleteProjectAsset") throw new Error(method);
    return handleDelete(args);
  };
  Object.assign(globalThis, { mygo: { call, on: () => () => {} } });
  const refreshAssets = mock(async () => {});
  const gate = createProjectAssetOperationGate();
  let err = "";

  function Harness() {
    const session = useAssetUsageReport();
    const ops = useSyncExternalStore(gate.subscribe, gate.getSnapshot, gate.getSnapshot);
    const [globalError, setGlobalError] = useState<LibraryErrorState>(null);
    err = libraryErrorText(globalError);
    const actionOpts = {
      responseVersion: useRef(0),
      openRef: useRef(true),
      usageRef: session.usageRef,
      setUsage: session.setUsage,
      setUsageError: session.setUsageError,
      setError: setGlobalError,
      refreshAssets,
      closeUsage: session.closeUsage,
      beginProjectAssetOperation: (id: string, op: "add" | "delete") => gate.begin(id, op),
    };
    const actions = createLibraryAssetUsageActions(actionOpts);
    const cur = session.usage;
    const deleting = cur && ops[cur.asset.id] === "delete" ? cur.asset.id : "";
    const dlg = {
      usage: cur,
      nodeProjection: new Map(),
      onLocateNode: () => {},
      error: libraryErrorText(session.usageError),
      deleting,
      onClose: session.closeUsage,
      onConfirmDetach: () => void actions.confirmDetach(),
    };
    return (
      <>
        <button data-testid="req-del" onClick={() => void actions.requestDeleteAsset(refAsset)}>
          删
        </button>
        <AssetUsageDialog {...dlg} />
      </>
    );
  }

  const view = await render(<Harness />);
  const [reqDelete, confirm] = [
    () => click(view.byTestID("req-del")),
    () => click(view.byTestID("confirm-detach-delete")),
  ];
  const dialog = () => view.queryTestID("asset-usage-dialog");
  const alert = () => dialog()?.querySelector('[role="alert"]') ?? null;
  const state = () => ({ err, ops: gate.getSnapshot() });
  return { ...view, refreshAssets, dialog, state, reqDelete, confirm, alert };
}

describe("library asset deletion", () => {
  const retrySetup = async (firstID: string, onRetry: (attempt: number) => DeleteAssetResult) => {
    let attempts = 0;
    const calls: unknown[][] = [];
    const view = await renderDeletion(async (args) => {
      calls.push(args);
      if (args[2] !== true) return usageRes(firstID);
      if (++attempts === 1) throw new Error("library: disk is full");
      return onRetry(attempts);
    });
    await view.reqDelete();
    await view.confirm();
    expect(view.alert()?.textContent).toBe("资源库操作失败");
    return { view, calls };
  };

  test("shows a tier-2 deletion failure in the confirmation and retries with the retained list", async () => {
    const { view, calls } = await retrySetup("output-1", () => deletedRes);
    expect(view.dialog()?.textContent).toContain("成果 output-1");
    expect(view.queryTestID("asset-usage-output-output-1")).not.toBeNull();
    expect(view.state()).toEqual({ err: "", ops: {} });
    await view.confirm();
    expect(view.dialog()).toBeNull();
    expect(view.refreshAssets).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      [refAsset.id, [], false],
      [refAsset.id, ["output-1"], true],
      [refAsset.id, ["output-1"], true],
    ]);
  });

  test("replaces an expanded usage report and clears the previous failure", async () => {
    const { view, calls } = await retrySetup("output-before", (num) =>
      num === 2 ? usageRes("output-expanded", true) : deletedRes,
    );
    await view.confirm();
    expect(view.alert()).toBeNull();
    expect(view.queryTestID("asset-usage-output-output-before")).toBeNull();
    expect(view.queryTestID("asset-usage-output-output-expanded")).not.toBeNull();
    expect(view.refreshAssets).toHaveBeenCalledTimes(1);
    await view.confirm();
    expect(view.dialog()).toBeNull();
    expect(view.refreshAssets).toHaveBeenCalledTimes(2);
    expect(calls.at(-1)).toEqual([refAsset.id, ["output-expanded"], true]);
  });

  test("clears a failed deletion message when the confirmation is cancelled", async () => {
    let count = 0;
    const view = await renderDeletion(async (args) => {
      if (args[2] === true) throw new Error("library: disk is full");
      return usageRes(++count === 1 ? "output-failed" : "output-next");
    });
    await view.reqDelete();
    await view.confirm();
    expect(view.alert()).not.toBeNull();
    await click(view.byTestID("cancel-detach-delete"));
    expect(view.dialog()).toBeNull();
    await view.reqDelete();
    expect(view.alert()).toBeNull();
    expect(view.queryTestID("asset-usage-output-output-next")).not.toBeNull();
  });

  test("keeps the deletion lock while dismissed and ignores a late failure from that session", async () => {
    const pending = Promise.withResolvers<DeleteAssetResult>();
    let count = 0;
    const view = await renderDeletion(() =>
      ++count === 1 ? Promise.resolve(usageRes("output-late")) : pending.promise,
    );
    await view.reqDelete();
    await view.confirm();
    expect(view.state().ops).toEqual({ [refAsset.id]: "delete" });
    await pressKey(view.byTestID("asset-usage-dialog"), "Escape");
    expect(view.dialog()).toBeNull();
    expect(view.state().ops).toEqual({ [refAsset.id]: "delete" });
    await act(async () => {
      pending.reject(new Error("library: disk is full"));
      await pending.promise.catch(() => {});
    });
    expect(view.state()).toEqual({ err: "", ops: {} });
    expect(view.dialog()).toBeNull();
  });

  test("renders locatable and missing tier-1 usages appropriately", async () => {
    const onLocateNode = mock(() => {});
    const url = "http://127.0.0.1:41000/media/scene.png";
    const media = makeMediaPreview({ name: "镜头 02.png", media_url: url, has_metadata: false });
    const projection = new Map([
      ["node-scene", { name: "镜头 02 · 转场推镜", kind: "image" as const, media }],
    ]);
    const show = async (node_id: string, nodeProjection: typeof projection) => {
      const usageItem = {
        tier: 1 as const,
        kind: "node_content" as const,
        node_id,
        location: "node_content",
        output_asset_id: "",
        output_name: "",
      };
      const usage: UsageReport = {
        asset: refAsset,
        tier: 1,
        scopeExpanded: false,
        expectedAffectedOutputIDs: [],
        usages: [usageItem],
      };
      const dlgProps = {
        usage,
        nodeProjection,
        onLocateNode,
        error: "",
        deleting: "",
        onClose: () => {},
        onConfirmDetach: () => {},
      };
      const view = await render(<AssetUsageDialog {...dlgProps} />);
      await flushMicrotasks();
      return view;
    };

    const loc = await show("node-scene", projection);
    const row = loc.byTestID<HTMLButtonElement>("asset-usage-node-scene");
    expect([row.tagName, row.getAttribute("title")]).toEqual(["BUTTON", "定位到画布节点"]);
    for (const txt of ["镜头 02 · 转场推镜", "当前节点内容 · 图片节点"])
      expect(row.textContent).toContain(txt);
    expect(row.textContent).not.toContain("画布位置");
    expect(row.querySelector('[data-testid="asset-usage-thumbnail"] img')?.getAttribute("src")).toBe(
      url,
    );
    expect(row.querySelector('[data-testid="asset-usage-locate-icon"]')).not.toBeNull();
    expect(row.getAttribute("aria-label")).toContain("镜头 02 · 转场推镜");
    await click(row);
    expect(onLocateNode).toHaveBeenCalledWith("node-scene");
    await loc.unmount();

    const miss = await show("node-missing", new Map());
    const missRow = miss.byTestID("asset-usage-node-missing");
    expect(missRow.tagName).not.toBe("BUTTON");
    for (const txt of ["当前节点内容", "该节点已不在当前画布"])
      expect(missRow.textContent).toContain(txt);
    expect(missRow.querySelector('[data-testid="asset-usage-locate-icon"]')).toBeNull();
  });
});

test("saved prompt overwrite cancellation closes panel only after applied", async () => {
  const samplePrompt = mkPrompt("prompt");
  const run = async (outcome: ApplyPromptOutcome) => {
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    const call = async (method: string) => {
      if (method === "Library.ListLibrary") {
        return { folders: [], asset_items: [], prompts: [samplePrompt], design_sheets: [] };
      }
      throw new Error(`unexpected call ${method}`);
    };
    Object.assign(globalThis, { mygo: { call, on: () => () => {} } });

    const openChanges: boolean[] = [];
    const appliedCalls: Array<[string, string | undefined]> = [];
    const view = await render(
      <LibraryModal
        open
        projectID="project"
        selectedNode={{ nodeID: "node", type: "image" }}
        nodeProjection={new Map()}
        onFocusNode={() => {}}
        onOpenChange={(nextOpen) => openChanges.push(nextOpen)}
        onDropAsset={async () => {}}
        onDropLibraryItem={async () => {}}
        onDropPrompt={async () => outcome}
        onApplyPrompt={async (prompt, nodeID) => {
          appliedCalls.push([prompt.id, nodeID]);
          return outcome;
        }}
        onPreview={() => {}}
        onPreviewLibraryItem={() => {}}
        onSaveAsset={() => {}}
      />,
    );
    await flushMicrotasks(2);
    await click(view.byTestID("library-prompt-apply-prompt"));
    await flushMicrotasks(2);
    await view.unmount();
    return { appliedCalls, openChanges };
  };

  expect(await run("cancelled")).toEqual({
    appliedCalls: [["prompt", "node"]],
    openChanges: [],
  });
  expect(await run("applied")).toEqual({
    appliedCalls: [["prompt", "node"]],
    openChanges: [false],
  });
});

describe("LibraryModal race guards and upload readiness", () => {
  const setupModal = async (options: {
    listLibrary?: (scope: string, projectID: string) => unknown;
    listProjectAssets?: (projectID: string) => unknown;
    extraCalls?: Record<string, (...args: unknown[]) => unknown>;
    onAddLibraryItem?: (item: AssetItem) => Promise<void>;
    onDropLibraryItem?: (
      item: AssetItem,
      nodeID: string | undefined,
      point: { x: number; y: number },
    ) => Promise<void>;
    onApplyPrompt?: (prompt: SavedPrompt, nodeID: string | undefined) => Promise<ApplyPromptOutcome>;
    onOpenChange?: (nextOpen: boolean) => void;
  }) => {
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    const call = async (method: string, ...args: unknown[]) => {
      if (method === "Library.ListLibrary") {
        return options.listLibrary
          ? options.listLibrary(String(args[0] ?? ""), String(args[1] ?? ""))
          : { folders: [], asset_items: [], prompts: [], design_sheets: [] };
      }
      if (method === "Assets.ListProjectAssets") {
        return options.listProjectAssets ? options.listProjectAssets(String(args[0] ?? "")) : [];
      }
      if (options.extraCalls?.[method]) return options.extraCalls[method](...args);
      throw new Error(`unexpected call ${method}`);
    };
    Object.assign(globalThis, { mygo: { call, on: () => () => {} } });

    const view = await render(
      <LibraryModal
        open
        projectID="project"
        selectedNode={{ nodeID: "node", type: "image" }}
        nodeProjection={new Map()}
        onFocusNode={() => {}}
        onOpenChange={options.onOpenChange ?? (() => {})}
        onDropAsset={async () => {}}
        onDropLibraryItem={options.onDropLibraryItem ?? (async () => {})}
        onDropPrompt={async () => "applied"}
        onAddLibraryItem={options.onAddLibraryItem}
        onApplyPrompt={options.onApplyPrompt ?? (async () => "applied")}
        onPreview={() => {}}
        onPreviewLibraryItem={() => {}}
        onSaveAsset={() => {}}
      />,
    );
    await flushMicrotasks(2);
    return view;
  };

  test("ignores stale add/apply/drag responses after scope switch or modal close", async () => {
    const addDeferred = Promise.withResolvers<void>();
    const applyDeferred = Promise.withResolvers<ApplyPromptOutcome>();
    const dropDeferred = Promise.withResolvers<void>();
    const openChanges: boolean[] = [];
    const item = mkItem("item-1");
    const prompt = mkPrompt("prompt-1");

    const view = await setupModal({
      listLibrary: (scope) =>
        scope === "project"
          ? { folders: [], asset_items: [item], prompts: [prompt], design_sheets: [] }
          : { folders: [], asset_items: [], prompts: [], design_sheets: [] },
      onAddLibraryItem: () => addDeferred.promise,
      onApplyPrompt: () => applyDeferred.promise,
      onDropLibraryItem: () => dropDeferred.promise,
      onOpenChange: (next) => openChanges.push(next),
    });

    await click(view.byTestID("library-item-add-item-1"));
    expect(view.byTestID<HTMLButtonElement>("library-item-add-item-1").disabled).toBe(true);
    await click(view.byTestID("library-tab-global"));
    await flushMicrotasks(2);

    await act(async () => {
      addDeferred.reject(new Error("late add error"));
      await addDeferred.promise.catch(() => {});
    });
    await flushMicrotasks();
    expect(openChanges).toEqual([]);
    expect(view.queryTestID("library-error")).toBeNull();

    await click(view.byTestID("library-tab-project"));
    await flushMicrotasks(2);
    expect(view.byTestID<HTMLButtonElement>("library-item-add-item-1").disabled).toBe(false);

    // 触发 prompt 应用后切走范围，迟到结果不得关闭弹窗
    await click(view.byTestID("library-prompt-apply-prompt-1"));
    await click(view.byTestID("library-tab-global"));
    await flushMicrotasks(2);
    await act(async () => {
      applyDeferred.resolve("applied");
    });
    await flushMicrotasks();
    expect(openChanges).toEqual([]);

    // 拖放到画布期间切换范围，迟到拖拽完成不得关闭弹窗
    await click(view.byTestID("library-tab-project"));
    await flushMicrotasks(2);
    const pane = document.createElement("div");
    pane.className = "react-flow__pane";
    pane.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) as DOMRect;
    document.body.appendChild(pane);
    const prevElementsFromPoint = document.elementsFromPoint;
    document.elementsFromPoint = () => [pane];
    registerCleanup(() => {
      document.elementsFromPoint = prevElementsFromPoint;
    });
    const modalEl = view.byTestID("library-modal");
    modalEl.getBoundingClientRect = () =>
      ({ left: 50, top: 50, right: 350, bottom: 350, width: 300, height: 300 }) as DOMRect;
    const card = view.byTestID("library-item-item-1");
    await dispatchPointer(card, "pointerdown", { button: 0, clientX: 100, clientY: 100 });
    await dispatchPointer(window, "pointermove", { clientX: 500, clientY: 500 });
    await dispatchPointer(window, "pointerup", { button: 0, clientX: 500, clientY: 500 });
    await click(view.byTestID("library-tab-global"));
    await flushMicrotasks(2);
    await act(async () => {
      dropDeferred.resolve();
    });
    await flushMicrotasks();
    expect(openChanges).toEqual([]);
  });

  test("clears dialogs and errors on scope switch, locks concurrent paste, and isolates move dialog sessions", async () => {
    const pasteDeferred = Promise.withResolvers<void>();
    const moveDeferred = Promise.withResolvers<void>();
    let moveCalls = 0;
    const folders = dirs("f1:目录一,f2:目录二");
    const itemA = mkItem("item-a", "f1");
    const itemB = mkItem("item-b", "f1");
    const textItem: AssetItem = {
      ...meta,
      id: "text-1",
      kind: "text",
      name: "文本条目",
      text_body: "正文",
    };

    const view = await setupModal({
      listLibrary: (scope) =>
        scope === "project"
          ? { folders, asset_items: [itemA, itemB, textItem], prompts: [], design_sheets: [] }
          : { folders: [], asset_items: [], prompts: [], design_sheets: [] },
      extraCalls: {
        "Library.MoveAssetItem": (...args) => {
          moveCalls += 1;
          if (args[0] === "item-a" && args[1] === "f2") return pasteDeferred.promise;
          return moveDeferred.promise;
        },
      },
    });

    // 打开文本预览后切换范围，弹窗和错误应同步清理
    const textCard = view.byTestID("library-item-text-1");
    await act(async () => {
      textCard.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    await flushMicrotasks();
    expect(view.queryTestID("library-text-preview-dialog")).not.toBeNull();
    await click(view.byTestID("library-tab-global"));
    await flushMicrotasks(2);
    expect(view.queryTestID("library-text-preview-dialog")).toBeNull();

    await click(view.byTestID("library-tab-project"));
    await flushMicrotasks(2);

    // 进入 f1 剪切 item-a，切到 f2 后连续触发两次粘贴，仅发起一次 IPC
    await click(view.byTestID("library-folder-f1"));
    await flushMicrotasks();
    await click(view.byTestID("library-item-menu-item-a"));
    await flushMicrotasks();
    await click(
      Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
        el.textContent?.includes("剪切"),
      )!,
    );
    await click(view.byTestID("library-folder-f2"));
    await flushMicrotasks();
    await click(view.byTestID("library-paste"));
    await pressKey(view.byTestID("library-modal"), "v", { ctrlKey: true });
    expect(moveCalls).toBe(1);

    // 在粘贴未完成时剪切 item-b；旧粘贴完成后不得清空新剪贴板
    await click(view.byTestID("library-folder-f1"));
    await flushMicrotasks();
    await click(view.byTestID("library-item-menu-item-b"));
    await flushMicrotasks();
    await click(
      Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
        el.textContent?.includes("剪切"),
      )!,
    );
    await act(async () => {
      pasteDeferred.resolve();
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("library-paste")).not.toBeNull();

    // 移动弹窗会话隔离：打开 item-a 移动并提交 -> 关闭 -> 打开 item-b 移动，旧失败不得污染新弹窗
    await click(view.byTestID("library-item-menu-item-a"));
    await flushMicrotasks();
    await click(
      Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
        el.textContent?.includes("移动到"),
      )!,
    );
    await flushMicrotasks();
    await click(view.byTestID("library-move-option-root"));
    await click(view.byTestID("library-move-confirm"));
    await pressKey(view.byTestID("library-move-dialog"), "Escape");
    await flushMicrotasks();

    await click(view.byTestID("library-item-menu-item-b"));
    await flushMicrotasks();
    await click(
      Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
        el.textContent?.includes("移动到"),
      )!,
    );
    await flushMicrotasks();
    await act(async () => {
      moveDeferred.reject(new Error("library: old move failed"));
      await moveDeferred.promise.catch(() => {});
    });
    await flushMicrotasks();
    expect(view.queryTestID("library-move-dialog")).not.toBeNull();
    expect(view.byTestID("library-move-dialog").querySelector('[role="alert"]')).toBeNull();
  });

  test("deleteFolder keeps current folderFilter if user navigated away before delete resolves", async () => {
    const deleteDeferred = Promise.withResolvers<void>();
    const folders = dirs("f1:目录一,f2:目录二");
    const view = await setupModal({
      listLibrary: () => ({ folders, asset_items: [], prompts: [], design_sheets: [] }),
      extraCalls: {
        "Library.DeleteFolder": () => deleteDeferred.promise,
      },
    });

    await click(view.byTestID("library-folder-f1"));
    await flushMicrotasks();
    await click(view.byTestID("library-folder-menu-f1"));
    await flushMicrotasks();
    const deleteMenu = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes("删除空目录"),
    )!;
    await click(deleteMenu);
    await click(deleteMenu);

    // 删除请求在途时切换到 f2
    await click(view.byTestID("library-folder-f2"));
    await act(async () => {
      deleteDeferred.resolve();
    });
    await flushMicrotasks(2);
    expect(view.byTestID("library-folder-f2").getAttribute("aria-current")).toBe("location");
  });

  test("disables adding and dragging non-ready project assets and displays upload status hint", async () => {
    let addedCount = 0;
    const pendingAsset = makeAsset({ id: "asset-pending", name: "上传中图", status: "pending" });
    const failedAsset = makeAsset({ id: "asset-failed", name: "失败图", status: "failed" });
    const readyAsset = makeAsset({ id: "asset-ready", name: "就绪图", status: "ready" });

    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Library.ListLibrary") {
            return { folders: [], asset_items: [], prompts: [], design_sheets: [] };
          }
          if (method === "Assets.ListProjectAssets") {
            return [pendingAsset, failedAsset, readyAsset];
          }
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });

    const view = await render(
      <LibraryModal
        open
        projectID="project"
        nodeProjection={new Map()}
        onFocusNode={() => {}}
        onOpenChange={() => {}}
        onDropAsset={async () => {}}
        onDropLibraryItem={async () => {}}
        onDropPrompt={async () => "applied"}
        onAddProjectAsset={async () => {
          addedCount += 1;
        }}
        onApplyPrompt={async () => "applied"}
        onPreview={() => {}}
        onPreviewLibraryItem={() => {}}
        onSaveAsset={() => {}}
      />,
    );
    await flushMicrotasks(2);
    await click(view.byTestID("library-tab-assets"));
    await flushMicrotasks(2);

    const pendingCard = view.byTestID("library-asset-asset-pending");
    const failedCard = view.byTestID("library-asset-asset-failed");
    const readyCard = view.byTestID("library-asset-asset-ready");
    expect(pendingCard.textContent).toContain("上传中，暂不可添加到画布");
    expect(failedCard.textContent).toContain("上传失败，暂不可添加到画布");
    expect(view.byTestID<HTMLButtonElement>("library-asset-add-asset-pending").disabled).toBe(true);
    expect(view.byTestID<HTMLButtonElement>("library-asset-add-asset-failed").disabled).toBe(true);
    expect(view.byTestID<HTMLButtonElement>("library-asset-add-asset-ready").disabled).toBe(false);

    // 尝试拖拽 pending 素材不应激活拖拽浮层
    await dispatchPointer(pendingCard, "pointerdown", { button: 0, clientX: 20, clientY: 20 });
    await dispatchPointer(window, "pointermove", { clientX: 80, clientY: 80 });
    expect(view.queryTestID("library-drag-ghost")).toBeNull();
    await dispatchPointer(window, "pointerup", { button: 0, clientX: 80, clientY: 80 });

    await click(view.byTestID("library-asset-add-asset-pending"));
    expect(addedCount).toBe(0);
    expect(readyCard.getAttribute("data-asset-status")).toBe("ready");
    await setInput(document.createElement("input"), "");
  });

  test("renders attachment thumbnail previews on prompt cards and hides placeholder caption text", async () => {
    const promptWithMedia: SavedPrompt = {
      ...mkPrompt("prompt-with-thumbs"),
      name: "带参考图提示词",
      prompt: [
        ...archivedPromptTokensFromText("雨夜镜头 "),
        { type: "ref", slot_index: 0, fallback_label: "旧名" },
        ...archivedPromptTokensFromText(" 与 "),
        { type: "ref", slot_index: -1, fallback_label: "未勾选背景" },
      ],
      attachments: [
        {
          id: "att-img",
          slot_index: 0,
          role: "image",
          kind: "image",
          name: "角色参考.png",
          blob_id: "blob-img",
          media: makeMediaPreview({
            name: "角色参考.png",
            thumbnail_url: "/thumb/character.png",
            media_url: "/media/character.png",
          }),
        },
        {
          id: "att-empty",
          slot_index: 1,
          role: "audio",
          kind: "audio",
          name: "缺失音频",
          blob_id: "blob-empty",
        },
      ],
    };

    const view = await setupModal({
      listLibrary: (scope) =>
        scope === "project"
          ? { folders: [], asset_items: [], prompts: [promptWithMedia], design_sheets: [] }
          : { folders: [], asset_items: [], prompts: [], design_sheets: [] },
    });

    const card = view.byTestID("library-prompt-prompt-with-thumbs");
    expect(card.textContent).toContain("雨夜镜头 @角色参考 与 @未勾选背景");
    expect(card.textContent).not.toContain("slot_index");
    const thumbImg = card.querySelector<HTMLImageElement>("img");
    expect(thumbImg).not.toBeNull();
    expect(thumbImg?.getAttribute("src")).toBe("/thumb/character.png");
    const placeholderSmall = card.querySelector(".media-asset-icon small");
    expect(placeholderSmall?.closest(".\\[\\&_small\\]\\:hidden")).not.toBeNull();
  });

  test("keeps LibraryDeleteDialog open with spinner while deleting and shows error inline on failure", async () => {
    const deleteDeferred = Promise.withResolvers<void>();
    const folder: Folder = { id: "folder-del", name: "待删除目录", scope: "project", project_id: "project", created_at: 0, updated_at: 0 };
    const view = await setupModal({
      listLibrary: (scope) => ({
        folders: scope === "project" ? [folder] : [],
        asset_items: [],
        prompts: [],
        design_sheets: [],
      }),
      extraCalls: { "Library.DeleteFolder": () => deleteDeferred.promise },
    });
    await click(view.byTestID("library-folder-card-folder-del"));
    await pressKey(view.byTestID("library-folder-card-folder-del"), "Delete");
    await flushMicrotasks();
    await click(view.byTestID("library-delete-confirm"));
    await flushMicrotasks();
    expect(view.byTestID<HTMLButtonElement>("library-delete-confirm").disabled).toBe(true);
    expect(view.byTestID("library-delete-dialog").querySelector(".spin")).not.toBeNull();
    await pressKey(view.byTestID("library-delete-dialog"), "Escape");
    await flushMicrotasks();
    expect(view.queryTestID("library-delete-dialog")).not.toBeNull();
    await act(async () => {
      deleteDeferred.reject(new Error('kurobako_err:{"code":"folder_not_empty"}'));
      await deleteDeferred.promise.catch(() => {});
    });
    await flushMicrotasks(2);
    expect(view.byTestID("library-delete-error").textContent).toContain("该文件夹不为空");
    expect(view.byTestID<HTMLButtonElement>("library-delete-confirm").disabled).toBe(false);
  });

  test("close button fires onOpenChange once and truncated folder button hosts tooltip on focus", async () => {
    const openChanges: boolean[] = [];
    const longName = "非常长的文件夹名称用于验证键盘聚焦时提示框绑定在外层按钮上";
    const folder: Folder = {
      id: "folder-long",
      name: longName,
      scope: "project",
      project_id: "project",
      created_at: 0,
      updated_at: 0,
    };
    const prevResizeObserver = globalThis.ResizeObserver;
    const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = [];
    globalThis.ResizeObserver = class MockResizeObserver {
      callback: ResizeObserverCallback;
      targets: Element[] = [];
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        observers.push(this);
      }
      observe(target: Element) {
        this.targets.push(target);
      }
      unobserve() {}
      disconnect() {}
    };
    registerCleanup(() => {
      globalThis.ResizeObserver = prevResizeObserver;
    });

    const view = await setupModal({
      listLibrary: (scope) => ({
        folders: scope === "project" ? [folder] : [],
        asset_items: [],
        prompts: [],
        design_sheets: [],
      }),
      onOpenChange: (next) => openChanges.push(next),
    });

    const folderButton = view.byTestID<HTMLButtonElement>("library-folder-folder-long");
    const labelSpan = folderButton.querySelector("span")!;
    Object.defineProperty(labelSpan, "clientWidth", { value: 80, configurable: true });
    Object.defineProperty(labelSpan, "scrollWidth", { value: 240, configurable: true });
    await act(async () => {
      for (const observer of observers) {
        if (observer.targets.includes(labelSpan)) {
          observer.callback([], observer as unknown as ResizeObserver);
        }
      }
    });
    await act(async () => {
      folderButton.focus();
    });
    await flushMicrotasks(3);
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).toBe(longName);
    expect(labelSpan.closest('[role="tooltip"]')).toBeNull();

    await click(view.byRole("button", "关闭资源库"));
    await flushMicrotasks();
    expect(openChanges).toEqual([false]);
  });
});
