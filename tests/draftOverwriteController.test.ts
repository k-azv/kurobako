import { describe, expect, test } from "bun:test";
import { DraftPreviewChangedError } from "@/features/configuration/draftControllerTypes";
import type { NodeDraft } from "@/mygo";
import { controller, draft, independentReference } from "./nodeDraftControllerFixtures";

describe("draft overwrite revision guard", () => {
  test("rejects a stale preview before dispatching a server write", async () => {
    const initial = draft(4, "预览时的草稿");
    let saveCalls = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        saveCalls += 1;
        return { ...structuredClone(request), revision: request.expected_revision + 1 };
      },
    );
    value.initialize(initial);

    await expect(
      value.applyVersionConfig(
        async (expectedRevision, baseDraft) => ({
          draft: {
            ...structuredClone(baseDraft),
            revision: expectedRevision + 1,
            prompt: "不应写入",
          },
          notice: "不应写入",
        }),
        { expectedRevision: 3 },
      ),
    ).rejects.toBeInstanceOf(DraftPreviewChangedError);

    expect(saveCalls).toBe(0);
    expect(value.snapshot.canUndo).toBe(false);
    expect(value.snapshot.undoableApplicationToken).toBeUndefined();
  });
});

describe("draft application undo receipt", () => {
  test("exposes only the latest server application token until an independent edit", async () => {
    const initial = draft(1, "原草稿");
    let current = initial;
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        current = {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return structuredClone(current);
      },
    );
    value.initialize(initial);

    const applied = await value.applyVersionConfig(
      async (expectedRevision, baseDraft) => ({
        draft: {
          ...structuredClone(baseDraft),
          revision: expectedRevision + 1,
          expected_revision: expectedRevision + 1,
          prompt: "应用后的草稿",
        },
        notice: "已应用",
      }),
      { coupledToken: "application-token", expectedRevision: 1 },
    );

    expect(applied.coupledTracked).toBe(true);
    expect(value.snapshot.undoableApplicationToken).toBe("application-token");
    expect(value.snapshot.canUndo).toBe(true);

    const live = value.effectiveDraft()!;
    value.recordLocalEdit(live, {
      ...structuredClone(live),
      prompt: "后续编辑",
    } as NodeDraft);

    expect(value.snapshot.undoableApplicationToken).toBeUndefined();
    await expect(value.tryUndoCoupledApply("application-token")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
  });

  test("reverting a saved-prompt-style application restores the previous draft without later edits returning", async () => {
    const initial = {
      ...draft(1, "旧草稿"),
      references: [independentReference("old-asset")],
    };
    let current = initial;
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        current = {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return structuredClone(current);
      },
    );
    value.initialize(initial);

    await value.applyVersionConfig(
      async (expectedRevision, baseDraft) => ({
        draft: {
          ...structuredClone(baseDraft),
          revision: expectedRevision + 1,
          expected_revision: expectedRevision + 1,
          prompt: "提示词应用",
          references: [independentReference("new-asset")],
        },
        notice: "已应用提示词",
      }),
      { coupledToken: "prompt-application", expectedRevision: 1 },
    );
    expect(value.snapshot.undoableApplicationToken).toBe("prompt-application");

    await expect(value.tryUndoCoupledApply("prompt-application")).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    expect(value.snapshot.pendingDraft?.prompt).toBe("旧草稿");
    expect(value.snapshot.pendingDraft?.references).toEqual([
      independentReference("old-asset"),
    ]);
    expect(value.snapshot.undoableApplicationToken).toBeUndefined();
  });
});
