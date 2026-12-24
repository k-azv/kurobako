import { afterEach, describe, expect, test } from "bun:test";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { undoKindLabel, undoNoticeMessage, undoSummaryMessage } from "@/lib/undoMessages";

afterEach(() => {
  resetLocaleForTest();
});

const KIND_CASES: ReadonlyArray<{ kind: string; en: string; zh: string }> = [
  { kind: "move_nodes", en: "Move nodes", zh: "移动节点" },
  { kind: "create_node", en: "Create node", zh: "创建节点" },
  { kind: "delete_selection", en: "Delete canvas items", zh: "删除画布元素" },
  { kind: "add_reference", en: "Add link", zh: "添加连线" },
  { kind: "add_references", en: "Add links", zh: "添加连线" },
  { kind: "remove_reference", en: "Remove link", zh: "移除连线" },
  { kind: "rewire_references", en: "Rewire links", zh: "批量改接连线" },
  { kind: "node_content", en: "Replace node content", zh: "替换节点内容" },
  { kind: "text_body", en: "Edit text content", zh: "编辑文本内容" },
  { kind: "edit_config", en: "Edit node config", zh: "编辑节点配置" },
  { kind: "select_version", en: "Switch version", zh: "切换版本" },
  {
    kind: "select_version_with_config",
    en: "Switch version and apply config",
    zh: "切换版本并应用配置",
  },
  { kind: "rename_node", en: "Rename node", zh: "重命名节点" },
  { kind: "change_node_type", en: "Change node type", zh: "切换节点类型" },
  { kind: "resize_node", en: "Resize node", zh: "调整大小" },
  { kind: "paste_nodes", en: "Paste nodes", zh: "粘贴节点" },
];

const NOTICE_CASES: ReadonlyArray<{ code: string; en: string; zh: string }> = [
  {
    code: "already_undone_or_expired",
    en: "This action has already been undone or has expired",
    zh: "该操作已撤销或已失效",
  },
  {
    code: "superseded_by_newer_edit",
    en: "Newer edits exist; cannot undo this change",
    zh: "已有更新操作，无法撤销本次应用",
  },
  {
    code: "create_skipped_has_outputs",
    en: "Node already has generated outputs; skipped undoing creation",
    zh: "节点已有生成成果，已跳过撤销创建",
  },
  {
    code: "content_changed_skipped",
    en: "Node content has been updated; skipped undo",
    zh: "节点当前内容已更新，已跳过本次撤销",
  },
  {
    code: "text_changed_skipped",
    en: "Text content has been updated; skipped undo",
    zh: "文本内容已更新，已跳过本次撤销",
  },
  {
    code: "node_type_changed_skipped",
    en: "Node type has changed; skipped config undo",
    zh: "节点类型已变更，已跳过本次配置撤销",
  },
  {
    code: "prompt_edited_skipped",
    en: "Prompt was edited later; skipped restore",
    zh: "提示词已被后续编辑，已跳过恢复",
  },
  {
    code: "config_unchanged_or_edited_skipped",
    en: "Config already matches target or was edited later; skipped restore",
    zh: "配置已与目标一致或已被后续编辑，已跳过恢复",
  },
  {
    code: "version_content_changed_skipped",
    en: "Node content has been updated; skipped version undo",
    zh: "节点当前内容已更新，已跳过本次版本撤销",
  },
  {
    code: "version_restored_config_skipped",
    en: "Current config was edited later; restored node version only",
    zh: "当前配置已被后续编辑，仅恢复节点版本",
  },
  {
    code: "targets_unavailable_skipped",
    en: "Targets are no longer available; skipped undo",
    zh: "目标已不可用，已跳过本次撤销",
  },
  {
    code: "delete_skipped_new_outputs",
    en: "Nodes have new generated outputs; skipped undo",
    zh: "节点已有新的生成成果，已跳过本次撤销",
  },
  {
    code: "reference_changed_skipped",
    en: "Links have changed; skipped undo",
    zh: "连线已变化，已跳过本次撤销",
  },
  {
    code: "node_type_locked_skipped",
    en: "Node type is locked; skipped undo",
    zh: "节点类型已锁定，已跳过本次撤销",
  },
];

const REDO_NOTICE_CASES: ReadonlyArray<{ code: string; en: string; zh: string }> = [
  {
    code: "already_undone_or_expired",
    en: "This action has already been redone or has expired",
    zh: "该操作已重做或已失效",
  },
  {
    code: "superseded_by_newer_edit",
    en: "Newer edits exist; cannot redo this change",
    zh: "已有更新操作，无法重做本次应用",
  },
  {
    code: "create_skipped_has_outputs",
    en: "Node already has generated outputs; skipped redoing creation",
    zh: "节点已有生成成果，已跳过重做创建",
  },
  {
    code: "content_changed_skipped",
    en: "Node content has been updated; skipped redo",
    zh: "节点当前内容已更新，已跳过本次重做",
  },
  {
    code: "text_changed_skipped",
    en: "Text content has been updated; skipped redo",
    zh: "文本内容已更新，已跳过本次重做",
  },
  {
    code: "node_type_changed_skipped",
    en: "Node type has changed; skipped config redo",
    zh: "节点类型已变更，已跳过本次配置重做",
  },
  {
    code: "prompt_edited_skipped",
    en: "Prompt was edited later; skipped redo restore",
    zh: "提示词已被后续编辑，已跳过本次重做恢复",
  },
  {
    code: "config_unchanged_or_edited_skipped",
    en: "Config already matches target or was edited later; skipped redo restore",
    zh: "配置已与目标一致或已被后续编辑，已跳过本次重做恢复",
  },
  {
    code: "version_content_changed_skipped",
    en: "Node content has been updated; skipped version redo",
    zh: "节点当前内容已更新，已跳过本次版本重做",
  },
  {
    code: "version_restored_config_skipped",
    en: "Current config was edited later; restored node version only",
    zh: "当前配置已被后续编辑，仅恢复节点版本",
  },
  {
    code: "targets_unavailable_skipped",
    en: "Targets are no longer available; skipped redo",
    zh: "目标已不可用，已跳过本次重做",
  },
  {
    code: "delete_skipped_new_outputs",
    en: "Nodes have new generated outputs since restore; skipped redo",
    zh: "节点在恢复后有了新的生成成果，已跳过本次重做",
  },
  {
    code: "reference_changed_skipped",
    en: "Links have changed; skipped redo",
    zh: "连线已变化，已跳过本次重做",
  },
  {
    code: "node_type_locked_skipped",
    en: "Node type is locked; skipped redo",
    zh: "节点类型已锁定，已跳过本次重做",
  },
];

describe("undoMessages", () => {
  test("maps every undo kind to localized action names in en and zh-Hans", () => {
    setLocaleForTest("en");
    for (const entry of KIND_CASES) {
      expect(undoKindLabel(entry.kind)).toBe(entry.en);
    }
    setLocaleForTest("zh-Hans");
    for (const entry of KIND_CASES) {
      expect(undoKindLabel(entry.kind)).toBe(entry.zh);
    }
    expect(undoKindLabel(undefined)).toBe("");
    expect(undoKindLabel("")).toBe("");
    expect(undoKindLabel("unknown_kind")).toBe("");
  });

  test("renders every direct notice code in en and zh-Hans", () => {
    setLocaleForTest("en");
    for (const entry of NOTICE_CASES) {
      expect(undoNoticeMessage(entry.code)).toBe(entry.en);
      expect(undoNoticeMessage(entry.code, undefined, "undo")).toBe(entry.en);
    }
    setLocaleForTest("zh-Hans");
    for (const entry of NOTICE_CASES) {
      expect(undoNoticeMessage(entry.code)).toBe(entry.zh);
      expect(undoNoticeMessage(entry.code, undefined, "undo")).toBe(entry.zh);
    }
    expect(undoNoticeMessage(undefined)).toBe("");
    expect(undoNoticeMessage("unknown_notice")).toBe("");
  });

  test("renders every redo direction notice code in en and zh-Hans", () => {
    setLocaleForTest("en");
    for (const entry of REDO_NOTICE_CASES) {
      expect(undoNoticeMessage(entry.code, undefined, "redo")).toBe(entry.en);
    }
    setLocaleForTest("zh-Hans");
    for (const entry of REDO_NOTICE_CASES) {
      expect(undoNoticeMessage(entry.code, undefined, "redo")).toBe(entry.zh);
    }
    expect(undoNoticeMessage(undefined, undefined, "redo")).toBe("");
    expect(undoNoticeMessage("unknown_notice", undefined, "redo")).toBe("");
  });

  test("renders restored_with_skipped with ICU plurals and locale list separators", () => {
    setLocaleForTest("en");
    expect(undoNoticeMessage("restored_with_skipped", { skipped_nodes: 1 })).toBe(
      "Restored; skipped 1 node",
    );
    expect(undoNoticeMessage("restored_with_skipped", { skipped_nodes: 2 })).toBe(
      "Restored; skipped 2 nodes",
    );
    expect(undoNoticeMessage("restored_with_skipped", { skipped_assets: 1 })).toBe(
      "Restored; skipped 1 asset",
    );
    expect(undoNoticeMessage("restored_with_skipped", { skipped_assets: 2 })).toBe(
      "Restored; skipped 2 assets",
    );
    expect(undoNoticeMessage("restored_with_skipped", { skipped_versions: 1 })).toBe(
      "Restored; skipped 1 version",
    );
    expect(undoNoticeMessage("restored_with_skipped", { skipped_versions: 2 })).toBe(
      "Restored; skipped 2 versions",
    );
    expect(undoNoticeMessage("restored_with_skipped", { skipped_edges: 1 })).toBe(
      "Restored; skipped 1 broken link",
    );
    expect(undoNoticeMessage("restored_with_skipped", { skipped_edges: 2 })).toBe(
      "Restored; skipped 2 broken links",
    );
    expect(
      undoNoticeMessage("restored_with_skipped", {
        skipped_nodes: 1,
        skipped_assets: 2,
        skipped_versions: 3,
        skipped_edges: 4,
      }),
    ).toBe("Restored; skipped 1 node, 2 assets, 3 versions, and 4 broken links");
    expect(
      undoNoticeMessage("restored_with_skipped", {
        skipped_versions: 2,
        skipped_edges: 1,
      }),
    ).toBe("Restored; skipped 2 versions and 1 broken link");
    expect(
      undoNoticeMessage("restored_with_skipped", { skipped_nodes: 1 }, "redo"),
    ).toBe("Redone; skipped 1 node");
    expect(
      undoNoticeMessage(
        "restored_with_skipped",
        { skipped_nodes: 1, skipped_edges: 2 },
        "redo",
      ),
    ).toBe("Redone; skipped 1 node and 2 broken links");

    setLocaleForTest("zh-Hans");
    expect(undoNoticeMessage("restored_with_skipped", { skipped_edges: 1 })).toBe(
      "已恢复，跳过 1 条失效连线",
    );
    expect(undoNoticeMessage("restored_with_skipped", { skipped_nodes: 2 })).toBe(
      "已恢复，跳过 2 个节点",
    );
    expect(
      undoNoticeMessage("restored_with_skipped", {
        skipped_nodes: 1,
        skipped_assets: 2,
        skipped_versions: 3,
        skipped_edges: 4,
      }),
    ).toBe("已恢复，跳过 1 个节点、2 个素材、3 个版本、4 条失效连线");
    expect(
      undoNoticeMessage("restored_with_skipped", {
        skipped_versions: 2,
        skipped_edges: 1,
      }),
    ).toBe("已恢复，跳过 2 个版本、1 条失效连线");
    expect(
      undoNoticeMessage("restored_with_skipped", { skipped_edges: 1 }, "redo"),
    ).toBe("已重做，跳过 1 条失效连线");
    expect(
      undoNoticeMessage("restored_with_skipped", { skipped_nodes: 2 }, "redo"),
    ).toBe("已重做，跳过 2 个节点");
  });

  test("omits zero or missing skipped counts and updates with the active locale", () => {
    setLocaleForTest("en");
    expect(undoNoticeMessage("restored_with_skipped", {})).toBe("");
    expect(undoNoticeMessage("restored_with_skipped", undefined)).toBe("");
    expect(undoNoticeMessage("restored_with_skipped", { skipped_edges: 0 })).toBe("");
    expect(undoNoticeMessage("restored_with_skipped", {}, "redo")).toBe("");
    expect(undoNoticeMessage("restored_with_skipped", undefined, "redo")).toBe("");

    expect(undoNoticeMessage("already_undone_or_expired")).toBe(
      "This action has already been undone or has expired",
    );
    setLocaleForTest("zh-Hans");
    expect(undoNoticeMessage("already_undone_or_expired")).toBe("该操作已撤销或已失效");
  });

  test("formats undo summaries with a live node name or action absence across locales", () => {
    setLocaleForTest("en");
    expect(undoSummaryMessage("edit_config", "Main Image")).toBe(
      "Undid: Main Image · Edit node config",
    );
    expect(undoSummaryMessage("create_node")).toBe("Undid: Create node");
    expect(undoSummaryMessage("edit_config", "Main Image", "undo")).toBe(
      "Undid: Main Image · Edit node config",
    );
    expect(undoSummaryMessage("edit_config", "Main Image", "redo")).toBe(
      "Redid: Main Image · Edit node config",
    );
    expect(undoSummaryMessage("create_node", undefined, "redo")).toBe("Redid: Create node");
    expect(undoSummaryMessage("move_nodes", "Main Image", "redo")).toBe(
      "Redid: Main Image · Move nodes",
    );
    setLocaleForTest("zh-Hans");
    expect(undoSummaryMessage("edit_config", "主图节点")).toBe("已撤销：主图节点 · 编辑节点配置");
    expect(undoSummaryMessage("create_node")).toBe("已撤销：创建节点");
    expect(undoSummaryMessage("edit_config", "主图节点", "redo")).toBe(
      "已重做：主图节点 · 编辑节点配置",
    );
    expect(undoSummaryMessage("create_node", undefined, "redo")).toBe("已重做：创建节点");
  });
});
