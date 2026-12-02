import { describe, expect, test } from "bun:test";
import type { NodeDraft } from "@/mygo";
import { draft, controller } from "./nodeDraftControllerFixtures";

describe("NodeDraftController draft undo", () => {

  test("keeps a version undo entry when its save fails", async () => {
    const initial = draft(1, "初始提示词");
    let failNextSave = true;
    let current = initial;
    const savedRequests: NodeDraft[] = [];
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        if (failNextSave) {
          failNextSave = false;
          throw new Error("参考素材已删除");
        }
        savedRequests.push(structuredClone(request));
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
          prompt: "版本提示词",
        },
        notice: "已应用版本配置",
      }),
      { coupledToken: "failing-save" },
    );

    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: false,
      error: "参考素材已删除",
    });
    expect(value.snapshot.pendingDraft?.prompt).toBe("版本提示词");
    expect(value.snapshot.applyNotice).toBe("已应用版本配置");
    expect(value.snapshot.canUndo).toBe(true);

    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: true,
    });
    expect(value.snapshot.pendingDraft?.prompt).toBe("初始提示词");
    expect(value.snapshot.applyNotice).toBe("");
    expect(value.snapshot.canUndo).toBe(false);
  });

  test("clears undo state when the controller resets", async () => {
    const initial = draft(1, "初始提示词");
    const savedRequests: NodeDraft[] = [];
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        savedRequests.push(structuredClone(request));
        return request;
      },
    );
    value.initialize(initial);
    await value.applyVersionConfig(
      async (expectedRevision, baseDraft) => ({
        draft: {
          ...structuredClone(baseDraft),
          revision: expectedRevision + 1,
          expected_revision: expectedRevision + 1,
          prompt: "版本提示词",
        },
        notice: "已应用版本配置",
      }),
      { coupledToken: "reset" },
    );

    value.reset(draft(5, "重置提示词"));
    expect(value.snapshot.applyNotice).toBe("");
    expect(value.snapshot.canUndo).toBe(false);
    await expect(value.tryUndoCoupledApply("reset")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(savedRequests).toHaveLength(0);
    expect(value.snapshot.pendingDraft?.prompt).toBe("重置提示词");
  });

  test("drops coupled tracking after a revision conflict", async () => {
    const initial = draft(1, "初始提示词");
    const refreshed = draft(7, "刷新提示词");
    const value = controller(
      async () => refreshed,
      async () => {
        throw new Error("draft revision conflict");
      },
    );
    value.initialize(initial);
    await value.applyVersionConfig(
      async (expectedRevision, baseDraft) => ({
        draft: {
          ...structuredClone(baseDraft),
          revision: expectedRevision + 1,
          expected_revision: expectedRevision + 1,
          prompt: "版本提示词",
        },
        notice: "已应用版本配置",
      }),
      { coupledToken: "conflicted" },
    );

    await expect(
      value.applyServerDraft(async () => {
        throw new Error("draft revision conflict");
      }),
    ).rejects.toThrow("已刷新为最新保存版本");
    expect(value.snapshot.canUndo).toBe(false);
    expect(value.snapshot.applyNotice).toBe("");
    await expect(value.tryUndoCoupledApply("conflicted")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
  });
});

describe("NodeDraftController draft undo", () => {

  test("leaves undo state unchanged when version application fails", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(
      async () => initial,
      async () => initial,
    );
    value.initialize(initial);
    value.setApplyNotice("旧提示");
    expect(value.snapshot.applyNotice).toBe("旧提示");

    await expect(
      value.applyVersionConfig(async () => {
        throw new Error("version draft conflict");
      }),
    ).rejects.toThrow("version draft conflict");

    expect(value.snapshot.applyNotice).toBe("旧提示");
    expect(value.snapshot.canUndo).toBe(false);
  });
});
