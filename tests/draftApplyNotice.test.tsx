import { describe, expect, test } from "bun:test";
import { act } from "react";
import { DraftApplyNotice } from "@/features/configuration/DraftApplyNotice";
import { render } from "./helpers/dom";
import { createDraftHarness } from "./helpers/draftController";

describe("DraftApplyNotice", () => {
  test("disappears when a later draft edit invalidates the application receipt", async () => {
    const hd = createDraftHarness({ initialDraft: { prompt: "原草稿" } });
    await hd.controller.applyVersionConfig(
      async (rev, base) => ({
        draft: { ...base, revision: rev + 1, expected_revision: rev + 1, prompt: "应用后" },
        notice: "已应用",
      }),
      { coupledToken: "receipt", expectedRevision: 1 },
    );

    const view = await render(
      <DraftApplyNotice
        controller={hd.controller}
        receipt={{ nodeID: "node", token: "receipt", label: "已应用提示词" }}
        onUndo={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();

    await act(async () => {
      hd.controller.editDraft({
        ...structuredClone(hd.controller.effectiveDraft()!),
        prompt: "后续编辑",
      });
    });
    expect(view.queryTestID("draft-apply-notice")).toBeNull();
  });
});
