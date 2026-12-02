import { describe, expect, test } from "bun:test";
import { draft, independentReference, controller, waitForController } from "./nodeDraftControllerFixtures";

describe("NodeDraftController uploads and failed saves", () => {

  test("keeps earlier published snapshot pendingDraft immutable when background drain advances revision", async () => {
    const initial = draft(1, "v1");
    let releaseFirstSave!: () => void;
    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });
    let saveCalls = 0;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          await firstSaveGate;
        }
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);

    value.editDraft({ ...initial, prompt: "first" });
    await Promise.resolve();
    value.editDraft({ ...initial, prompt: "second" });

    const beforeFirstSaveAck = value.getSnapshot();
    expect(beforeFirstSaveAck.pendingDraft?.revision).toBe(1);
    expect(beforeFirstSaveAck.pendingDraft?.expected_revision).toBe(1);

    let midSaveRevision = 0;
    const stopWatching = value.subscribe(() => {
      if (value.snapshot.confirmedDraft?.revision === 2 && midSaveRevision === 0) {
        midSaveRevision = value.getSnapshot().pendingDraft?.revision ?? 0;
      }
    });

    releaseFirstSave();
    await waitForController(
      value,
      () => value.snapshot.confirmedDraft?.revision === 3 && !value.snapshot.saving,
    );
    stopWatching();

    expect(midSaveRevision).toBe(2);
    expect(beforeFirstSaveAck.pendingDraft?.revision).toBe(1);
    expect(beforeFirstSaveAck.pendingDraft?.expected_revision).toBe(1);
    expect(value.getSnapshot().confirmedDraft?.revision).toBe(3);
  });

  test("dispatches execute before microtask reset and skips execute on sync reset in applyServerDraft and applyVersionConfig", async () => {
    const initial = draft(1, "initial");
    const resetTarget = draft(9, "reset");
    const microEvents: string[] = [];
    let scheduled = false;
    const microController = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    microController.initialize(initial);
    const unsubscribeMicro = microController.subscribe(() => {
      if (microController.snapshot.saving && !scheduled) {
        scheduled = true;
        queueMicrotask(() => {
          microEvents.push("reset");
          microController.reset(resetTarget);
        });
      }
    });
    await expect(
      microController.applyServerDraft(async (expectedRevision, baseDraft) => {
        microEvents.push("execute");
        return {
          ...baseDraft,
          revision: expectedRevision + 1,
          expected_revision: expectedRevision + 1,
        };
      }),
    ).rejects.toThrow();
    unsubscribeMicro();
    expect(microEvents).toEqual(["execute", "reset"]);
    expect(microController.effectiveDraft()?.prompt).toBe("reset");

    let syncExecuted = false;
    const syncController = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    syncController.initialize(initial);
    syncController.subscribe(() => {
      if (syncController.snapshot.saving && syncController.effectiveDraft()?.prompt !== "reset") {
        syncController.reset(resetTarget);
      }
    });
    await expect(
      syncController.applyVersionConfig(async () => {
        syncExecuted = true;
        return { draft: draft(2, "applied"), notice: "ok" };
      }),
    ).rejects.toThrow();
    expect(syncExecuted).toBe(false);
    expect(syncController.effectiveDraft()?.prompt).toBe("reset");
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("does not overwrite reset draft when queued reset runs right before planned edit commit", async () => {
    const initial = draft(1, "initial");
    const resetTarget = draft(7, "reset");
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...request,
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    value.initialize(initial);

    const editResult = value.enqueueDraftEdit(async (base) => {
      queueMicrotask(() => value.reset(resetTarget));
      return { ...base, model_id: "stale-model" };
    });
    await expect(editResult).resolves.toBeUndefined();
    expect(value.effectiveDraft()).toEqual(resetTarget);

    const slotResult = value.applyReferenceSlotEdit(async (base) => {
      queueMicrotask(() => value.reset(resetTarget));
      return {
        draft: { ...base, references: [independentReference("stale-asset")] },
        meta: [],
      };
    });
    await expect(slotResult).resolves.toBeUndefined();
    expect(value.effectiveDraft()).toEqual(resetTarget);
  });

  test("preserves getSnapshot reference stability when skipped coupled undo has no failure to clear", async () => {
    const initial = draft(1, "initial");
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...request,
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    value.initialize(initial);
    await value.applyVersionConfig(
      async (expectedRevision) => ({
        draft: draft(expectedRevision + 1, "applied"),
        notice: "已应用",
      }),
      { coupledToken: "tok" },
    );
    value.editDraft({ ...value.effectiveDraft()!, prompt: "local edit" });
    await value.flush();

    const snapshotBefore = value.getSnapshot();
    await expect(value.tryUndoCoupledApply("tok")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(value.getSnapshot()).toBe(snapshotBefore);
  });

  test("keeps concurrent microtask edit queued after applyServerDraft dispatch without losing input", async () => {
    const loaded = draft(2, "loaded");
    const events: string[] = [];
    const savedPrompts: Array<{ prompt: string; expectedRevision: number }> = [];
    const value = controller(
      async () => loaded,
      async (_nodeID, request) => {
        savedPrompts.push({
          prompt: request.prompt,
          expectedRevision: request.expected_revision,
        });
        events.push(`save:${request.prompt}`);
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );

    let scheduledLocalEdit = false;
    value.subscribe(() => {
      if (
        !scheduledLocalEdit &&
        value.snapshot.confirmedDraft?.revision === 2 &&
        !value.snapshot.saving
      ) {
        scheduledLocalEdit = true;
        queueMicrotask(() => {
          events.push("local-edit");
          value.editDraft({ ...value.effectiveDraft()!, prompt: "local" });
        });
      }
    });

    const applied = await value.applyServerDraft(async (expectedRevision, baseDraft) => {
      events.push(`execute:${baseDraft.prompt}`);
      expect(expectedRevision).toBe(2);
      expect(baseDraft.prompt).toBe("loaded");
      return draft(expectedRevision + 1, "server");
    });

    expect(applied.revision).toBe(3);
    expect(events.slice(0, 2)).toEqual(["execute:loaded", "local-edit"]);
    expect(value.effectiveDraft()?.prompt).toBe("local");
    await value.flush();
    expect(savedPrompts).toEqual([{ prompt: "local", expectedRevision: 3 }]);
    expect(value.snapshot.confirmedDraft).toMatchObject({
      revision: 4,
      prompt: "local",
    });
  });
});

describe("NodeDraftController uploads and failed saves", () => {

  test("preserves getSnapshot reference stability when server undo clears no prior failure", async () => {
    const initial = draft(1, "initial");
    let releaseSave!: () => void;
    let holdSave = false;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        if (holdSave) {
          await saveGate;
        }
        return {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);
    await value.applyVersionConfig(async (expectedRevision) => ({
      draft: draft(expectedRevision + 1, "applied"),
      notice: "已应用",
    }));

    holdSave = true;
    value.editDraft({ ...value.effectiveDraft()!, prompt: "pending" });
    const undoing = value.undoDockEdit();
    const snapWhileWaitingFlush = value.getSnapshot();

    // 等待一轮宏任务使队列推进到 performServerUndo 并在 flushLocal 上等待 activeDrain，期间无状态变化不得使快照失效
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(value.getSnapshot().version).toBe(snapWhileWaitingFlush.version);
    expect(value.getSnapshot()).toBe(snapWhileWaitingFlush);

    holdSave = false;
    releaseSave();
    await expect(undoing).resolves.toEqual({ undone: true });
    expect(value.effectiveDraft()?.prompt).toBe("initial");
  });
});
