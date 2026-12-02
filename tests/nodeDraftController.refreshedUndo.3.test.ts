import { describe, expect, test } from "bun:test";
import type { Asset, NodeDraft } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { draft, nodeReference, independentReference, controller, waitForController, uploadedAsset } from "./nodeDraftControllerFixtures";

describe("NodeDraftController refreshed dock undo", () => {

  test("reset during conflict upload cleanup ignores stale notice and refreshEpoch", async () => {
    const initial = draft(1, "初始提示词");
    const cleaning = Promise.withResolvers<void>();
    const releaseClean = Promise.withResolvers<void>();
    const value = new NodeDraftController("node-a", {
      load: async () => draft(10, "服务端版本"),
      save: async () => {
        throw new Error("draft revision conflict: expected 1, got 10");
      },
      refreshView: async (_id, valueDraft) => valueDraft,
      deleteAsset: async () => {
        cleaning.resolve();
        await releaseClean.promise;
      },
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);

    const token = value.beginUpload("image");
    await value.commitUploadedAsset(token, { id: "asset-1" } as Asset, (base) => ({
      ...base,
      references: [independentReference("asset-1", "reference")],
    }));
    await cleaning.promise;

    value.reset(draft(11, "已重置"));
    const refreshAfterReset = value.snapshot.refreshEpoch;
    const conflictSettled = Promise.withResolvers<void>();
    const unsubscribe = value.subscribe(() => {
      if (!value.snapshot.saving) conflictSettled.resolve();
    });

    releaseClean.resolve();
    await conflictSettled.promise;
    unsubscribe();

    expect(value.snapshot.conflictNotice).toBe("");
    expect(value.snapshot.refreshEpoch).toBe(refreshAfterReset);
  });

  test("synchronous reset in subscribe prevents dispatching stale server or drain save", async () => {
    const initial = draft(1, "初始提示词");
    const savedRevisions: number[] = [];
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        savedRevisions.push(request.expected_revision);
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);

    let versionExecuteCalls = 0;
    const unsubscribe = value.subscribe(() => {
      if (value.snapshot.saveAttempts === 1) {
        unsubscribe();
        value.reset(draft(10, "同步重置"));
      }
    });

    await value
      .applyVersionConfig(async () => {
        versionExecuteCalls += 1;
        return { draft: draft(2, "版本 A"), notice: "" };
      })
      .catch(() => {});
    expect(versionExecuteCalls).toBe(0);

    const unsubscribeDrain = value.subscribe(() => {
      if (value.snapshot.saveAttempts === 2) {
        unsubscribeDrain();
        value.reset(draft(12, "派发前重置"));
      }
    });
    value.editDraft({ ...draft(10, "同步重置"), prompt: "取消保存" });
    await value.flush();

    expect(savedRevisions).toEqual([]);
    expect(value.effectiveDraft()).toMatchObject({
      revision: 12,
      prompt: "派发前重置",
    });
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("version apply conflict readback respects reset and auto-drains subsequent edit", async () => {
    for (const rejectLoad of [false, true]) {
      const initial = draft(1, "初始提示词");
      const loadStarted = Promise.withResolvers<void>();
      const readback = Promise.withResolvers<NodeDraft>();
      const requests: NodeDraft[] = [];
      const value = controller(
        async () => {
          loadStarted.resolve();
          return readback.promise;
        },
        async (_nodeID, request) => {
          requests.push(request);
          return {
            ...structuredClone(request),
            revision: request.expected_revision + 1,
            expected_revision: request.expected_revision + 1,
          };
        },
      );
      value.initialize(initial);

      const apply = value
        .applyVersionConfig(async () => {
          throw new Error("draft revision conflict: expected 1, got 10");
        })
        .catch((cause) => cause);
      await loadStarted.promise;

      const resetDraft = draft(11, "已重置");
      value.reset(resetDraft);
      value.editDraft({ ...resetDraft, prompt: "重置后输入" });
      if (rejectLoad) readback.reject(new Error("load failed"));
      else readback.resolve(draft(10, "旧服务端草稿"));

      await apply;
      await waitForController(
        value,
        () => !value.snapshot.saving && value.snapshot.pendingCount === 0,
      );
      expect(value.effectiveDraft()).toMatchObject({
        revision: 12,
        prompt: "重置后输入",
      });
      expect(value.snapshot.conflictNotice).toBe("");
      expect(requests.map((request) => request.expected_revision)).toEqual([11]);
    }
  });

  test("failed version undo still blocks flush after a pending prompt saves", async () => {
    const initial = { ...draft(1, "初始提示词"), params: { size: "original" } };
    const undoStarted = Promise.withResolvers<void>();
    const undoFailure = Promise.withResolvers<NodeDraft>();
    const promptRelease = Promise.withResolvers<void>();
    let writes = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        if (++writes === 1) {
          undoStarted.resolve();
          return undoFailure.promise;
        }
        await promptRelease.promise;
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);
    await value.applyVersionConfig(async () => ({
      draft: { ...draft(2, "版本 A"), params: { size: "version" } },
      notice: "",
    }));

    const undo = value.undoDockEdit();
    await undoStarted.promise;
    value.editDraft({ ...value.effectiveDraft()!, prompt: "撤销期间输入" });
    undoFailure.reject(new Error("undo save failed"));
    await expect(undo).resolves.toEqual({
      undone: false,
      error: "undo save failed",
    });

    const saved = waitForController(value, () => !value.snapshot.saving);
    promptRelease.resolve();
    await saved;
    expect(value.effectiveDraft()).toMatchObject({
      prompt: "撤销期间输入",
      params: { size: "version" },
    });
    expect(value.snapshot.canUndo).toBe(true);
    await expect(value.flush()).rejects.toThrow("undo save failed");
  });

  test("coupled version undo write failure blocks flush", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(
      async () => initial,
      async () => {
        throw new Error("undo save failed");
      },
    );
    value.initialize(initial);
    await value.applyVersionConfig(async () => ({ draft: draft(2, "版本 A"), notice: "" }), {
      coupledToken: "coupled-fail",
    });

    const undo = value.tryUndoCoupledApply("coupled-fail");
    const flushed = value.flush().then(
      () => "ok",
      (cause) => (cause as Error).message,
    );
    await expect(undo).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: false,
      error: "undo save failed",
    });
    await expect(flushed).resolves.toBe("undo save failed");
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("server apply enqueued from planning notification waits for preceding failed edit", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    value.initialize(initial);

    let writes = 0;
    let applied: Promise<string> | undefined;
    const unsubscribe = value.subscribe(() => {
      if (!value.snapshot.planning) return;
      unsubscribe();
      applied = value
        .applyServerDraft(async () => {
          writes += 1;
          return draft(2, "written");
        })
        .then(
          () => "ok",
          (cause) => (cause as Error).message,
        );
    });

    await expect(
      value.enqueueDraftEdit(async () => {
        throw new Error("plan failed");
      }),
    ).rejects.toThrow("plan failed");
    expect(writes).toBe(0);
    expect(await applied).toBe("plan failed");
  });

  test("concurrent wire update during version undo preserves reverted independent assets", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      references: [independentReference("original-ref", "reference")],
    };
    const undoStarted = Promise.withResolvers<void>();
    const undoRelease = Promise.withResolvers<void>();
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        if (request.expected_revision === 2) {
          undoStarted.resolve();
          await undoRelease.promise;
        }
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);
    await value.applyVersionConfig(async () => ({
      draft: {
        ...draft(2, "版本 A"),
        references: [independentReference("version-ref", "reference")],
      },
      notice: "",
    }));

    const undo = value.undoDockEdit();
    await undoStarted.promise;
    const live = value.effectiveDraft()!;
    const wire = nodeReference("added-node", "added-asset");
    value.editDraft(
      {
        ...live,
        prompt: "并发连线输入",
        references: [...live.references, wire],
      },
      true,
    );
    undoRelease.resolve();

    await expect(undo).resolves.toEqual({ undone: true });
    await value.flush();
    expect(value.effectiveDraft()?.prompt).toBe("并发连线输入");
    expect(value.effectiveDraft()?.references.map((slot) => slot.asset_id)).toEqual([
      "original-ref",
      "added-asset",
    ]);
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("retry queued before reset does not write a failure created after reset", async () => {
    const initial = draft(1, "旧草稿");
    const replacement = draft(10, "新草稿");
    const planStarted = Promise.withResolvers<void>();
    const planRelease = Promise.withResolvers<void>();
    const revisions: number[] = [];
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        revisions.push(request.expected_revision);
        throw new Error("save failed");
      },
    );
    value.initialize(initial);
    value.editDraft({ ...initial, prompt: "旧失败草稿" });
    await waitForController(
      value,
      () => Boolean(value.snapshot.failedSave) && !value.snapshot.saving,
    );

    const editing = value.enqueueDraftEdit(async (base) => {
      planStarted.resolve();
      await planRelease.promise;
      return base;
    });
    await planStarted.promise;
    const retrying = value.retry().then(
      () => "ok",
      (cause) => (cause as Error).message,
    );

    value.reset(replacement);
    value.editDraft({ ...replacement, prompt: "重置后失败草稿" });
    await waitForController(
      value,
      () => Boolean(value.snapshot.failedSave) && !value.snapshot.saving,
    );

    planRelease.resolve();
    await expect(editing).resolves.toBeUndefined();
    expect(await retrying).toBe("ok");
    expect(revisions).toEqual([1, 10]);
  });

  test("discard cleanup does not advance refreshEpoch of a later reset", async () => {
    const initial = draft(1, "初始提示词");
    const deleting = Promise.withResolvers<void>();
    const deleteRelease = Promise.withResolvers<void>();
    const value = new NodeDraftController("node-discard", {
      load: async () => initial,
      save: async () => {
        throw new Error("save failed");
      },
      refreshView: async (_id, valueDraft) => valueDraft,
      deleteAsset: async () => {
        deleting.resolve();
        await deleteRelease.promise;
      },
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);
    await value.commitUploadedAsset(
      value.beginUpload("image"),
      uploadedAsset("pending-asset"),
      (base) => ({
        ...base,
        references: [independentReference("pending-asset", "reference")],
      }),
    );
    await waitForController(
      value,
      () => Boolean(value.snapshot.failedSave) && !value.snapshot.saving,
    );

    const discarding = value.discard();
    await deleting.promise;
    value.reset(draft(10, "新草稿"));
    const refreshAfterReset = value.snapshot.refreshEpoch;

    deleteRelease.resolve();
    await discarding;
    expect(value.snapshot.refreshEpoch).toBe(refreshAfterReset);
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("failed coupled undo exposes failedUndoError and recovers via retry or discard", async () => {
    for (const action of ["retry", "discard"] as const) {
      const initial = draft(1, "初始提示词");
      let failUndo = true;
      const value = controller(
        async () => initial,
        async (_nodeID, request) => {
          if (failUndo) {
            throw new Error("coupled save failed");
          }
          return {
            ...structuredClone(request),
            revision: request.expected_revision + 1,
            expected_revision: request.expected_revision + 1,
          };
        },
      );
      value.initialize(initial);
      await value.applyVersionConfig(
        async () => ({ draft: draft(2, "版本 A"), notice: "已应用" }),
        { coupledToken: "coupled-recover" },
      );

      await expect(value.tryUndoCoupledApply("coupled-recover")).resolves.toEqual({
        reverted: false,
        skippedDueToIndependentEdit: false,
        error: "coupled save failed",
      });
      expect(value.snapshot.failedUndoError).toBe("coupled save failed");
      await expect(value.flush()).rejects.toThrow("coupled save failed");

      failUndo = false;
      if (action === "retry") {
        await value.retry();
        expect(value.effectiveDraft()?.prompt).toBe("初始提示词");
      } else {
        await value.discard();
        expect(value.effectiveDraft()?.prompt).toBe("版本 A");
      }
      expect(value.snapshot.failedUndoError).toBeUndefined();
      expect(value.snapshot.canUndo).toBe(false);
      await expect(value.flush()).resolves.toBeUndefined();
    }
  });

  test("failed dock version undo recovers via retry", async () => {
    const initial = draft(1, "初始提示词");
    let failUndo = true;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        if (failUndo) {
          throw new Error("dock undo failed");
        }
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);
    await value.applyVersionConfig(async () => ({
      draft: draft(2, "版本 A"),
      notice: "已应用",
    }));

    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: false,
      error: "dock undo failed",
    });
    expect(value.snapshot.failedUndoError).toBe("dock undo failed");
    await expect(value.flush()).rejects.toThrow("dock undo failed");

    failUndo = false;
    await value.retry();
    expect(value.snapshot.failedUndoError).toBeUndefined();
    expect(value.effectiveDraft()?.prompt).toBe("初始提示词");
    expect(value.snapshot.canUndo).toBe(false);
    await expect(value.flush()).resolves.toBeUndefined();
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("conflict readback preserves server wire additions and deletions while keeping concurrent wire", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      references: [nodeReference("node-a", "asset-a")],
    };
    const serverUpdated = {
      ...draft(5, "服务端更新"),
      references: [nodeReference("node-b", "asset-b")],
    };
    const loading = Promise.withResolvers<void>();
    const releaseLoad = Promise.withResolvers<void>();
    const value = controller(
      async () => {
        loading.resolve();
        await releaseLoad.promise;
        return serverUpdated;
      },
      async (_nodeID, request) => {
        if (request.expected_revision === 1) {
          throw new Error("draft revision conflict: expected 1, got 5");
        }
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);
    value.editDraft({ ...initial, prompt: "触发冲突保存" });
    await loading.promise;

    const current = value.effectiveDraft()!;
    value.editDraft(
      {
        ...current,
        references: [...current.references, nodeReference("node-c", "asset-c")],
      },
      true,
    );

    releaseLoad.resolve();
    await waitForController(
      value,
      () => !value.snapshot.saving && value.snapshot.confirmedDraft?.revision === 6,
    );
    expect(value.effectiveDraft()?.references.map((slot) => slot.source_node_id)).toEqual([
      "node-b",
      "node-c",
    ]);
  });

  test("conflict readback preserves server prompt and concurrent wires even after pre-conflict ref edits", async () => {
    for (const editedRefsBeforeConflict of [false, true]) {
      const initial: NodeDraft = {
        ...draft(1, "旧本地提示词"),
        references: [nodeReference("node-a", "asset-a")],
      };
      const serverUpdated: NodeDraft = {
        ...draft(5, "服务端新提示词"),
        references: [nodeReference("node-b", "asset-b")],
      };
      const loading = Promise.withResolvers<void>();
      const releaseLoad = Promise.withResolvers<void>();
      const savedRequests: NodeDraft[] = [];
      const value = controller(
        async () => {
          loading.resolve();
          await releaseLoad.promise;
          return serverUpdated;
        },
        async (_nodeID, request) => {
          if (request.expected_revision === 1) {
            throw new Error("draft revision conflict: expected 1, got 5");
          }
          savedRequests.push(structuredClone(request));
          return {
            ...structuredClone(request),
            revision: request.expected_revision + 1,
            expected_revision: request.expected_revision + 1,
          };
        },
      );
      value.initialize(initial);
      value.editDraft(
        {
          ...initial,
          prompt: "触发冲突前提示词",
          references: editedRefsBeforeConflict
            ? [...initial.references, nodeReference("node-pre", "asset-pre")]
            : initial.references,
        },
        editedRefsBeforeConflict,
      );
      await loading.promise;

      const current = value.effectiveDraft()!;
      value.editDraft(
        {
          ...current,
          references: [...current.references, nodeReference("node-c", "asset-c")],
        },
        true,
      );

      releaseLoad.resolve();
      await waitForController(
        value,
        () => !value.snapshot.saving && value.snapshot.confirmedDraft?.revision === 6,
      );
      expect(savedRequests).toHaveLength(1);
      expect(savedRequests[0]?.prompt).toBe("服务端新提示词");
      expect(value.effectiveDraft()?.prompt).toBe("服务端新提示词");
      expect(value.effectiveDraft()?.references.map((slot) => slot.source_node_id)).toEqual([
        "node-b",
        "node-c",
      ]);
    }
  });
});
