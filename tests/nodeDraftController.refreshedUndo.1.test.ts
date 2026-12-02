import { describe, expect, test } from "bun:test";
import type { NodeDraft } from "@/mygo";
import { draft, nodeReference, independentReference, controller, waitForController } from "./nodeDraftControllerFixtures";

describe("NodeDraftController refreshed dock undo", () => {
  test("refreshes the view while preserving an in-flight prompt", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      ordered_image_mode: false,
      errors: ["旧错误"],
      references: [nodeReference("source-a", "asset-a")],
    };
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    let refreshedInput: NodeDraft | undefined;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
      async (_nodeID, received) => {
        refreshedInput = structuredClone(received);
        refreshStarted.resolve();
        await releaseRefresh.promise;
        return {
          ...received,
          ordered_image_mode: true,
          errors: ["刷新后的错误"],
          warnings: ["刷新后的警告"],
        };
      },
    );
    value.initialize(initial);
    value.recordLocalEdit(
      initial,
      {
        ...initial,
        ordered_image_mode: true,
        errors: [],
        references: [
          nodeReference("source-a", "asset-a"),
          independentReference("changed", "first_frame"),
        ],
      },
      true,
      false,
    );
    await value.flush();
    const promptEpoch = value.snapshot.promptEpoch;

    const undoing = value.undoDockEdit();
    await refreshStarted.promise;
    value.editDraft({
      ...value.effectiveDraft()!,
      prompt: "刷新期间输入",
    });
    releaseRefresh.resolve();

    await expect(undoing).resolves.toEqual({ undone: true });
    expect(refreshedInput).toMatchObject({
      prompt: "初始提示词",
      references: initial.references,
    });
    expect(value.snapshot.promptEpoch).toBe(promptEpoch);
    expect(value.effectiveDraft()).toMatchObject({
      prompt: "刷新期间输入",
      ordered_image_mode: true,
      errors: ["刷新后的错误"],
      warnings: ["刷新后的警告"],
      references: initial.references,
    });
    await value.flush();
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("serializes two un-awaited undo requests", async () => {
    const initial = draft(1, "初始提示词");
    const refreshStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const refreshInputs: NodeDraft[] = [];
    let refreshCalls = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
      async (_nodeID, received) => {
        refreshCalls += 1;
        refreshInputs.push(structuredClone(received));
        if (refreshCalls === 1) {
          refreshStarted.resolve();
          await releaseFirst.promise;
        }
        return {
          ...received,
          ordered_image_mode: refreshCalls === 1,
        };
      },
    );
    value.initialize(initial);
    const firstEdit = {
      ...initial,
      params: { duration: "10" },
    };
    value.recordLocalEdit(initial, firstEdit);
    value.recordLocalEdit(firstEdit, {
      ...firstEdit,
      input_mode: "first-frame",
      params: { duration: "20" },
    });
    await value.flush();

    const firstUndo = value.undoDockEdit();
    const secondUndo = value.undoDockEdit();
    await refreshStarted.promise;
    await Promise.resolve();
    expect(refreshCalls).toBe(1);

    releaseFirst.resolve();
    await expect(firstUndo).resolves.toEqual({ undone: true });
    await expect(secondUndo).resolves.toEqual({ undone: true });
    await value.flush();

    expect(refreshCalls).toBe(2);
    expect(value.effectiveDraft()).toMatchObject({
      input_mode: "generate",
      prompt: "初始提示词",
      params: {},
    });
    expect(value.snapshot.canUndo).toBe(false);
  });

  test("keeps the undo entry when refreshView fails", async () => {
    const initial = draft(1, "初始提示词");
    let shouldFail = true;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
      async (_nodeID, received) => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error("刷新失败");
        }
        return {
          ...received,
          ordered_image_mode: true,
        };
      },
    );
    value.initialize(initial);
    value.recordLocalEdit(initial, {
      ...initial,
      params: { duration: "10" },
    });
    await value.flush();

    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: false,
      error: "刷新失败",
    });
    expect(value.snapshot.canUndo).toBe(true);
    expect(value.effectiveDraft()?.params).toEqual({
      duration: "10",
    });

    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: true,
    });
    await value.flush();
    expect(value.snapshot.canUndo).toBe(false);
    expect(value.effectiveDraft()?.params).toEqual({});
    expect(value.effectiveDraft()?.ordered_image_mode).toBe(true);
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("drops an in-flight refresh result after reset or discard", async () => {
    for (const action of ["reset", "discard"] as const) {
      const initial = {
        ...draft(1, "初始提示词"),
        params: { duration: "5" },
      };
      const resetDraft = {
        ...draft(7, "重置提示词"),
        params: { duration: "7" },
      };
      const refreshStarted = Promise.withResolvers<void>();
      const releaseRefresh = Promise.withResolvers<void>();
      const value = controller(
        async () => resetDraft,
        async (_nodeID, request) => ({
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        }),
        async (_nodeID, received) => {
          refreshStarted.resolve();
          await releaseRefresh.promise;
          return {
            ...received,
            prompt: "过期刷新提示词",
            ordered_image_mode: true,
            errors: ["过期刷新错误"],
          };
        },
      );
      value.initialize(initial);
      value.recordLocalEdit(initial, {
        ...initial,
        params: { duration: "10" },
      });
      await value.flush();

      const undoing = value.undoDockEdit();
      await refreshStarted.promise;
      await (action === "reset" ? value.reset(resetDraft) : value.discard());
      releaseRefresh.resolve();

      await expect(undoing).resolves.toEqual({ undone: false });
      expect(value.effectiveDraft()?.prompt).toBe(action === "reset" ? "重置提示词" : "初始提示词");
      expect(value.effectiveDraft()?.params).toEqual(
        action === "reset" ? { duration: "7" } : { duration: "10" },
      );
      expect(value.effectiveDraft()?.ordered_image_mode).toBeFalsy();
      expect(value.snapshot.canUndo).toBe(false);
    }
  });

  test("drops an in-flight refresh result after a conflict", async () => {
    const initial = draft(1, "初始提示词");
    const refreshed = draft(9, "服务端最新提示词");
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    const conflictStarted = Promise.withResolvers<void>();
    const conflictResult = Promise.withResolvers<NodeDraft>();
    let saveCalls = 0;
    const value = controller(
      async () => {
        conflictStarted.resolve();
        return conflictResult.promise;
      },
      async (_nodeID, request) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          return {
            ...structuredClone(request),
            revision: request.expected_revision + 1,
            expected_revision: request.expected_revision + 1,
          };
        }
        throw new Error("draft revision conflict");
      },
      async (_nodeID, received) => {
        refreshStarted.resolve();
        await releaseRefresh.promise;
        return {
          ...received,
          ordered_image_mode: true,
        };
      },
    );
    value.initialize(initial);
    value.recordLocalEdit(initial, {
      ...initial,
      params: { duration: "10" },
    });
    await value.flush();

    const undoing = value.undoDockEdit();
    await refreshStarted.promise;
    value.editDraft({
      ...value.effectiveDraft()!,
      prompt: "触发冲突",
    });
    await conflictStarted.promise;
    let settled = false;
    void undoing.then(() => {
      settled = true;
    });
    releaseRefresh.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    conflictResult.resolve(refreshed);
    await expect(undoing).resolves.toEqual({ undone: false });
    expect(value.effectiveDraft()).toMatchObject({
      revision: 9,
      prompt: "服务端最新提示词",
      params: {},
    });
    expect(value.effectiveDraft()?.ordered_image_mode).toBeFalsy();
    expect(value.snapshot.canUndo).toBe(false);
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("flush waits for an in-flight undo refresh before saving", async () => {
    const initial = draft(1, "初始提示词");
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    let saveCalls = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        saveCalls += 1;
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
      async (_nodeID, received) => {
        refreshStarted.resolve();
        await releaseRefresh.promise;
        return {
          ...received,
          ordered_image_mode: true,
        };
      },
    );
    value.initialize(initial);
    value.recordLocalEdit(initial, {
      ...initial,
      params: { duration: "10" },
    });
    await value.flush();
    const savesBeforeUndo = saveCalls;

    const undoing = value.undoDockEdit();
    await refreshStarted.promise;
    let flushed = false;
    const flushing = value.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(flushed).toBe(false);
    expect(saveCalls).toBe(savesBeforeUndo);

    releaseRefresh.resolve();
    await expect(undoing).resolves.toEqual({ undone: true });
    await flushing;
    expect(saveCalls).toBe(savesBeforeUndo + 1);
    expect(value.effectiveDraft()).toMatchObject({
      params: {},
      ordered_image_mode: true,
    });
  });

  test("retry waits for an in-flight undo refresh before saving", async () => {
    const initial = draft(1, "初始提示词");
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    const savedRequests: NodeDraft[] = [];
    let saveCalls = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          throw new Error("首次保存失败");
        }
        savedRequests.push(structuredClone(request));
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
      async (_nodeID, received) => {
        refreshStarted.resolve();
        await releaseRefresh.promise;
        return {
          ...received,
          ordered_image_mode: true,
        };
      },
    );
    value.initialize(initial);
    value.recordLocalEdit(initial, {
      ...initial,
      params: { duration: "10" },
    });
    await waitForController(value, () => Boolean(value.snapshot.failedSave));

    const undoing = value.undoDockEdit();
    await refreshStarted.promise;
    let retrySettled = false;
    const retrying = value.retry().then(() => {
      retrySettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(retrySettled).toBe(false);
    expect(saveCalls).toBe(1);

    releaseRefresh.resolve();
    await expect(undoing).resolves.toEqual({ undone: true });
    await retrying;

    expect(saveCalls).toBe(2);
    expect(savedRequests).toHaveLength(1);
    expect(savedRequests[0]).toMatchObject({
      expected_revision: 1,
      prompt: "初始提示词",
      params: {},
      ordered_image_mode: true,
    });
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("recomputes a stale refresh after the server sequence advances", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      references: [nodeReference("source-a", "old-a"), independentReference("old-image")],
    };
    const refreshStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const refreshInputs: NodeDraft[] = [];
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
      async (_nodeID, received) => {
        refreshInputs.push(structuredClone(received));
        if (refreshInputs.length === 1) {
          refreshStarted.resolve();
          await releaseFirst.promise;
          return {
            ...received,
            errors: ["过期刷新"],
          };
        }
        return {
          ...received,
          errors: ["最新刷新"],
        };
      },
    );
    value.initialize(initial);
    value.recordLocalEdit(
      initial,
      {
        ...initial,
        references: [nodeReference("source-a", "old-a"), independentReference("new-image")],
      },
      true,
      false,
    );
    await value.flush();

    const undoing = value.undoDockEdit();
    await refreshStarted.promise;
    value.editDraft(
      {
        ...value.effectiveDraft()!,
        references: [nodeReference("source-a", "server-new-a"), independentReference("new-image")],
      },
      true,
    );
    (
      value as unknown as {
        serverApplySeq: number;
      }
    ).serverApplySeq += 1;
    releaseFirst.resolve();

    await expect(undoing).resolves.toEqual({ undone: true });
    await value.flush();

    expect(refreshInputs).toHaveLength(2);
    expect(refreshInputs[1]!.references).toEqual([
      nodeReference("source-a", "server-new-a"),
      independentReference("old-image"),
    ]);
    expect(value.effectiveDraft()?.references).toEqual([
      nodeReference("source-a", "server-new-a"),
      independentReference("old-image"),
    ]);
    expect(value.effectiveDraft()?.errors).toEqual(["最新刷新"]);
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("retry waits for two queued undos during failedSave and sends one combined save", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      params: { duration: "5" },
    };
    const refreshStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const savedRequests: NodeDraft[] = [];
    let saveCalls = 0;
    let failFirst = true;
    let refreshCalls = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        saveCalls += 1;
        if (failFirst) {
          failFirst = false;
          throw new Error("首次保存失败");
        }
        savedRequests.push(structuredClone(request));
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
      async (_nodeID, received) => {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          refreshStarted.resolve();
          await releaseFirst.promise;
        }
        return received;
      },
    );
    value.initialize(initial);
    const firstEdit = {
      ...initial,
      params: { duration: "8" },
    };
    value.recordLocalEdit(initial, firstEdit);
    await waitForController(value, () => Boolean(value.snapshot.failedSave));
    value.recordLocalEdit(firstEdit, {
      ...firstEdit,
      params: { duration: "10" },
    });
    saveCalls = 0;
    savedRequests.length = 0;

    const firstUndo = value.undoDockEdit();
    const secondUndo = value.undoDockEdit();
    await refreshStarted.promise;
    const retrying = value.retry();
    await Promise.resolve();
    await Promise.resolve();
    expect(saveCalls).toBe(0);

    releaseFirst.resolve();
    await expect(firstUndo).resolves.toEqual({ undone: true });
    await expect(secondUndo).resolves.toEqual({ undone: true });
    await retrying;

    expect(saveCalls).toBe(1);
    expect(savedRequests).toHaveLength(1);
    expect(savedRequests[0]).toMatchObject({
      expected_revision: 1,
      params: { duration: "5" },
    });
    expect(value.snapshot.canUndo).toBe(false);
  });
});
