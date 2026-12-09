import { describe, expect, mock, test } from "bun:test";
import { DraftApplyNotice } from "@/features/configuration/DraftOverwriteDialog";
import { click, render } from "./helpers/dom";

describe("DraftApplyNotice", () => {
  test("renders applied label and wires undo and dismiss actions", async () => {
    const onUndo = mock(() => {});
    const onDismiss = mock(() => {});
    const view = await render(
      <DraftApplyNotice
        receipt={{ nodeID: "node", label: "已应用提示词" }}
        onUndo={onUndo}
        onDismiss={onDismiss}
      />,
    );
    expect(view.byTestID("draft-apply-notice").textContent).toContain("已应用提示词");

    await click(view.byTestID("undo-draft-apply"));
    expect(onUndo).toHaveBeenCalledTimes(1);

    await click(document.querySelector<HTMLButtonElement>('[aria-label="关闭应用提示"]')!);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
