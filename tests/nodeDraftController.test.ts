import { describe, expect, test } from "bun:test";
import type { NodeDraft } from "@/mygo";
import { draft, controller } from "./nodeDraftControllerFixtures";

describe("NodeDraftController.applyServerDraft", () => {
  test("flushes local edits before executing with the latest revision", async () => {
    const initial = draft(1, "initial");
    let executed: { expectedRevision: number; basePrompt: string } | undefined;
    const value = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...request,
        revision: request.revision + 1,
        expected_revision: request.revision + 1,
      }),
    );
    value.initialize(initial);
    value.editDraft({ ...initial, prompt: "locally saved" });

    const applied = await value.applyServerDraft(async (expectedRevision, baseDraft) => {
      executed = { expectedRevision, basePrompt: baseDraft.prompt };
      return {
        ...baseDraft,
        revision: expectedRevision + 1,
        expected_revision: expectedRevision + 1,
        prompt: "server result",
      };
    });

    expect(executed).toEqual({
      expectedRevision: 2,
      basePrompt: "locally saved",
    });
    expect(applied.revision).toBe(3);
    expect(value.snapshot.pendingDraft?.prompt).toBe("server result");
    expect(value.snapshot.pendingCount).toBe(0);
  });

  test("loads a missing draft before executing", async () => {
    const loaded = draft(6, "loaded");
    let revision = 0;
    const value = controller(
      async () => loaded,
      async () => {
        throw new Error("unexpected save");
      },
    );

    await value.applyServerDraft(async (expectedRevision) => {
      revision = expectedRevision;
      return { ...loaded, revision: expectedRevision + 1 };
    });

    expect(revision).toBe(6);
    expect(value.snapshot.confirmedDraft?.revision).toBe(7);
  });

  test("blocks the server write when reset lands during an async preflight", async () => {
    const initial = draft(1, "初始提示词");
    const resetDraft = draft(4, "重置提示词");
    const preflightStarted = Promise.withResolvers<void>();
    const releasePreflight = Promise.withResolvers<void>();
    let abortedAfterReset = false;
    let writeCalls = 0;
    const value = controller(
      async () => initial,
      async () => {
        throw new Error("unexpected save");
      },
    );
    value.initialize(initial);

    const applying = value.applyServerDraft(async (expectedRevision, baseDraft, signal) => {
      preflightStarted.resolve();
      await releasePreflight.promise;
      abortedAfterReset = signal.aborted;
      if (signal.aborted) throw signal.reason ?? new Error("节点草稿已重置");
      writeCalls += 1;
      return {
        ...baseDraft,
        revision: expectedRevision + 1,
        expected_revision: expectedRevision + 1,
      };
    });
    await preflightStarted.promise;
    value.reset(resetDraft);
    releasePreflight.resolve();

    await expect(applying).rejects.toBeDefined();
    expect(abortedAfterReset).toBe(true);
    expect(writeCalls).toBe(0);
    expect(value.effectiveDraft()?.revision).toBe(4);
  });

  test("refreshes after a revision conflict and preserves undoing on success", async () => {
    const initial = draft(1, "initial");
    const refreshed = draft(9, "refreshed");
    let loads = 0;
    const conflict = controller(
      async () => {
        loads += 1;
        return refreshed;
      },
      async () => initial,
    );
    conflict.initialize(initial);
    const undoBeforeConflict = conflict.snapshot.undoEpoch;

    await expect(
      conflict.applyServerDraft(async () => {
        throw new Error("draft revision conflict");
      }),
    ).rejects.toThrow("已刷新为最新保存版本");

    expect(loads).toBe(1);
    expect(conflict.snapshot.confirmedDraft?.revision).toBe(9);
    expect(conflict.snapshot.undoEpoch).toBe(undoBeforeConflict + 1);

    const success = controller(
      async () => initial,
      async () => initial,
    );
    success.initialize(initial);
    const undoBeforeSuccess = success.snapshot.undoEpoch;
    await success.applyServerDraft(async (expectedRevision, baseDraft) => ({
      ...baseDraft,
      revision: expectedRevision + 1,
    }));

    expect(success.snapshot.undoEpoch).toBe(undoBeforeSuccess);
  });
});

describe("NodeDraftController.applyServerDraft", () => {

  test("recognizes standalone revision conflicts case-insensitively", async () => {
    for (const message of ["revision conflict", "REVISION CONFLICT"]) {
      const initial = draft(1, "initial");
      const refreshed = draft(9, "refreshed");
      let loads = 0;
      const value = controller(
        async () => {
          loads += 1;
          return refreshed;
        },
        async () => initial,
      );
      value.initialize(initial);

      await expect(
        value.applyServerDraft(async () => {
          throw new Error(message);
        }),
      ).rejects.toThrow("已刷新为最新保存版本");

      expect(loads).toBe(1);
      expect(value.snapshot.confirmedDraft?.revision).toBe(9);
    }
  });

  test("preserves local edits made while applyServerDraft is in flight", async () => {
    const initial = draft(1, "initial");
    const savedPrompts: Array<{ revision: number; prompt: string }> = [];
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        savedPrompts.push({
          revision: request.expected_revision,
          prompt: request.prompt,
        });
        return {
          ...request,
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
      },
    );
    value.initialize(initial);

    const refreshBefore = value.snapshot.refreshEpoch;
    const refreshableRevisions: (number | undefined)[] = [];
    const unsubscribe = value.subscribe(() => {
      const { refreshEpoch, confirmedDraft } = value.snapshot;
      if (refreshEpoch !== refreshBefore && value.canRefresh()) {
        refreshableRevisions.push(confirmedDraft?.revision);
      }
    });

    let finishServer!: (result: NodeDraft) => void;
    let markEntered!: () => void;
    const enteredServer = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const applying = value.applyServerDraft(
      () =>
        new Promise<NodeDraft>((resolve) => {
          finishServer = resolve;
          markEntered();
        }),
    );
    const flushedRevision = value.flush().then(() => value.snapshot.confirmedDraft?.revision);

    await enteredServer;
    value.editDraft({ ...initial, prompt: "typed during server apply" });
    value.deferRefresh();

    finishServer({
      ...initial,
      revision: 2,
      expected_revision: 2,
      prompt: "applied recipe",
    });
    await applying;
    expect(await flushedRevision).toBe(3);
    unsubscribe();

    expect(savedPrompts).toEqual([{ revision: 2, prompt: "typed during server apply" }]);
    expect(value.snapshot.confirmedDraft?.prompt).toBe("typed during server apply");
    expect(value.snapshot.confirmedDraft?.revision).toBe(3);
    expect(value.snapshot.refreshEpoch).toBe(refreshBefore + 1);
    expect(refreshableRevisions).toEqual([3]);
  });

  test("resumes a deferred refresh after a failed server apply with no local edits", async () => {
    const initial = draft(1, "initial");
    const value = controller(
      async () => initial,
      async () => initial,
    );
    value.initialize(initial);
    const refreshBefore = value.snapshot.refreshEpoch;

    await expect(
      value.applyServerDraft(async () => {
        value.deferRefresh();
        throw new Error("server apply failed");
      }),
    ).rejects.toThrow("server apply failed");

    expect(value.canRefresh()).toBe(true);
    expect(value.snapshot.refreshEpoch).toBe(refreshBefore + 1);
  });
});

describe("NodeDraftController.applyServerDraft", () => {

  test("keeps saving while a failed server apply hands off a local edit", async () => {
    const initial = draft(1, "initial");
    const localSave = Promise.withResolvers<NodeDraft>();
    const serverSave = Promise.withResolvers<NodeDraft>();
    const enteredServer = Promise.withResolvers<void>();
    const value = controller(
      async () => initial,
      () => localSave.promise,
    );
    value.initialize(initial);

    const applying = value.applyServerDraft(() => {
      enteredServer.resolve();
      return serverSave.promise;
    });
    await enteredServer.promise;
    value.editDraft({ ...initial, prompt: "local edit" });
    serverSave.reject(new Error("server apply failed"));
    await expect(applying).rejects.toThrow("server apply failed");
    expect(value.snapshot.saving).toBe(true);

    localSave.resolve(draft(2, "local edit"));
    await value.flush();
    expect(value.snapshot.confirmedDraft?.prompt).toBe("local edit");
  });
});
