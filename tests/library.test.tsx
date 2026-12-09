import { describe, expect, mock, test } from "bun:test";
import { act, useRef, useState, useSyncExternalStore } from "react";
import {
  AssetUsageDialog,
  createLibraryAssetUsageActions,
  useAssetUsageReport,
} from "@/features/library/AssetUsageDialog";
import { LibraryModal } from "@/features/library/LibraryModal";
import {
  createProjectAssetOperationGate,
  buildFolderChildrenMap,
  collectAncestorFolderIDs,
  compareFoldersByName,
  descendantFolderIDs,
  directFolderCount,
  flattenFolders,
  folderBreadcrumbChain,
  folderBreadcrumbPath,
  type ApplyPromptOutcome,
  type UsageReport,
} from "@/features/library/libraryTypes";
import type { AssetItem, DeleteAssetResult, Folder, SavedPrompt } from "@/mygo";
import { click, flushMicrotasks, pressKey, render } from "./helpers/dom";
import { makeAsset, makeMediaPreview } from "./helpers/factories";
import { registerCleanup } from "./setup";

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
  prompt: "",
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
    const [globalError, setGlobalError] = useState("");
    err = globalError;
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
      error: session.usageError,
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
    expect(row.querySelector(".asset-usage-thumbnail img")?.getAttribute("src")).toBe(url);
    expect(row.querySelector(".asset-usage-locate-icon")).not.toBeNull();
    expect(row.getAttribute("aria-label")).toContain("镜头 02 · 转场推镜");
    await click(row);
    expect(onLocateNode).toHaveBeenCalledWith("node-scene");
    await loc.unmount();

    const miss = await show("node-missing", new Map());
    const missRow = miss.byTestID("asset-usage-node-missing");
    expect(missRow.tagName).not.toBe("BUTTON");
    for (const txt of ["当前节点内容", "该节点已不在当前画布"])
      expect(missRow.textContent).toContain(txt);
    expect(missRow.querySelector(".asset-usage-locate-icon")).toBeNull();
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
        return { folders: [], asset_items: [], prompts: [samplePrompt] };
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
