import { describe, expect, test } from "bun:test";
import type { NodeDraft } from "@/mygo";
import { draft, nodeReference, controller, waitForController } from "./nodeDraftControllerFixtures";

describe("NodeDraftController refreshed dock undo", () => {

  test("server draft apply preserves server prompt when only wires change concurrently", async () => {
    const initial: NodeDraft = {
      ...draft(1, "旧提示词"),
      references: [nodeReference("node-a", "asset-a")],
    };
    const executeStarted = Promise.withResolvers<void>();
    const releaseExecute = Promise.withResolvers<void>();
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    value.initialize(initial);

    const applying = value.applyServerDraft(async (expectedRevision) => {
      executeStarted.resolve();
      await releaseExecute.promise;
      return {
        ...draft(expectedRevision + 1, "服务端应用后提示词"),
        references: [nodeReference("node-b", "asset-b")],
      };
    });
    await executeStarted.promise;

    const current = value.effectiveDraft()!;
    value.editDraft(
      {
        ...current,
        references: [...current.references, nodeReference("node-c", "asset-c")],
      },
      true,
    );

    releaseExecute.resolve();
    await applying;
    await value.flush();

    expect(value.snapshot.confirmedDraft?.prompt).toBe("服务端应用后提示词");
    expect(value.effectiveDraft()?.references.map((slot) => slot.source_node_id)).toEqual([
      "node-b",
      "node-c",
    ]);
  });

  test("retry and flush propagate conflict readback errors instead of swallowing them", async () => {
    for (const entry of ["retry", "flush"] as const) {
      const initial = draft(1, "初始提示词");
      let saveCalls = 0;
      const value = controller(
        async () => {
          throw new Error("readback db error");
        },
        async (_nodeID, request) => {
          saveCalls += 1;
          if (saveCalls === 1) throw new Error("首次保存失败");
          if (saveCalls === 2) throw new Error("draft revision conflict");
          return request;
        },
      );
      value.initialize(initial);
      value.editDraft({ ...initial, prompt: "等待重试" });
      await waitForController(
        value,
        () => Boolean(value.snapshot.failedSave) && !value.snapshot.saving,
      );

      await expect(entry === "retry" ? value.retry() : value.flush()).rejects.toThrow(
        "draft revision conflict: readback db error",
      );
      expect(value.snapshot.failedSave?.error).toBe("draft revision conflict: readback db error");
    }
  });

  test("direct flush propagates conflict readback error", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(
      async () => {
        throw new Error("readback db error");
      },
      async () => {
        throw new Error("draft revision conflict");
      },
    );
    value.initialize(initial);
    value.editDraft({ ...initial, prompt: "直接冲突" });

    await expect(value.flush()).rejects.toThrow("draft revision conflict: readback db error");
    expect(value.snapshot.failedSave?.error).toBe("draft revision conflict: readback db error");
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("in-flight retry interrupted by reset does not throw post-reset save error", async () => {
    const initial = draft(1, "旧草稿");
    const replacement = draft(10, "新草稿");
    const retrySaveStarted = Promise.withResolvers<void>();
    const releaseRetrySave = Promise.withResolvers<void>();
    let saves = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        saves += 1;
        if (saves === 1) throw new Error("旧失败");
        if (saves === 2) {
          retrySaveStarted.resolve();
          await releaseRetrySave.promise;
          return {
            ...structuredClone(request),
            revision: request.expected_revision + 1,
            expected_revision: request.expected_revision + 1,
          };
        }
        throw new Error("新草稿保存失败");
      },
    );
    value.initialize(initial);
    value.editDraft({ ...initial, prompt: "旧修改" });
    await waitForController(
      value,
      () => Boolean(value.snapshot.failedSave) && !value.snapshot.saving,
    );

    const retrying = value.retry().then(
      () => "ok",
      (cause) => (cause as Error).message,
    );
    await retrySaveStarted.promise;

    value.reset(replacement);
    value.editDraft({ ...replacement, prompt: "新修改" });
    releaseRetrySave.resolve();
    await waitForController(
      value,
      () => Boolean(value.snapshot.failedSave) && !value.snapshot.saving,
    );

    expect(await retrying).toBe("ok");
    expect(value.snapshot.failedSave?.error).toBe("新草稿保存失败");
  });
});
