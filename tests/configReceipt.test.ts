import { afterEach, describe, expect, test } from "bun:test";
import {
  formatReceiptLabel,
  formatReceiptSkippedSummary,
  formatReceiptUndoActionLabel,
  formatReceiptUndoneNotice,
  receiptSkippedFromApplyResult,
} from "@/components/shared/configReceipt";
import type { ConfigApplicationReceipt } from "@/components/shared/workspaceContracts";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";

afterEach(() => {
  resetLocaleForTest();
});

const skipped = {
  removedCount: 1,
  removedNames: ["旧图"],
  unwiredTextCount: 2,
  unwiredTextNames: ["提示 A", "提示 B"],
};

describe("structured config application receipts", () => {
  test("formats switch-version-with-config copy distinctly from config-only and saved prompt receipts", () => {
    setLocaleForTest("zh-Hans");
    const switched: ConfigApplicationReceipt = {
      kind: "switch-version-with-config",
      nodeID: "node",
      versionNumber: 2,
      skipped,
      undoCommandID: "cmd-switch",
    };
    expect(formatReceiptLabel(switched)).toBe(
      "已切换至 V2 并应用配置（已跳过 1 项已删除参考（旧图）、2 项未连线文本输入（提示 A、提示 B））",
    );
    expect(formatReceiptLabel({ ...switched, versionNumber: undefined })).toBe(
      "已切换版本并应用配置（已跳过 1 项已删除参考（旧图）、2 项未连线文本输入（提示 A、提示 B））",
    );
    expect(formatReceiptUndoActionLabel(switched)).toBe("撤销版本切换与配置应用");
    expect(formatReceiptUndoneNotice(switched)).toBe("已撤销版本切换与配置应用");

    const configOnly: ConfigApplicationReceipt = {
      kind: "apply-config-only",
      nodeID: "node",
      versionNumber: 2,
      undoCommandID: "cmd-config",
    };
    expect(formatReceiptLabel(configOnly)).toBe("已应用 V2 配置");
    expect(formatReceiptUndoActionLabel(configOnly)).toBe("撤销配置覆盖");
    expect(formatReceiptUndoneNotice(configOnly)).toBe("已撤销本次应用");
    expect(formatReceiptLabel({ ...configOnly, undoCommandID: undefined })).toBe(
      "当前配置已与 V2 一致",
    );
    expect(formatReceiptLabel({ ...configOnly, versionNumber: undefined })).toBe(
      "已应用生成版本配置",
    );
    expect(
      formatReceiptLabel({ ...configOnly, versionNumber: undefined, undoCommandID: undefined }),
    ).toBe("当前配置已一致");

    const prompt: ConfigApplicationReceipt = {
      kind: "apply-saved-prompt",
      nodeID: "node",
      promptName: "参考配置",
      undoCommandID: "cmd-prompt",
    };
    expect(formatReceiptLabel(prompt)).toBe("已应用提示词「参考配置」");
    expect(formatReceiptUndoActionLabel(prompt)).toBe("撤销配置覆盖");
    expect(formatReceiptUndoneNotice(prompt)).toBe("已撤销本次应用");
    expect(formatReceiptLabel({ ...prompt, undoCommandID: undefined })).toBe(
      "提示词「参考配置」配置已是最新",
    );
  });

  test("renders receipt prose in the active English locale", () => {
    setLocaleForTest("en");
    const switched: ConfigApplicationReceipt = {
      kind: "switch-version-with-config",
      nodeID: "node",
      versionNumber: 3,
      skipped,
      undoCommandID: "cmd-switch",
    };
    expect(formatReceiptLabel(switched)).toBe(
      "Switched to V3 and applied config (Skipped 1 deleted reference (旧图) and 2 unlinked text inputs (提示 A and 提示 B))",
    );
    expect(formatReceiptUndoActionLabel(switched)).toBe("Undo version switch and config application");
    expect(formatReceiptUndoneNotice(switched)).toBe("Undid version switch and config application");
    expect(
      formatReceiptLabel({
        kind: "apply-config-only",
        nodeID: "node",
        versionNumber: 3,
        undoCommandID: "cmd-config",
      }),
    ).toBe("Applied V3 config");
    expect(
      formatReceiptLabel({
        kind: "apply-config-only",
        nodeID: "node",
        versionNumber: 3,
      }),
    ).toBe("Config already matches V3");
    expect(
      formatReceiptLabel({
        kind: "apply-saved-prompt",
        nodeID: "node",
        promptName: "Recipe",
        undoCommandID: "cmd-prompt",
      }),
    ).toBe('Applied prompt "Recipe"');
  });

  test("drops blank skipped names instead of rendering empty parentheses", () => {
    const normalized = receiptSkippedFromApplyResult({
      skipped_removed_count: 1,
      skipped_removed_names: ["", "   "],
      skipped_unwired_text_count: 2,
      skipped_unwired_text_names: ["  ", " 脚本说明 ", ""],
    });
    expect(normalized).toEqual({
      removedCount: 1,
      removedNames: [],
      unwiredTextCount: 2,
      unwiredTextNames: ["脚本说明"],
    });

    setLocaleForTest("zh-Hans");
    expect(formatReceiptSkippedSummary(normalized)).toBe(
      "已跳过 1 项已删除参考、2 项未连线文本输入（脚本说明）",
    );
    expect(
      formatReceiptSkippedSummary({
        removedCount: 0,
        removedNames: [],
        unwiredTextCount: 1,
        unwiredTextNames: [""],
      }),
    ).toBe("已跳过 1 项未连线文本输入");

    setLocaleForTest("en");
    expect(
      formatReceiptSkippedSummary({
        removedCount: 0,
        removedNames: [],
        unwiredTextCount: 1,
        unwiredTextNames: ["", "   "],
      }),
    ).toBe("Skipped 1 unlinked text input");
  });
});
