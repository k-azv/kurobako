import { describe, expect, test } from "bun:test";
import type { DraftReferenceAdmission, NodeDraft } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { draft, independentReference, controller, waitForController, uploadedAsset } from "./nodeDraftControllerFixtures";

describe("NodeDraftController uploads and failed saves", () => {
  test("releases the upload reservation and deletes the asset when build fails", async () => {
    const initial = draft(1, "初始提示词");
    const deleted: string[] = [];
    let saveCalls = 0;
    const value = new NodeDraftController("node", {
      load: async () => initial,
      save: async (_nodeID, request) => {
        saveCalls += 1;
        return request;
      },
      refreshView: async (_nodeID, draftValue) => draftValue,
      deleteAsset: async (assetID) => {
        deleted.push(assetID);
      },
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);
    const token = value.beginUpload("image");
    expect(value.reservedKinds()).toEqual({ image: 1 });
    const asset = uploadedAsset("failed-build");

    await expect(
      value.commitUploadedAsset(token, asset, () => {
        throw new Error("图片参考数量已达上限");
      }),
    ).rejects.toThrow("图片参考数量已达上限");

    expect(value.reservedKinds()).toEqual({});
    expect(deleted).toEqual([asset.id]);
    expect(saveCalls).toBe(0);
    expect(value.snapshot.canUndo).toBe(false);
    expect(value.snapshot.pendingDraft?.references).toEqual([]);
  });

  test("releases the upload reservation and deletes the asset when the node is no longer live", async () => {
    const initial = draft(1, "初始提示词");
    const deleted: string[] = [];
    let saveCalls = 0;
    const value = new NodeDraftController("node", {
      load: async () => initial,
      save: async (_nodeID, request) => {
        saveCalls += 1;
        return request;
      },
      refreshView: async (_nodeID, draftValue) => draftValue,
      deleteAsset: async (assetID) => {
        deleted.push(assetID);
      },
      onChange: () => {},
      isLive: () => false,
    });
    value.initialize(initial);
    const token = value.beginUpload("image");
    const asset = uploadedAsset("deleted-node");

    await expect(
      value.commitUploadedAsset(token, asset, (base) => ({
        ...base,
        references: [...base.references, independentReference(asset.id, "first_frame")],
      })),
    ).rejects.toThrow("节点已删除");

    expect(value.reservedKinds()).toEqual({});
    expect(deleted).toEqual([asset.id]);
    expect(saveCalls).toBe(0);
    expect(value.snapshot.canUndo).toBe(false);
    expect(value.snapshot.pendingDraft?.references).toEqual([]);
  });

  test("keeps the latest prompt when the upload plan is in flight", async () => {
    const initial = draft(1, "初始提示词");
    const admission: DraftReferenceAdmission = {
      ready: true,
      kinds: {
        image: {
          accepted: true,
          used: 1,
          has_limit: true,
          limit: 2,
          role_available: true,
          default_role: "last_frame",
        },
      },
    };
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const value = new NodeDraftController("node", {
      load: async () => initial,
      save: async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
      refreshView: async () => {
        throw new Error("上传提交不应刷新只读视图");
      },
      deleteAsset: async () => {},
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);
    const token = value.beginUpload("image");
    const asset = uploadedAsset("planned-asset");
    const committing = value.commitUploadedAsset(token, asset, async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return {
        ...base,
        references: [...base.references, independentReference(asset.id, "last_frame")],
        reference_admission: admission,
      };
    });
    await planStarted.promise;
    value.editDraft({ ...value.effectiveDraft()!, prompt: "计划期间输入" });
    releasePlan.resolve();

    await committing;
    expect(value.effectiveDraft()?.prompt).toBe("计划期间输入");
    expect(value.effectiveDraft()?.reference_admission).toEqual(admission);
    expect(value.effectiveDraft()?.references.map((slot) => slot.asset_id)).toEqual([asset.id]);
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("holds the upload reservation while an upload plan is pending", async () => {
    const initial = draft(1, "初始提示词");
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    let planReserved: Record<string, number> | undefined;
    let committed: { reserved: Record<string, number>; referenceCount: number } | undefined;
    const value = new NodeDraftController("node", {
      load: async () => initial,
      save: async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
      refreshView: async (_nodeID, draftValue) => draftValue,
      deleteAsset: async () => {},
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);
    const token = value.beginUpload("image");
    const asset = uploadedAsset("atomic-reservation");
    const committing = value.commitUploadedAsset(token, asset, async (base, reserved) => {
      planReserved = reserved;
      planStarted.resolve();
      await releasePlan.promise;
      return {
        ...base,
        references: [...base.references, independentReference(asset.id)],
      };
    });
    await planStarted.promise;

    expect(planReserved).toEqual({});
    expect(value.reservedKinds()).toEqual({ image: 1 });
    expect(value.snapshot.pendingDraft?.references).toEqual([]);
    const concurrentToken = value.beginUpload("image");
    expect(value.reservedKinds()).toEqual({ image: 2 });

    const unsubscribe = value.subscribe(() => {
      const pending = value.snapshot.pendingDraft;
      if (!pending?.references.some((slot) => slot.asset_id === asset.id)) return;
      committed ??= {
        reserved: value.reservedKinds(),
        referenceCount: pending.references.length,
      };
    });
    releasePlan.resolve();
    await committing;
    unsubscribe();

    expect(committed).toEqual({ reserved: { image: 1 }, referenceCount: 1 });
    value.cancelUpload(concurrentToken);
    expect(value.reservedKinds()).toEqual({});
  });

  test("deletes the uploaded asset when an asynchronous upload plan rejects", async () => {
    const initial = draft(1, "初始提示词");
    const deleted: string[] = [];
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const value = new NodeDraftController("node", {
      load: async () => initial,
      save: async (_nodeID, request) => request,
      refreshView: async (_nodeID, draftValue) => draftValue,
      deleteAsset: async (assetID) => {
        deleted.push(assetID);
      },
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);
    const token = value.beginUpload("image");
    const asset = uploadedAsset("plan-rejected");

    const committing = value.commitUploadedAsset(token, asset, async () => {
      planStarted.resolve();
      await releasePlan.promise;
      throw new Error("图片参考数量已达上限");
    });
    await planStarted.promise;
    expect(value.reservedKinds()).toEqual({ image: 1 });
    releasePlan.resolve();

    await expect(committing).rejects.toThrow("图片参考数量已达上限");

    expect(value.reservedKinds()).toEqual({});
    expect(deleted).toEqual([asset.id]);
    expect(value.snapshot.canUndo).toBe(false);
    expect(value.snapshot.pendingDraft?.references).toEqual([]);
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("deletes the uploaded asset when reset lands during an upload plan", async () => {
    const initial = draft(1, "初始提示词");
    const resetDraft = draft(6, "重置提示词");
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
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
    const token = value.beginUpload("image");
    const asset = uploadedAsset("reset-during-plan");
    const committing = value.commitUploadedAsset(token, asset, async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return {
        ...base,
        references: [...base.references, independentReference(asset.id)],
      };
    });
    await planStarted.promise;
    value.reset(resetDraft);
    expect(value.reservedKinds()).toEqual({});
    releasePlan.resolve();

    await expect(committing).rejects.toThrow("节点草稿已重置");
    expect(deleted).toEqual([asset.id]);
    expect(value.effectiveDraft()?.prompt).toBe("重置提示词");
  });

  test("authorizes uploads after queued draft edits with the latest base", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    value.initialize(initial);
    const editStarted = Promise.withResolvers<void>();
    const releaseEdit = Promise.withResolvers<void>();
    const editing = value.enqueueDraftEdit(async (base) => {
      editStarted.resolve();
      await releaseEdit.promise;
      return { ...base, input_mode: "first-last-frame" };
    });
    await editStarted.promise;

    const token = value.beginUpload("image");
    let assessedMode = "";
    const authorizing = value.authorizeUpload(token, async (base) => {
      assessedMode = base.input_mode;
      return { allowed: true };
    });
    await Promise.resolve();
    expect(assessedMode).toBe("");

    releaseEdit.resolve();
    await editing;
    await authorizing;

    expect(assessedMode).toBe("first-last-frame");
    expect(value.reservedKinds()).toEqual({ image: 1 });
  });

  test("rejects an upload authorized after reset and releases its reservation", async () => {
    const initial = draft(1, "初始提示词");
    const assessStarted = Promise.withResolvers<void>();
    const releaseAssess = Promise.withResolvers<void>();
    const value = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    value.initialize(initial);
    const token = value.beginUpload("image");
    const authorizing = value.authorizeUpload(token, async () => {
      assessStarted.resolve();
      await releaseAssess.promise;
      return { allowed: true };
    });
    await assessStarted.promise;
    expect(value.reservedKinds()).toEqual({ image: 1 });

    value.reset(draft(2, "重置提示词"));
    expect(value.reservedKinds()).toEqual({});
    releaseAssess.resolve();

    await expect(authorizing).rejects.toThrow("节点草稿已重置");
    expect(value.reservedKinds()).toEqual({});
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("deletes an upload committed after its reservation epoch reset", async () => {
    const initial = draft(1, "初始提示词");
    const deleted: string[] = [];
    let planCalls = 0;
    const value = new NodeDraftController("node", {
      load: async () => initial,
      save: async (_nodeID, request) => request,
      refreshView: async (_nodeID, draftValue) => draftValue,
      deleteAsset: async (assetID) => {
        deleted.push(assetID);
      },
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);
    const token = value.beginUpload("image");
    const asset = uploadedAsset("reset-before-commit");
    value.reset(draft(2, "重置提示词"));

    await expect(
      value.commitUploadedAsset(token, asset, (base) => {
        planCalls += 1;
        return {
          ...base,
          references: [...base.references, independentReference(asset.id)],
        };
      }),
    ).rejects.toThrow("节点草稿已重置");

    expect(planCalls).toBe(0);
    expect(deleted).toEqual([asset.id]);
    expect(value.effectiveDraft()?.references).toEqual([]);
  });

  test("rejects a concurrent upload when another reservation holds the last slot", async () => {
    const initial = draft(1, "初始提示词");
    let secondReserved: Record<string, number> | undefined;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    value.initialize(initial);
    const firstToken = value.beginUpload("image");
    const secondToken = value.beginUpload("image");

    await expect(
      value.authorizeUpload(secondToken, async (_base, reserved) => {
        secondReserved = reserved;
        return {
          allowed: (reserved.image ?? 0) === 0,
          reason: "该输入模式最多支持 1 个图片参考",
        };
      }),
    ).rejects.toThrow("该输入模式最多支持 1 个图片参考");

    expect(secondReserved).toEqual({ image: 1 });
    expect(value.reservedKinds()).toEqual({ image: 1 });
    value.cancelUpload(firstToken);
    expect(value.reservedKinds()).toEqual({});
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("merges an upload into failedSave and releases ownership after retry", async () => {
    const initial = draft(1, "初始提示词");
    const deleted: string[] = [];
    const savedRequests: NodeDraft[] = [];
    let saveCalls = 0;
    let failFirst = true;
    const value = new NodeDraftController("node", {
      load: async () => initial,
      save: async (_nodeID, request) => {
        saveCalls += 1;
        if (failFirst) {
          failFirst = false;
          throw new Error("首次保存失败");
        }
        const saved = {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        savedRequests.push(saved);
        return saved;
      },
      refreshView: async (_nodeID, draftValue) => draftValue,
      deleteAsset: async (assetID) => {
        deleted.push(assetID);
      },
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);
    value.recordLocalEdit(initial, { ...initial, prompt: "失败草稿" });
    await waitForController(
      value,
      () => Boolean(value.snapshot.failedSave) && !value.snapshot.saving,
    );
    expect(saveCalls).toBe(1);

    const token = value.beginUpload("image");
    const asset = uploadedAsset("retry-owned");
    await value.commitUploadedAsset(token, asset, (base) => ({
      ...base,
      references: [...base.references, independentReference(asset.id, "first_frame")],
    }));

    expect(saveCalls).toBe(1);
    expect(value.snapshot.failedSave?.draft.prompt).toBe("失败草稿");
    expect(value.snapshot.failedSave?.draft.references).toEqual([
      independentReference(asset.id, "first_frame"),
    ]);

    await value.retry();

    expect(saveCalls).toBe(2);
    expect(savedRequests).toHaveLength(1);
    expect(savedRequests[0]!.references).toEqual([independentReference(asset.id, "first_frame")]);
    expect(value.snapshot.failedSave).toBeUndefined();
    expect(value.snapshot.confirmedDraft?.references).toEqual([
      independentReference(asset.id, "first_frame"),
    ]);

    await value.discard();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deleted).toEqual([]);

    value.reset(value.effectiveDraft()!);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deleted).toEqual([]);
  });

  test("discards an upload merged into failedSave without deleting confirmed assets", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      references: [independentReference("confirmed-asset", "reference")],
    };
    const deleted: string[] = [];
    const value = new NodeDraftController("node", {
      load: async () => initial,
      save: async () => {
        throw new Error("首次保存失败");
      },
      refreshView: async (_nodeID, draftValue) => draftValue,
      deleteAsset: async (assetID) => {
        deleted.push(assetID);
      },
      onChange: () => {},
      isLive: () => true,
    });
    value.initialize(initial);
    value.recordLocalEdit(initial, { ...initial, prompt: "失败草稿" });
    await waitForController(
      value,
      () => Boolean(value.snapshot.failedSave) && !value.snapshot.saving,
    );

    const token = value.beginUpload("image");
    const asset = uploadedAsset("discarded-upload");
    await value.commitUploadedAsset(token, asset, (base) => ({
      ...base,
      references: [...base.references, independentReference(asset.id, "last_frame")],
    }));
    expect(value.snapshot.failedSave?.draft.references).toEqual([
      independentReference("confirmed-asset", "reference"),
      independentReference(asset.id, "last_frame"),
    ]);

    await value.discard();

    expect(deleted).toEqual([asset.id]);
    expect(value.effectiveDraft()?.references).toEqual([
      independentReference("confirmed-asset", "reference"),
    ]);
    expect(value.snapshot.pendingDraft?.prompt).toBe("初始提示词");
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("retries once with the original confirmation revision and all paused edits", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      input_mode: "generate",
      params: { duration: "5" },
    };
    const savedRequests: NodeDraft[] = [];
    let failNext = true;
    let saveCalls = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        saveCalls += 1;
        if (failNext) {
          failNext = false;
          throw new Error("首次保存失败");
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
    value.recordLocalEdit(initial, {
      ...initial,
      params: { duration: "10" },
    });
    await waitForController(value, () => Boolean(value.snapshot.failedSave));
    saveCalls = 0;
    savedRequests.length = 0;

    let previous = value.effectiveDraft()!;
    const modeEdit = {
      ...previous,
      input_mode: "first-last-frame",
      params: { duration: "10", aspect_ratio: "adaptive" },
    };
    value.recordLocalEdit(previous, modeEdit);
    previous = value.effectiveDraft()!;
    value.recordLocalEdit(previous, {
      ...previous,
      params: { duration: "15", aspect_ratio: "adaptive" },
    });
    previous = value.effectiveDraft()!;
    const promptEdit = {
      ...previous,
      prompt: "失败期间编辑的完整提示词",
    };
    value.recordLocalEdit(previous, promptEdit);

    await value.retry();

    expect(saveCalls).toBe(1);
    expect(savedRequests).toHaveLength(1);
    expect(savedRequests[0]!.expected_revision).toBe(1);
    expect(savedRequests[0]!.input_mode).toBe("first-last-frame");
    expect(savedRequests[0]!.params).toEqual({
      duration: "15",
      aspect_ratio: "adaptive",
    });
    expect(savedRequests[0]!.prompt).toBe("失败期间编辑的完整提示词");
    expect(value.snapshot.failedSave).toBeUndefined();
    expect(value.snapshot.confirmedDraft).toMatchObject({
      revision: 2,
      input_mode: "first-last-frame",
      params: { duration: "15", aspect_ratio: "adaptive" },
      prompt: "失败期间编辑的完整提示词",
    });
    expect(value.snapshot.pendingCount).toBe(0);
  });
});
