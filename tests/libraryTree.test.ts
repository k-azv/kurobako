import { describe, expect, test } from "bun:test";
import {
  buildFolderChildrenMap,
  collectAncestorFolderIDs,
  compareFoldersByName,
  descendantFolderIDs,
  directFolderCount,
  flattenFolders,
  folderBreadcrumbChain,
  folderBreadcrumbPath,
} from "../src/components/canvas/libraryTree";
import type { AssetItem, Folder, SavedPrompt } from "../src/mygo";

function folder(id: string, name: string, parentID?: string): Folder {
  return {
    id,
    scope: "project",
    parent_id: parentID,
    name,
    created_at: 0,
    updated_at: 0,
  };
}

function assetItem(id: string, folderID?: string): AssetItem {
  return {
    id,
    scope: "project",
    folder_id: folderID,
    kind: "image",
    name: id,
    created_at: 0,
    updated_at: 0,
  };
}

function prompt(id: string, folderID?: string): SavedPrompt {
  return {
    id,
    scope: "project",
    folder_id: folderID,
    name: id,
    node_kind: "image",
    provider_id: "",
    model_id: "",
    input_mode: "",
    prompt: "",
    params_json: "",
    attachments: [],
    created_at: 0,
    updated_at: 0,
  };
}

function ids(folders: Folder[] | undefined): string[] {
  return (folders ?? []).map((entry) => entry.id);
}

function sorted(values: Set<string>): string[] {
  return [...values].sort();
}

describe("compareFoldersByName", () => {
  test("orders folder names with the zh-CN locale and keeps equal names stable", () => {
    const folders = [
      folder("bo", "波"),
      folder("a", "阿"),
      folder("same-1", "同名"),
      folder("same-2", "同名"),
    ];

    expect([...folders].sort(compareFoldersByName).map((entry) => entry.id)).toEqual([
      "a",
      "bo",
      "same-1",
      "same-2",
    ]);
  });
});

describe("buildFolderChildrenMap", () => {
  test("sorts each sibling group by zh-CN and keeps equal names in input order", () => {
    const children = buildFolderChildrenMap([
      folder("bo", "波"),
      folder("a", "阿"),
      folder("same-1", "同名"),
      folder("same-2", "同名"),
    ]);

    expect(ids(children.get(""))).toEqual(["a", "bo", "same-1", "same-2"]);
  });

  test("normalizes orphan parents to the root by default", () => {
    const children = buildFolderChildrenMap([
      folder("root-child", "B"),
      folder("orphan", "A", "missing-parent"),
      folder("missing-grandchild", "C", "missing-ancestor"),
    ]);

    expect(ids(children.get(""))).toEqual([
      "orphan",
      "root-child",
      "missing-grandchild",
    ]);
    expect(children.has("missing-parent")).toBe(false);
  });

  test("keeps raw parent matches when orphan normalization is disabled", () => {
    const children = buildFolderChildrenMap(
      [
        folder("root-child", "根"),
        folder("orphan", "孤儿", "missing-parent"),
        folder("nested", "孤儿子", "orphan"),
      ],
      { normalizeOrphansToRoot: false },
    );

    expect(ids(children.get(""))).toEqual(["root-child"]);
    expect(ids(children.get("missing-parent"))).toEqual(["orphan"]);
    expect(ids(children.get("orphan"))).toEqual(["nested"]);
  });
});

describe("flattenFolders", () => {
  test("walks sorted siblings depth-first with their depth", () => {
    const flattened = flattenFolders([
      folder("b", "B"),
      folder("a2", "A2", "a"),
      folder("a1-child", "A1a", "a1"),
      folder("a", "A"),
      folder("a1", "A1", "a"),
      folder("orphan", "Orphan", "missing-parent"),
    ]);

    expect(flattened.map(({ folder, depth }) => [folder.id, depth])).toEqual([
      ["a", 0],
      ["a1", 1],
      ["a1-child", 2],
      ["a2", 1],
      ["b", 0],
      ["orphan", 0],
    ]);
  });

  test("terminates on a disconnected parent cycle", () => {
    const flattened = flattenFolders([
      folder("root", "根"),
      folder("a", "甲", "b"),
      folder("b", "乙", "a"),
    ]);

    expect(flattened.map(({ folder }) => folder.id)).toEqual(["root"]);
  });
});

describe("folder breadcrumbs", () => {
  const folders = [
    folder("root", "根目录"),
    folder("child", "素材", "root"),
    folder("grandchild", "人物", "child"),
  ];

  test("returns the chain from the root to the target folder", () => {
    expect(ids(folderBreadcrumbChain(folders, "grandchild"))).toEqual([
      "root",
      "child",
      "grandchild",
    ]);
  });

  test("returns no chain for the root, an empty id, or a missing folder", () => {
    expect(folderBreadcrumbChain(folders, "")).toEqual([]);
    expect(folderBreadcrumbChain(folders, "missing")).toEqual([]);
  });

  test("stops at the first repeated folder in a parent cycle", () => {
    const chain = folderBreadcrumbChain(
      [folder("a", "甲", "b"), folder("b", "乙", "a")],
      "a",
    );

    expect(ids(chain)).toEqual(["b", "a"]);
  });

  test("formats the path and falls back to the root label", () => {
    expect(folderBreadcrumbPath(folders, "grandchild")).toBe(
      "根目录 / 素材 / 人物",
    );
    expect(folderBreadcrumbPath(folders, "")).toBe("根目录");
    expect(folderBreadcrumbPath(folders, "missing")).toBe("根目录");
  });
});

describe("collectAncestorFolderIDs", () => {
  const folders = [
    folder("root", "根目录"),
    folder("child", "素材", "root"),
    folder("grandchild", "人物", "child"),
  ];

  test("returns every ancestor without the folder itself", () => {
    expect(sorted(collectAncestorFolderIDs(folders, "grandchild"))).toEqual([
      "child",
      "root",
    ]);
  });

  test("returns an empty set for all-content, root, missing, and self-parent folders", () => {
    expect(collectAncestorFolderIDs(folders, "")).toEqual(new Set());
    expect(collectAncestorFolderIDs(folders, "all")).toEqual(new Set());
    expect(collectAncestorFolderIDs(folders, "missing")).toEqual(new Set());
    expect(
      collectAncestorFolderIDs([folder("self", "自身", "self")], "self"),
    ).toEqual(new Set());
  });

  test("protects a parent cycle and excludes the starting folder", () => {
    const ancestors = collectAncestorFolderIDs(
      [folder("a", "甲", "b"), folder("b", "乙", "a")],
      "a",
    );

    expect(sorted(ancestors)).toEqual(["b"]);
    expect(ancestors.has("a")).toBe(false);
  });
});

describe("descendantFolderIDs", () => {
  test("collects the full subtree without the starting folder", () => {
    const folders = [
      folder("a", "A"),
      folder("b", "B", "a"),
      folder("c", "C", "a"),
      folder("d", "D", "b"),
      folder("e", "E", "b"),
      folder("f", "F", "c"),
    ];

    expect(sorted(descendantFolderIDs(folders, "a"))).toEqual([
      "b",
      "c",
      "d",
      "e",
      "f",
    ]);
    expect(sorted(descendantFolderIDs(folders, "b"))).toEqual(["d", "e"]);
    expect(descendantFolderIDs(folders, "f")).toEqual(new Set());
  });

  test("treats omitted and explicit empty parents as the same root", () => {
    const descendants = descendantFolderIDs(
      [
        folder("explicit", "显式根"),
        folder("omitted", "省略根"),
        folder("nested", "嵌套", "omitted"),
      ],
      "",
    );

    expect(sorted(descendants)).toEqual(["explicit", "nested", "omitted"]);
  });

  test("returns a deterministic set without the starting folder in a cycle", () => {
    const descendants = descendantFolderIDs(
      [
        folder("a", "甲", "b"),
        folder("b", "乙", "a"),
        folder("c", "丙", "a"),
      ],
      "a",
    );

    expect(sorted(descendants)).toEqual(["b", "c"]);
    expect(descendants.has("a")).toBe(false);
  });
});

describe("directFolderCount", () => {
  test("counts only direct asset items and prompts", () => {
    const items = [
      assetItem("root-omitted"),
      assetItem("root-explicit", ""),
      assetItem("folder-a", "a"),
      assetItem("child-a", "a-child"),
    ];
    const prompts = [
      prompt("root", ""),
      prompt("folder-a-1", "a"),
      prompt("folder-a-2", "a"),
    ];

    expect(directFolderCount("", items, prompts)).toBe(3);
    expect(directFolderCount("a", items, prompts)).toBe(3);
    expect(directFolderCount("a-child", items, prompts)).toBe(1);
  });
});

test("pure tree calculations leave the input folders unchanged", () => {
  const folders = [
    folder("b", "B"),
    folder("a", "A"),
    folder("a-child", "A child", "a"),
    folder("b-child", "B child", "b"),
  ];
  const snapshot = structuredClone(folders);

  [...folders].sort(compareFoldersByName);
  buildFolderChildrenMap(folders);
  flattenFolders(folders);
  folderBreadcrumbChain(folders, "a-child");
  folderBreadcrumbPath(folders, "a-child");
  collectAncestorFolderIDs(folders, "a-child");
  descendantFolderIDs(folders, "a");
  directFolderCount("a", [assetItem("item", "a")], [prompt("prompt", "a")]);

  expect(folders).toEqual(snapshot);
});
