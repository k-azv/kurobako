import { describe, expect, test } from "bun:test";
import type { DraftReferenceAdmission, NodeDraft } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { draft, nodeReference, independentReference, controller, waitForController, uploadedAsset } from "./nodeDraftControllerFixtures";

describe("NodeDraftController uploads and failed saves", () => {

  test("clears undo history and uploaded assets after a conflict refresh", async () => {
    const initial = draft(1, "初始提示词");
    const refreshed = draft(7, "服务端最新提示词");
    const deleted: string[] = [];
    let saveCalls = 0;
    const value = new NodeDraftController("node", {
      load: async () => refreshed,
      save: async (_nodeID, request) => {
        saveCalls += 1;
        if (saveCalls === 1) throw new Error("首次保存失败");
        if (saveCalls === 2) throw new Error("draft revision conflict");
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
    const asset = uploadedAsset("pending-upload");
    await value.commitUploadedAsset(token, asset, (base) => ({
      ...base,
      references: [...base.references, independentReference(asset.id, "first_frame")],
    }));
    await waitForController(value, () => Boolean(value.snapshot.failedSave));

    const beforeConflictEdit = value.effectiveDraft()!;
    value.recordLocalEdit(beforeConflictEdit, {
      ...beforeConflictEdit,
      input_mode: "first-frame",
      params: { duration: "10" },
      prompt: "待冲突丢弃的本地编辑",
    });
    expect(value.snapshot.canUndo).toBe(true);

    await expect(value.flush()).rejects.toThrow("检测到草稿版本冲突，已刷新为最新保存版本");

    expect(value.snapshot.canUndo).toBe(false);
    await expect(value.undoDockEdit()).resolves.toEqual({ undone: false });
    expect(deleted).toEqual([asset.id]);
    expect(value.snapshot.pendingDraft).toMatchObject({
      revision: 7,
      prompt: "服务端最新提示词",
      references: [],
    });
    expect(value.snapshot.failedSave).toBeUndefined();
  });

  test("queued flush rejects when an in-flight local dock undo refresh fails", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      params: { duration: "5" },
    };
    const edited = {
      ...initial,
      params: { duration: "10" },
    };
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
      async (_nodeID, draftValue) => {
        refreshStarted.resolve();
        await releaseRefresh.promise;
        if (draftValue.params.duration === "5") {
          throw new Error("刷新视图失败");
        }
        return draftValue;
      },
    );
    value.initialize(initial);
    value.recordLocalEdit(initial, edited);
    await value.flush();

    const undoing = value.undoDockEdit();
    await refreshStarted.promise;
    const flushing = value.flush().then(
      () => "ok",
      (cause) => (cause as Error).message,
    );

    releaseRefresh.resolve();
    await expect(undoing).resolves.toEqual({
      undone: false,
      error: "刷新视图失败",
    });
    expect(await flushing).toBe("刷新视图失败");
    expect(value.effectiveDraft()?.params.duration).toBe("10");
    expect(value.snapshot.canUndo).toBe(true);
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("queued applyServerDraft rejects without writing when an in-flight local dock undo refresh fails", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      params: { duration: "5" },
    };
    const edited = {
      ...initial,
      params: { duration: "10" },
    };
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    let serverExecuteCalls = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
      async () => {
        refreshStarted.resolve();
        await releaseRefresh.promise;
        throw new Error("刷新视图失败");
      },
    );
    value.initialize(initial);
    value.recordLocalEdit(initial, edited);
    await value.flush();

    const undoing = value.undoDockEdit();
    await refreshStarted.promise;
    const applying = value
      .applyServerDraft(async () => {
        serverExecuteCalls += 1;
        return draft(3, "不应写入");
      })
      .then(
        () => "ok",
        (cause) => (cause as Error).message,
      );

    releaseRefresh.resolve();
    await expect(undoing).resolves.toEqual({
      undone: false,
      error: "刷新视图失败",
    });
    expect(await applying).toBe("刷新视图失败");
    expect(serverExecuteCalls).toBe(0);
    expect(value.effectiveDraft()?.params.duration).toBe("10");
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("applyReferenceSlotEdit serializes back-to-back calls and re-plans on concurrent wire edit", async () => {
    const initial: NodeDraft = {
      ...draft(1, "初始提示词"),
      references: [nodeReference("node-a", "asset-a")],
    };
    const firstPlanStarted = Promise.withResolvers<void>();
    const releaseFirstPlan = Promise.withResolvers<void>();
    const secondPlanStarted = Promise.withResolvers<void>();
    const releaseSecondPlan = Promise.withResolvers<void>();
    const order: string[] = [];
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    value.initialize(initial);

    let firstAttempts = 0;
    const firstEdit = value
      .applyReferenceSlotEdit(async (base) => {
        firstAttempts += 1;
        order.push(`first-plan-${firstAttempts}`);
        if (firstAttempts === 1) {
          firstPlanStarted.resolve();
          await releaseFirstPlan.promise;
        }
        return {
          draft: {
            ...base,
            references: [...base.references, independentReference(`img-${firstAttempts}`)],
          },
          meta: `meta-${firstAttempts}`,
        };
      })
      .then((committed) => {
        order.push(`first-after:${committed?.meta ?? "none"}`);
        return committed;
      });

    const secondEdit = value
      .applyReferenceSlotEdit(async (base) => {
        order.push("second-plan");
        secondPlanStarted.resolve();
        await releaseSecondPlan.promise;
        return {
          draft: {
            ...base,
            params: { ...base.params, duration: "15" },
          },
          meta: "meta-second",
        };
      })
      .then((committed) => {
        order.push(`second-after:${committed?.meta ?? "none"}`);
        return committed;
      });

    await firstPlanStarted.promise;
    value.editDraft(
      {
        ...initial,
        prompt: "并发修改提示词",
        references: [...initial.references, nodeReference("node-b", "asset-b")],
      },
      true,
    );
    releaseFirstPlan.resolve();
    await secondPlanStarted.promise;
    expect(order).toContain("first-after:meta-2");
    expect(order.indexOf("first-after:meta-2")).toBeLessThan(order.indexOf("second-plan"));

    releaseSecondPlan.resolve();
    const [firstResult, secondResult] = await Promise.all([firstEdit, secondEdit]);
    await value.flush();

    expect(firstAttempts).toBe(2);
    expect(firstResult?.meta).toBe("meta-2");
    expect(secondResult?.meta).toBe("meta-second");
    expect(value.effectiveDraft()?.prompt).toBe("并发修改提示词");
    expect(
      value.effectiveDraft()?.references.map((slot) => slot.source_node_id || slot.asset_id),
    ).toEqual(["node-a", "node-b", "img-2"]);
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("queued undoDockEdit propagates prior failed draft edit without undoing saved state", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      params: { duration: "5" },
    };
    const edited = {
      ...initial,
      params: { duration: "10" },
    };
    let saveCalls = 0;
    let refreshCalls = 0;
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<NodeDraft>();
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
      async (_nodeID, draftValue) => {
        refreshCalls += 1;
        return draftValue;
      },
    );
    value.initialize(initial);
    value.recordLocalEdit(initial, edited);
    await value.flush();
    expect(value.snapshot.confirmedDraft?.revision).toBe(2);
    expect(value.snapshot.canUndo).toBe(true);
    saveCalls = 0;
    refreshCalls = 0;

    const editing = value
      .enqueueDraftEdit(async () => {
        planStarted.resolve();
        return releasePlan.promise;
      })
      .then(
        () => "ok",
        (cause) => (cause as Error).message,
      );
    await planStarted.promise;

    const undoing = value.undoDockEdit().then(
      () => "undone",
      (cause) => (cause as Error).message,
    );

    releasePlan.reject(new Error("推演失败"));
    expect(await editing).toBe("推演失败");
    expect(await undoing).toBe("推演失败");
    expect(refreshCalls).toBe(0);
    expect(saveCalls).toBe(0);
    expect(value.effectiveDraft()?.params.duration).toBe("10");
    expect(value.snapshot.confirmedDraft?.revision).toBe(2);
    expect(value.snapshot.canUndo).toBe(true);

    await expect(value.undoDockEdit()).resolves.toEqual({ undone: true });
    await value.flush();
    expect(value.effectiveDraft()?.params.duration).toBe("5");
    expect(value.snapshot.canUndo).toBe(false);
  });

  test("queued tryUndoCoupledApply propagates prior failed draft edit without reverting", async () => {
    const initial = draft(1, "初始提示词");
    const versionA = draft(2, "版本 A");
    let saveCalls = 0;
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<NodeDraft>();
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
    );
    value.initialize(initial);
    await value.applyVersionConfig(async () => ({ draft: versionA, notice: "已应用版本 A" }), {
      coupledToken: "tok",
    });
    saveCalls = 0;

    const editing = value
      .enqueueDraftEdit(async () => {
        planStarted.resolve();
        return releasePlan.promise;
      })
      .then(
        () => "ok",
        (cause) => (cause as Error).message,
      );
    await planStarted.promise;

    const reverting = value.tryUndoCoupledApply("tok").then(
      () => "reverted",
      (cause) => (cause as Error).message,
    );

    releasePlan.reject(new Error("推演失败"));
    expect(await editing).toBe("推演失败");
    expect(await reverting).toBe("推演失败");
    expect(saveCalls).toBe(0);
    expect(value.effectiveDraft()?.prompt).toBe("版本 A");
    expect(value.snapshot.canUndo).toBe(true);

    await expect(value.tryUndoCoupledApply("tok")).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    expect(value.effectiveDraft()?.prompt).toBe("初始提示词");
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("keeps getSnapshot reference stable until state changes and tracks failureError", async () => {
    const initial = draft(1, "初始提示词");
    const serverInitial = draft(5, "服务端初始");
    let failNextSave = true;
    const value = controller(
      async () => serverInitial,
      async (_nodeID, request) => {
        if (failNextSave) {
          throw new Error("保存失败");
        }
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);

    const stableBefore = value.getSnapshot();
    expect(value.snapshot).toBe(stableBefore);
    expect(value.getSnapshot()).toBe(stableBefore);
    expect(stableBefore.hasFailure).toBe(false);
    expect(stableBefore.failureError).toBeUndefined();

    value.editDraft({ ...initial, prompt: "本地编辑" });
    await waitForController(value, () => value.snapshot.hasFailure);
    const failedSaveSnapshot = value.getSnapshot();
    expect(failedSaveSnapshot).not.toBe(stableBefore);
    expect(value.getSnapshot()).toBe(failedSaveSnapshot);
    expect(failedSaveSnapshot.hasFailure).toBe(true);
    expect(failedSaveSnapshot.failureError).toBe("保存失败");

    const discarding = value.discard();
    expect(value.getSnapshot()).not.toBe(failedSaveSnapshot);
    await discarding;
    const afterDiscardSnapshot = value.getSnapshot();
    expect(afterDiscardSnapshot.hasFailure).toBe(false);
    expect(afterDiscardSnapshot.failureError).toBeUndefined();
    expect(value.getSnapshot()).toBe(afterDiscardSnapshot);

    failNextSave = false;
    await value.applyVersionConfig(async () => ({
      draft: draft(2, "应用版本"),
      notice: "已应用",
    }));
    failNextSave = true;
    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: false,
      error: "保存失败",
    });
    const failedUndoSnapshot = value.getSnapshot();
    expect(failedUndoSnapshot.hasFailure).toBe(true);
    expect(failedUndoSnapshot.failureError).toBe("保存失败");
    expect(failedUndoSnapshot.failedUndoError).toBe("保存失败");

    failNextSave = false;
    await value.retry();
    expect(value.getSnapshot().hasFailure).toBe(false);
    expect(value.getSnapshot().failureError).toBeUndefined();
    expect(value.getSnapshot().failedUndoError).toBeUndefined();
  });

  test("tracks empty-message save failure via hasFailure and rejects flush until recovered", async () => {
    const initial = draft(1, "初始提示词");
    let failNextSave = true;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        if (failNextSave) {
          throw new Error("");
        }
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);

    value.editDraft({ ...initial, prompt: "空报错失败" });
    await waitForController(value, () => value.snapshot.hasFailure);
    expect(value.snapshot.failedSave).toEqual({
      draft: expect.objectContaining({ prompt: "空报错失败" }),
      error: "",
    });
    expect(value.snapshot.hasFailure).toBe(true);
    expect(value.snapshot.failureError).toBe("");
    await expect(value.flush()).rejects.toThrow("");

    failNextSave = false;
    await value.retry();
    expect(value.snapshot.hasFailure).toBe(false);
    expect(value.snapshot.failureError).toBeUndefined();
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("input_mode_switch merge strategy preserves concurrent params and param_stash while applying mode fields", async () => {
    const initialAdmission: DraftReferenceAdmission = {
      ready: true,
      kinds: {
        image: {
          accepted: true,
          used: 0,
          has_limit: true,
          limit: 1,
          role_available: true,
          default_role: "first_frame",
        },
      },
    };
    const plannedAdmission: DraftReferenceAdmission = {
      ready: true,
      kinds: {
        image: {
          accepted: true,
          used: 1,
          has_limit: false,
          limit: 0,
          role_available: false,
        },
      },
    };
    const initial: NodeDraft = {
      ...draft(3, "初始提示词"),
      params: { aspect_ratio: "16:9" },
      param_stash: { "provider|model": { aspect_ratio: "16:9" } },
      reference_admission: initialAdmission,
    };
    let releasePlan!: () => void;
    const planGate = new Promise<void>((resolve) => {
      releasePlan = resolve;
    });
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    value.initialize(initial);

    const editing = value.enqueueDraftEdit(
      async (base) => {
        await planGate;
        return {
          ...structuredClone(base),
          provider_name: "新服务商名",
          provider_available: false,
          model_available: false,
          ordered_image_mode: true,
          input_mode: "image-to-video",
          params: { aspect_ratio: "1:1" },
          param_stash: { "stale|key": { aspect_ratio: "1:1" } },
          references: [independentReference("asset-1", "first_frame")],
          reference_admission: plannedAdmission,
          errors: ["模式错误"],
          warnings: ["模式警告"],
        };
      },
      { mergeStrategy: "input_mode_switch" },
    );

    await Promise.resolve();
    value.editDraft({
      ...initial,
      prompt: "并发更新提示词",
      params: { aspect_ratio: "9:16" },
      param_stash: { "provider|model": { aspect_ratio: "9:16" } },
      reference_admission: initialAdmission,
    });
    releasePlan();

    const applied = await editing;
    expect(applied).toMatchObject({
      input_mode: "image-to-video",
      provider_name: "新服务商名",
      provider_available: false,
      model_available: false,
      ordered_image_mode: true,
      prompt: "并发更新提示词",
      params: { aspect_ratio: "9:16" },
      param_stash: { "provider|model": { aspect_ratio: "9:16" } },
      reference_admission: plannedAdmission,
      errors: ["模式错误"],
      warnings: ["模式警告"],
    });
    expect(applied?.references).toHaveLength(1);
    await value.flush();
    expect(value.effectiveDraft()?.params).toEqual({ aspect_ratio: "9:16" });
  });
});
