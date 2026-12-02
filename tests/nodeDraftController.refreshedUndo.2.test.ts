import { describe, expect, test } from "bun:test";
import type { NodeDraft } from "@/mygo";
import { draft, controller, waitForController } from "./nodeDraftControllerFixtures";

describe("NodeDraftController refreshed dock undo", () => {

  test("queued second undo is cancelled if reset occurs before it starts", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      params: { duration: "5" },
    };
    const resetDraft = {
      ...draft(7, "重置提示词"),
      params: { duration: "7" },
    };
    const refreshStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let refreshCalls = 0;
    const value = controller(
      async () => resetDraft,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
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
    const firstEdit = { ...initial, params: { duration: "8" } };
    value.recordLocalEdit(initial, firstEdit);
    value.recordLocalEdit(firstEdit, {
      ...firstEdit,
      params: { duration: "10" },
    });
    await value.flush();

    const firstUndo = value.undoDockEdit();
    const secondUndo = value.undoDockEdit();
    await refreshStarted.promise;

    value.reset(resetDraft);
    value.recordLocalEdit(resetDraft, {
      ...resetDraft,
      params: { duration: "15" },
    });
    releaseFirst.resolve();

    await expect(firstUndo).resolves.toEqual({ undone: false });
    await expect(secondUndo).resolves.toEqual({ undone: false });
    await value.flush();

    expect(refreshCalls).toBe(1);
    expect(value.effectiveDraft()?.params).toEqual({ duration: "15" });
    expect(value.snapshot.canUndo).toBe(true);
  });

  test("serializes version undos and server apply in enqueue order without deadlock", async () => {
    const initial = draft(1, "初始提示词");
    const v1 = draft(2, "版本一提示词");
    const v2 = draft(3, "版本二提示词");
    const savedPrompts: string[] = [];
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        savedPrompts.push(request.prompt);
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);
    await value.applyVersionConfig(async () => ({
      draft: v1,
      notice: "版本一",
    }));
    await value.applyVersionConfig(async () => ({
      draft: v2,
      notice: "版本二",
    }));

    const serverStarted = Promise.withResolvers<void>();
    const releaseServer = Promise.withResolvers<void>();
    const serverCall = value.applyServerDraft(async (expectedRevision, base) => {
      serverStarted.resolve();
      await releaseServer.promise;
      return {
        ...base,
        prompt: "服务端先行",
        revision: expectedRevision + 1,
        expected_revision: expectedRevision + 1,
      };
    });
    const u1 = value.undoDockEdit();
    const u2 = value.undoDockEdit();
    const tailServer = value.applyServerDraft(async (expectedRevision, base) => ({
      ...base,
      prompt: "服务端尾部",
      revision: expectedRevision + 1,
      expected_revision: expectedRevision + 1,
    }));

    await serverStarted.promise;
    releaseServer.resolve();

    await serverCall;
    await expect(u1).resolves.toEqual({ undone: true });
    await expect(u2).resolves.toEqual({ undone: true });
    await tailServer;
    expect(savedPrompts).toEqual(["版本一提示词", "初始提示词"]);
    expect(value.effectiveDraft()?.prompt).toBe("服务端尾部");
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("failedSave before queued version undo retries internally without deadlock", async () => {
    const initial = draft(1, "初始提示词");
    const v1 = draft(2, "版本提示词");
    let failNextSave = false;
    const savedPrompts: string[] = [];
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        if (failNextSave) {
          failNextSave = false;
          throw new Error("暂时保存失败");
        }
        savedPrompts.push(request.prompt);
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);
    await value.applyVersionConfig(async () => ({
      draft: v1,
      notice: "已应用",
    }));

    failNextSave = true;
    value.editDraft({ ...v1, prompt: "待重试提示词" });
    await waitForController(value, () => Boolean(value.snapshot.failedSave));

    await expect(value.undoDockEdit()).resolves.toEqual({ undone: true });
    expect(savedPrompts).toEqual(["待重试提示词", "初始提示词"]);
    expect(value.effectiveDraft()?.prompt).toBe("初始提示词");
    expect(value.snapshot.canUndo).toBe(false);
  });

  test("flush waits until a queued version undo finishes saving", async () => {
    const initial = draft(1, "初始提示词");
    const v1 = draft(2, "版本提示词");
    const undoSaveStarted = Promise.withResolvers<void>();
    const releaseUndoSave = Promise.withResolvers<void>();
    let savedUndo = false;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        if (request.prompt === "初始提示词") {
          undoSaveStarted.resolve();
          await releaseUndoSave.promise;
          savedUndo = true;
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
      draft: v1,
      notice: "已应用",
    }));

    const undoing = value.undoDockEdit();
    let flushed = false;
    const flushing = value.flush().then(() => {
      flushed = true;
    });

    await undoSaveStarted.promise;
    await Promise.resolve();
    await Promise.resolve();
    expect(savedUndo).toBe(false);
    expect(flushed).toBe(false);

    releaseUndoSave.resolve();
    await flushing;
    expect(flushed).toBe(true);
    expect(savedUndo).toBe(true);
    await expect(undoing).resolves.toEqual({ undone: true });
    expect(value.effectiveDraft()?.prompt).toBe("初始提示词");
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("two undos followed by a queued edit execute strictly in trigger order", async () => {
    const initial = {
      ...draft(1, "初始提示词"),
      params: { duration: "5" },
    };
    const refreshStarted = Promise.withResolvers<void>();
    const releaseFirstRefresh = Promise.withResolvers<void>();
    let refreshCount = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...structuredClone(request),
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
      async (_nodeID, received) => {
        refreshCount += 1;
        if (refreshCount === 1) {
          refreshStarted.resolve();
          await releaseFirstRefresh.promise;
        }
        return received;
      },
    );
    value.initialize(initial);
    await value.enqueueDraftEdit(async (base) => ({
      ...base,
      params: { duration: "10" },
    }));
    await value.enqueueDraftEdit(async (base) => ({
      ...base,
      params: { duration: "20" },
    }));
    await value.flush();

    const firstUndo = value.undoDockEdit();
    const secondUndo = value.undoDockEdit();
    const editC = value.enqueueDraftEdit(async (base) => ({
      ...base,
      params: { duration: "30" },
    }));

    await refreshStarted.promise;
    releaseFirstRefresh.resolve();

    await expect(firstUndo).resolves.toEqual({ undone: true });
    await expect(secondUndo).resolves.toEqual({ undone: true });
    await editC;
    await value.flush();

    expect(value.effectiveDraft()?.params).toEqual({ duration: "30" });
    expect(value.snapshot.confirmedDraft?.params).toEqual({ duration: "30" });
    expect(value.snapshot.canUndo).toBe(true);
  });

  test("reset while version undo waits on local save skips stale save before sending", async () => {
    const initial = draft(1, "初始提示词");
    const v1 = draft(2, "版本提示词");
    const resetDraft = draft(8, "重置后提示词");
    const localSaveStarted = Promise.withResolvers<void>();
    const releaseLocalSave = Promise.withResolvers<void>();
    const saveRequests: Array<{ revision: number; prompt: string }> = [];
    const value = controller(
      async () => resetDraft,
      async (_nodeID, request) => {
        saveRequests.push({
          revision: request.expected_revision,
          prompt: request.prompt,
        });
        if (request.prompt === "等待中的本地修改") {
          localSaveStarted.resolve();
          await releaseLocalSave.promise;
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
      draft: v1,
      notice: "已应用",
    }));

    value.editDraft({ ...v1, prompt: "等待中的本地修改" });
    await localSaveStarted.promise;

    const undoing = value.undoDockEdit();
    value.reset(resetDraft);
    releaseLocalSave.resolve();

    await expect(undoing).resolves.toEqual({ undone: false });
    expect(saveRequests).toEqual([{ revision: 2, prompt: "等待中的本地修改" }]);
    expect(value.effectiveDraft()).toMatchObject({
      revision: 8,
      prompt: "重置后提示词",
    });
    expect(value.snapshot.canUndo).toBe(false);
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("reset while version undo save is in flight ignores stale response and auto-drains new prompt", async () => {
    const initial = draft(1, "初始提示词");
    const v1 = draft(2, "版本提示词");
    const resetDraft = draft(9, "重置后提示词");
    const undoSaveStarted = Promise.withResolvers<void>();
    const releaseUndoSave = Promise.withResolvers<void>();
    const savedPrompts: string[] = [];
    const value = controller(
      async () => resetDraft,
      async (_nodeID, request) => {
        savedPrompts.push(request.prompt);
        if (request.prompt === "初始提示词") {
          undoSaveStarted.resolve();
          await releaseUndoSave.promise;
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
      draft: v1,
      notice: "已应用",
    }));

    const undoing = value.undoDockEdit();
    await undoSaveStarted.promise;

    value.reset(resetDraft);
    value.editDraft({ ...resetDraft, prompt: "重置后新输入" });
    releaseUndoSave.resolve();

    await expect(undoing).resolves.toEqual({ undone: false });
    await waitForController(
      value,
      () => !value.snapshot.saving && value.snapshot.pendingCount === 0,
    );
    expect(savedPrompts).toEqual(["初始提示词", "重置后新输入"]);
    expect(value.snapshot.confirmedDraft).toMatchObject({
      revision: 10,
      prompt: "重置后新输入",
    });
    expect(value.effectiveDraft()).toMatchObject({
      revision: 10,
      prompt: "重置后新输入",
    });
  });

  test("reset while version undo conflict load is in flight ignores stale load result and failure", async () => {
    for (const failLoad of [false, true]) {
      const initial = draft(1, "初始提示词");
      const v1 = draft(2, "版本提示词");
      const resetDraft = draft(9, "重置后提示词");
      const staleLoaded = draft(5, "冲突读取旧草稿");
      const loadStarted = Promise.withResolvers<void>();
      const releaseLoad = Promise.withResolvers<void>();
      const value = controller(
        async () => {
          loadStarted.resolve();
          await releaseLoad.promise;
          if (failLoad) throw new Error("冲突读取失败");
          return staleLoaded;
        },
        async () => {
          throw new Error("draft revision conflict: expected 2, got 5");
        },
      );
      value.initialize(initial);
      await value.applyVersionConfig(async () => ({
        draft: v1,
        notice: "已应用",
      }));

      const undoing = value.undoDockEdit();
      await loadStarted.promise;

      value.reset(resetDraft);
      releaseLoad.resolve();

      await expect(undoing).resolves.toEqual({ undone: false });
      expect(value.snapshot.confirmedDraft).toMatchObject({
        revision: 9,
        prompt: "重置后提示词",
      });
      expect(value.snapshot.pendingDraft).toMatchObject({
        revision: 9,
        prompt: "重置后提示词",
      });
      expect(value.snapshot.failedSave).toBeUndefined();
      expect(value.snapshot.conflictNotice).toBe("");
    }
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("failed version undo write blocks flush until superseded or retried", async () => {
    const initial = draft(1, "初始提示词");
    let failUndo = true;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        if (failUndo) {
          throw new Error("disk full");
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

    const undo = value.undoDockEdit();
    const flushed = value.flush().then(
      () => "ok",
      (cause) => (cause as Error).message,
    );
    await expect(undo).resolves.toEqual({ undone: false, error: "disk full" });
    await expect(flushed).resolves.toBe("disk full");
    expect(value.snapshot.canUndo).toBe(true);
    expect(value.effectiveDraft()?.prompt).toBe("版本 A");

    failUndo = false;
    await expect(value.undoDockEdit()).resolves.toEqual({ undone: true });
    await expect(value.flush()).resolves.toBeUndefined();
  });

  test("prompt typed during version undo save preserves reverted configuration", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let stored: NodeDraft = { ...draft(1, "初始提示词"), params: { aspect: "initial" } };
    const value = controller(
      async () => stored,
      async (_nodeID, request) => {
        if (request.expected_revision === 2) {
          started.resolve();
          await release.promise;
        }
        stored = { ...structuredClone(request), revision: request.expected_revision + 1 };
        return stored;
      },
    );
    value.initialize(stored);
    await value.applyVersionConfig(async () => {
      stored = { ...draft(2, "版本 A"), params: { aspect: "version" } };
      return { draft: stored, notice: "" };
    });

    const undo = value.undoDockEdit();
    await started.promise;
    value.editDraft({ ...value.effectiveDraft()!, prompt: "撤销中输入的提示词" });
    const flushing = value.flush();
    release.resolve();

    await expect(undo).resolves.toEqual({ undone: true });
    await flushing;
    expect(stored).toMatchObject({
      prompt: "撤销中输入的提示词",
      params: { aspect: "initial" },
    });
  });

  test("later version apply does not cancel a previously queued coupled undo", async () => {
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
    await value.applyVersionConfig(async () => ({ draft: draft(2, "版本 A"), notice: "" }), {
      coupledToken: "token-a",
    });

    const undo = value.tryUndoCoupledApply("token-a");
    const later = value.applyVersionConfig(async (revision, base) => ({
      draft: { ...base, revision: revision + 1, prompt: "版本 B" },
      notice: "",
    }));

    await expect(undo).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    await later;
    expect(value.effectiveDraft()?.prompt).toBe("版本 B");
  });
});

describe("NodeDraftController refreshed dock undo", () => {

  test("preceding failed draft plan blocks server applies before execute runs", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    value.initialize(initial);

    const started = Promise.withResolvers<void>();
    const plan = Promise.withResolvers<NodeDraft>();
    const editing = value
      .enqueueDraftEdit(async () => {
        started.resolve();
        return plan.promise;
      })
      .then(
        () => "ok",
        (cause) => (cause as Error).message,
      );
    await started.promise;

    let serverSent = false;
    let versionSent = false;
    const serverCall = value
      .applyServerDraft(async () => {
        serverSent = true;
        return draft(2, "服务端写入");
      })
      .then(
        () => "ok",
        (cause) => (cause as Error).message,
      );
    const versionCall = value
      .applyVersionConfig(async () => {
        versionSent = true;
        return { draft: draft(2, "版本写入"), notice: "" };
      })
      .then(
        () => "ok",
        (cause) => (cause as Error).message,
      );

    plan.reject(new Error("推演失败"));
    await expect(editing).resolves.toBe("推演失败");
    await expect(serverCall).resolves.toBe("推演失败");
    await expect(versionCall).resolves.toBe("推演失败");
    expect(serverSent).toBe(false);
    expect(versionSent).toBe(false);
  });

  test("prompt typed during conflict readback does not dispatch with stale revision", async () => {
    const initial = draft(1, "初始提示词");
    const loading = Promise.withResolvers<void>();
    const releaseLoad = Promise.withResolvers<void>();
    const sentRevisions: number[] = [];
    const value = controller(
      async () => {
        loading.resolve();
        await releaseLoad.promise;
        return draft(10, "最新保存版本");
      },
      async (_nodeID, request) => {
        sentRevisions.push(request.expected_revision);
        if (request.expected_revision === 2) {
          throw new Error("draft revision conflict: expected 2, got 10");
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
      notice: "",
    }));

    const undoing = value.undoDockEdit();
    await loading.promise;
    value.editDraft({ ...value.effectiveDraft()!, prompt: "读回期间输入" });
    expect(sentRevisions).toEqual([2]);

    releaseLoad.resolve();
    await undoing;
    await value.flush();
    expect(sentRevisions).toEqual([2, 10]);
    expect(value.effectiveDraft()).toMatchObject({
      revision: 11,
      prompt: "读回期间输入",
    });
  });
});
