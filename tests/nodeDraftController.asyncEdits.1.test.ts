import { describe, expect, test } from "bun:test";
import type { NodeDraft } from "@/mygo";
import { draft, controller, waitForController } from "./nodeDraftControllerFixtures";

describe("NodeDraftController async draft edits", () => {
  test("serializes consecutive edits and records undo entries in trigger order", async () => {
    const initial = draft(1, "初始提示词");
    const observed: string[] = [];
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    value.initialize(initial);
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const first = value.enqueueDraftEdit(async (base) => {
      observed.push(`first:${base.prompt}`);
      firstStarted.resolve();
      await releaseFirst.promise;
      return {
        ...base,
        params: { ...base.params, duration: "10" },
      };
    });
    await firstStarted.promise;
    const second = value.enqueueDraftEdit(async (base) => {
      observed.push(`second:${base.params.duration}`);
      return { ...base, input_mode: "first-frame" };
    });

    releaseFirst.resolve();
    await Promise.all([first, second]);
    await value.flush();

    expect(observed).toEqual(["first:初始提示词", "second:10"]);
    expect(value.effectiveDraft()).toMatchObject({
      prompt: "初始提示词",
      input_mode: "first-frame",
      params: { duration: "10" },
    });

    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: true,
    });
    await value.flush();
    expect(value.effectiveDraft()).toMatchObject({
      input_mode: "generate",
      params: { duration: "10" },
    });

    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: true,
    });
    await value.flush();
    expect(value.effectiveDraft()?.params).toEqual({});
  });

  test("keeps the latest prompt during an in-flight edit round trip", async () => {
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
    const promptEpoch = value.snapshot.promptEpoch;
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const editing = value.enqueueDraftEdit(async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return {
        ...base,
        input_mode: "first-frame",
        params: { ...base.params, duration: "10" },
      };
    });
    await planStarted.promise;

    const live = value.effectiveDraft()!;
    value.editDraft({ ...live, prompt: "最新提示词" });
    releasePlan.resolve();
    const applied = await editing;
    await value.flush();

    expect(applied?.prompt).toBe("最新提示词");
    expect(applied?.input_mode).toBe("first-frame");
    expect(applied?.params.duration).toBe("10");
    expect(value.snapshot.promptEpoch).toBe(promptEpoch);
    expect(value.effectiveDraft()?.prompt).toBe("最新提示词");
  });
});

describe("NodeDraftController async draft edits", () => {

  test("skips stale model edits queued behind an in-flight switch", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      model_id: "model-a",
      params: { duration: "5" },
    };
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    value.initialize(initial);
    const switchStarted = Promise.withResolvers<void>();
    const releaseSwitch = Promise.withResolvers<void>();
    const switching = value.enqueueDraftEdit(async (base) => {
      switchStarted.resolve();
      await releaseSwitch.promise;
      return {
        ...base,
        model_id: "model-b",
        params: { duration: "6" },
        param_stash: {
          "provider|model-a": { ...base.params },
        },
      };
    });
    await switchStarted.promise;

    let stalePlans = 0;
    const acceptsOldModel = (base: NodeDraft) =>
      base.provider_id === "provider" && base.model_id === "model-a";
    const parameterEdit = value.enqueueDraftEdit(
      async (base) => {
        stalePlans += 1;
        return {
          ...base,
          params: { ...base.params, duration: "15" },
        };
      },
      { accepts: acceptsOldModel },
    );
    const modeEdit = value.enqueueDraftEdit(
      async (base) => {
        stalePlans += 1;
        return { ...base, input_mode: "stale" };
      },
      { accepts: acceptsOldModel },
    );

    releaseSwitch.resolve();
    await switching;
    await expect(parameterEdit).resolves.toBeUndefined();
    await expect(modeEdit).resolves.toBeUndefined();
    await value.flush();

    expect(stalePlans).toBe(0);
    expect(value.effectiveDraft()).toMatchObject({
      model_id: "model-b",
      input_mode: "generate",
      params: { duration: "6" },
    });
    expect(value.snapshot.canUndo).toBe(true);
    await expect(value.undoDockEdit()).resolves.toEqual({ undone: true });
    await value.flush();
    expect(value.effectiveDraft()).toMatchObject({
      model_id: "model-a",
      input_mode: "generate",
      params: { duration: "5" },
    });
    expect(value.snapshot.canUndo).toBe(false);
  });
});

describe("NodeDraftController async draft edits", () => {

  test("serializes rapid model switches and keeps the latest prompt", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      model_id: "model-a",
      params: { duration: "5" },
    };
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    value.initialize(initial);
    const promptEpoch = value.snapshot.promptEpoch;
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const observed: Array<{
      step: string;
      model: string;
      prompt: string;
      duration?: string;
    }> = [];
    const first = value.enqueueDraftEdit(async (base) => {
      observed.push({
        step: "first",
        model: base.model_id,
        prompt: base.prompt,
        duration: base.params.duration,
      });
      firstStarted.resolve();
      await releaseFirst.promise;
      return {
        ...base,
        model_id: "model-b",
        params: { duration: "6" },
      };
    });
    await firstStarted.promise;
    const second = value.enqueueDraftEdit(async (base) => {
      observed.push({
        step: "second",
        model: base.model_id,
        prompt: base.prompt,
        duration: base.params.duration,
      });
      return {
        ...base,
        model_id: "model-c",
        params: { duration: "8" },
      };
    });
    const live = value.effectiveDraft()!;
    value.editDraft({ ...live, prompt: "最新提示词" });

    releaseFirst.resolve();
    await Promise.all([first, second]);
    await value.flush();

    expect(observed).toEqual([
      {
        step: "first",
        model: "model-a",
        prompt: "初始提示词",
        duration: "5",
      },
      {
        step: "second",
        model: "model-b",
        prompt: "最新提示词",
        duration: "6",
      },
    ]);
    expect(value.snapshot.promptEpoch).toBe(promptEpoch);
    expect(value.effectiveDraft()).toMatchObject({
      model_id: "model-c",
      prompt: "最新提示词",
      params: { duration: "8" },
    });

    await expect(value.undoDockEdit()).resolves.toEqual({ undone: true });
    await value.flush();
    expect(value.effectiveDraft()).toMatchObject({
      model_id: "model-b",
      prompt: "最新提示词",
      params: { duration: "6" },
    });
    await expect(value.undoDockEdit()).resolves.toEqual({ undone: true });
    await value.flush();
    expect(value.effectiveDraft()).toMatchObject({
      model_id: "model-a",
      prompt: "最新提示词",
      params: { duration: "5" },
    });
    expect(value.snapshot.canUndo).toBe(false);
  });
});

describe("NodeDraftController async draft edits", () => {

  test("merges queued edits into a failed save and retries once", async () => {
    const initial = draft(1, "初始提示词");
    const savedRequests: NodeDraft[] = [];
    let saveCalls = 0;
    let failNext = true;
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
    value.editDraft({ ...initial, prompt: "触发失败" });
    await waitForController(value, () => Boolean(value.snapshot.failedSave));
    const attemptsAtFailure = value.snapshot.saveAttempts;

    const first = value.enqueueDraftEdit(async (base) => ({
      ...base,
      params: { ...base.params, duration: "10" },
    }));
    const second = value.enqueueDraftEdit(async (base) => ({
      ...base,
      input_mode: "first-frame",
      params: { ...base.params, aspect_ratio: "adaptive" },
    }));
    await Promise.all([first, second]);

    expect(saveCalls).toBe(1);
    expect(value.snapshot.saveAttempts).toBe(attemptsAtFailure);
    expect(value.snapshot.failedSave?.draft).toMatchObject({
      prompt: "触发失败",
      input_mode: "first-frame",
      params: { duration: "10", aspect_ratio: "adaptive" },
    });

    await value.retry();
    expect(saveCalls).toBe(2);
    expect(savedRequests).toHaveLength(1);
    expect(savedRequests[0]!.expected_revision).toBe(1);
    expect(savedRequests[0]).toMatchObject({
      prompt: "触发失败",
      input_mode: "first-frame",
      params: { duration: "10", aspect_ratio: "adaptive" },
    });
    expect(value.snapshot.failedSave).toBeUndefined();
    expect(value.snapshot.pendingCount).toBe(0);
  });

  test("flushes only after an in-flight edit settles", async () => {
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
    let flushed = false;
    const flushing = value.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false);

    releasePlan.resolve();
    await editing;
    await flushing;
    expect(flushed).toBe(true);
    expect(value.effectiveDraft()?.params).toEqual({ duration: "10" });
  });
});

describe("NodeDraftController async draft edits", () => {

  test("undoes only after an in-flight edit settles", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      params: { duration: "10" },
    };
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    value.initialize(initial);
    value.editDraft({ ...initial, prompt: "调整后的提示词" });
    await value.flush();

    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const editing = value.enqueueDraftEdit(async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return { ...base, input_mode: "first-frame" };
    });
    await planStarted.promise;
    let undone = false;
    const undoing = value.undoDockEdit().then((result) => {
      undone = result.undone;
    });
    await Promise.resolve();
    expect(undone).toBe(false);

    releasePlan.resolve();
    await editing;
    await undoing;
    expect(undone).toBe(true);
    expect(value.effectiveDraft()).toMatchObject({
      prompt: "调整后的提示词",
      input_mode: "generate",
      params: { duration: "10" },
    });
  });

  test("coupled undo waits for an in-flight edit before rejecting it", async () => {
    const initial = draft(1, "初始提示词");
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
          prompt: "版本提示词",
        },
        notice: "已应用版本配置",
      }),
      { coupledToken: "queued-edit" },
    );

    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const editing = value.enqueueDraftEdit(async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return {
        ...base,
        params: { ...base.params, duration: "20" },
      };
    });
    await planStarted.promise;
    let settled = false;
    const undoing = value.tryUndoCoupledApply("queued-edit").then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    releasePlan.resolve();
    await editing;
    await expect(undoing).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    await value.flush();
  });
});

describe("NodeDraftController async draft edits", () => {

  test("drops an in-flight edit after discard", async () => {
    const initial = draft(1, "初始提示词");
    let saveCalls = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        saveCalls += 1;
        return request;
      },
    );
    value.initialize(initial);
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const editing = value.enqueueDraftEdit(async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return { ...base, prompt: "丢弃的提示词" };
    });
    await planStarted.promise;
    const discarding = value.discard();

    releasePlan.resolve();
    await expect(editing).resolves.toBeUndefined();
    await discarding;
    expect(saveCalls).toBe(0);
    expect(value.effectiveDraft()?.prompt).toBe("初始提示词");
    expect(value.snapshot.canUndo).toBe(false);
  });

  test("drops an in-flight edit after reset", async () => {
    const initial = draft(1, "初始提示词");
    const resetDraft = draft(5, "重置提示词");
    let saveCalls = 0;
    const value = controller(
      async () => resetDraft,
      async (_nodeID, request) => {
        saveCalls += 1;
        return request;
      },
    );
    value.initialize(initial);
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const editing = value.enqueueDraftEdit(async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return { ...base, prompt: "过期提示词" };
    });
    await planStarted.promise;
    value.reset(resetDraft);

    releasePlan.resolve();
    await expect(editing).resolves.toBeUndefined();
    expect(saveCalls).toBe(0);
    expect(value.effectiveDraft()?.prompt).toBe("重置提示词");
    expect(value.snapshot.canUndo).toBe(false);
  });

  test("drops in-flight and queued edits after dispose", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    value.initialize(initial);
    const planStarted = Promise.withResolvers<void>();
    const releasePlan = Promise.withResolvers<void>();
    const first = value.enqueueDraftEdit(async (base) => {
      planStarted.resolve();
      await releasePlan.promise;
      return { ...base, prompt: "释放中的提示词" };
    });
    await planStarted.promise;
    const second = value.enqueueDraftEdit(async (base) => ({
      ...base,
      prompt: "排队的提示词",
    }));
    value.dispose();

    releasePlan.resolve();
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    await expect(value.enqueueDraftEdit(async (base) => base)).resolves.toBeUndefined();
    expect(value.snapshot.canUndo).toBe(false);
    expect(value.snapshot.planning).toBe(false);
  });
});
