import { describe, expect, test } from "bun:test";
import type { NodeDraft } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { draft, independentReference, controller, waitForController, uploadedAsset } from "./nodeDraftControllerFixtures";

describe("NodeDraftController async draft edits", () => {

  test("drops edits in flight and during conflict loading", async () => {
    const initial = draft(1, "初始提示词");
    const refreshed = draft(9, "刷新后的提示词");
    const loadStarted = Promise.withResolvers<void>();
    const loadResult = Promise.withResolvers<NodeDraft>();
    let loads = 0;
    const value = controller(
      async () => {
        loads += 1;
        loadStarted.resolve();
        return loadResult.promise;
      },
      async () => {
        throw new Error("draft revision conflict");
      },
    );
    value.initialize(initial);
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const editing = value.enqueueDraftEdit(async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return { ...base, params: { ...base.params, duration: "10" } };
    });
    await planStarted.promise;
    value.editDraft({ ...initial, prompt: "触发冲突" });
    await loadStarted.promise;

    const queuedDuringLoad = value.enqueueDraftEdit(async (base) => ({
      ...base,
      params: { ...base.params, duration: "20" },
    }));
    releasePlan.resolve();
    loadResult.resolve(refreshed);

    await expect(editing).resolves.toBeUndefined();
    await expect(queuedDuringLoad).resolves.toBeUndefined();
    await waitForController(value, () => value.snapshot.confirmedDraft?.revision === 9);
    expect(loads).toBe(1);
    expect(value.effectiveDraft()).toMatchObject({
      revision: 9,
      prompt: "刷新后的提示词",
      params: {},
    });
    expect(value.snapshot.canUndo).toBe(false);
  });

  test("blocks refresh while planning and restores a deferred refresh after failure", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    value.initialize(initial);
    const refreshBefore = value.snapshot.refreshEpoch;
    value.deferRefresh();
    const plan = Promise.withResolvers<NodeDraft>();
    const editing = value.enqueueDraftEdit(async () => plan.promise);

    expect(value.snapshot.planning).toBe(true);
    expect(value.canRefresh()).toBe(false);
    expect(value.snapshot.refreshEpoch).toBe(refreshBefore);

    plan.reject(new Error("推演失败"));
    await expect(editing).rejects.toThrow("推演失败");
    expect(value.snapshot.planning).toBe(false);
    expect(value.canRefresh()).toBe(true);
    expect(value.snapshot.refreshEpoch).toBe(refreshBefore + 1);
  });

  test("throws from flush when an in-flight edit fails", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    value.initialize(initial);
    const plan = Promise.withResolvers<NodeDraft>();
    const editing = value.enqueueDraftEdit(async () => plan.promise);
    const flushing = value.flush();

    plan.reject(new Error("推演失败"));
    await expect(flushing).rejects.toThrow("推演失败");
    await expect(editing).rejects.toThrow("推演失败");
    expect(value.snapshot.pendingCount).toBe(0);
    expect(value.snapshot.canUndo).toBe(false);
  });
});

describe("NodeDraftController async draft edits", () => {

  test("waits for every concurrent edit before flush and retry reject", async () => {
    const initial = draft(1, "初始提示词");
    let saveCalls = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        saveCalls += 1;
        if (saveCalls === 1) throw new Error("首次保存失败");
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);
    value.editDraft({ ...initial, prompt: "触发失败" });
    await waitForController(value, () => Boolean(value.snapshot.failedSave));

    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    const first = value.enqueueDraftEdit(async () => {
      firstStarted.resolve();
      await releaseFirst.promise;
      throw new Error("推演失败");
    });
    await firstStarted.promise;
    const second = value.enqueueDraftEdit(async (base) => {
      secondStarted.resolve();
      await releaseSecond.promise;
      return { ...base, params: { ...base.params, duration: "10" } };
    });

    let flushSettled = false;
    let retrySettled = false;
    let flushError: unknown;
    let retryError: unknown;
    const flushing = value.flush().then(
      () => {
        flushSettled = true;
      },
      (cause) => {
        flushSettled = true;
        flushError = cause;
      },
    );
    const retrying = value.retry().then(
      () => {
        retrySettled = true;
      },
      (cause) => {
        retrySettled = true;
        retryError = cause;
      },
    );
    await Promise.resolve();
    expect(flushSettled).toBe(false);
    expect(retrySettled).toBe(false);

    releaseFirst.resolve();
    await expect(first).rejects.toThrow("推演失败");
    await secondStarted.promise;
    await Promise.resolve();
    expect(flushSettled).toBe(false);
    expect(retrySettled).toBe(false);

    releaseSecond.resolve();
    await second;
    await Promise.all([flushing, retrying]);
    expect((flushError as Error).message).toBe("推演失败");
    expect((retryError as Error).message).toBe("推演失败");
    expect(saveCalls).toBe(1);
  });

  test("ignores late plan rejections after discard or reset", async () => {
    for (const action of ["discard", "reset"] as const) {
      const initial = draft(1, "初始提示词");
      const resetDraft = draft(5, "重置提示词");
      const value = controller(
        async () => resetDraft,
        async (_nodeID, request) => request,
      );
      value.initialize(initial);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const editing = value.enqueueDraftEdit(async () => {
        started.resolve();
        await release.promise;
        throw new Error("过期推演失败");
      });
      await started.promise;
      if (action === "discard") await value.discard();
      else value.reset(resetDraft);

      release.resolve();
      await expect(editing).resolves.toBeUndefined();
      expect(value.snapshot.planning).toBe(false);
      expect(value.effectiveDraft()?.prompt).toBe(
        action === "discard" ? "初始提示词" : "重置提示词",
      );
    }
  });
});

describe("NodeDraftController async draft edits", () => {

  test("commits an uploaded asset from the draft produced by a queued edit", async () => {
    const initial = draft(1, "初始提示词");
    const deleted: string[] = [];
    const value = new NodeDraftController("node", {
      load: async () => initial,
      save: async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
      refreshView: async (_nodeID, draftValue) => draftValue,
      deleteAsset: async (assetID) => {
        deleted.push(assetID);
      },
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const editing = value.enqueueDraftEdit(async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return {
        ...base,
        params: { ...base.params, duration: "10" },
      };
    });
    await planStarted.promise;
    const token = value.beginUpload("image");
    const asset = uploadedAsset("queued-asset");
    let builtDuration = "";
    let committed = false;
    const committing = value
      .commitUploadedAsset(token, asset, (base) => {
        builtDuration = base.params.duration ?? "";
        return {
          ...base,
          references: [...base.references, independentReference(asset.id)],
        };
      })
      .then(() => {
        committed = true;
      });
    await Promise.resolve();
    expect(committed).toBe(false);

    releasePlan.resolve();
    await editing;
    await committing;
    await value.flush();

    expect(builtDuration).toBe("10");
    expect(deleted).toEqual([]);
    expect(value.effectiveDraft()?.references).toEqual([independentReference(asset.id)]);
  });

  test("deletes a queued upload when the draft resets while waiting", async () => {
    const initial = draft(1, "初始提示词");
    const resetDraft = draft(5, "重置提示词");
    const deleted: string[] = [];
    const value = new NodeDraftController("node", {
      load: async () => resetDraft,
      save: async (_nodeID, request) => request,
      refreshView: async (_nodeID, draftValue) => draftValue,
      deleteAsset: async (assetID) => {
        deleted.push(assetID);
      },
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const editing = value.enqueueDraftEdit(async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return { ...base, prompt: "过期的提示词" };
    });
    await planStarted.promise;
    const token = value.beginUpload("image");
    const asset = uploadedAsset("orphaned-asset");
    const committing = value.commitUploadedAsset(token, asset, (base) => ({
      ...base,
      references: [...base.references, independentReference(asset.id)],
    }));
    let commitError: unknown;
    const commitSettled = committing.catch((cause) => {
      commitError = cause;
    });

    value.reset(resetDraft);
    releasePlan.resolve();
    await expect(editing).resolves.toBeUndefined();
    await commitSettled;
    expect(commitError).toBeInstanceOf(Error);
    expect((commitError as Error).message).toBe("节点草稿已重置");
    expect(deleted).toEqual([asset.id]);
    expect(value.effectiveDraft()?.prompt).toBe("重置提示词");
    expect(value.effectiveDraft()?.references).toEqual([]);
  });
});
