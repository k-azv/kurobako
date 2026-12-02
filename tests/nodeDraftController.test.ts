import { describe, expect, test } from "bun:test";
import type { Asset, DraftReferenceAdmission, NodeDraft, ReferenceSlot } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";

function draft(revision: number, prompt: string): NodeDraft {
  return {
    revision,
    expected_revision: revision,
    provider_id: "provider",
    provider_name: "服务商",
    provider_available: true,
    model_id: "model",
    model_available: true,
    input_mode: "generate",
    prompt,
    params: {},
    param_stash: {},
    references: [],
    errors: [],
    warnings: [],
  };
}

function nodeReference(sourceNodeID: string, assetID: string): ReferenceSlot {
  return {
    kind: "node_reference",
    source_node_id: sourceNodeID,
    asset_id: assetID,
    role: "reference",
  };
}

function independentReference(assetID: string, role = "reference"): ReferenceSlot {
  return {
    kind: "independent_asset",
    source_node_id: "",
    asset_id: assetID,
    role,
  };
}

function controller(
  load: (nodeID: string) => Promise<NodeDraft>,
  save: (nodeID: string, value: NodeDraft) => Promise<NodeDraft>,
  refreshView: (nodeID: string, value: NodeDraft) => Promise<NodeDraft> = async (_nodeID, value) =>
    value,
) {
  return new NodeDraftController("node", {
    load,
    save,
    refreshView,
    deleteAsset: async () => {},
    onChange: () => {},
    isLive: () => true,
  });
}

function waitForController(value: NodeDraftController, predicate: () => boolean) {
  return new Promise<void>((resolve) => {
    let unsubscribe = () => {};
    const check = () => {
      if (!predicate()) return;
      unsubscribe();
      resolve();
    };
    unsubscribe = value.subscribe(check);
    check();
  });
}

function uploadedAsset(id: string): Asset {
  return {
    id,
    project_id: "project",
    kind: "image",
    blob_id: `blob-${id}`,
    text_body: "",
    name: `${id}.png`,
    mime_type: "image/png",
    relative_path: `${id}.png`,
    size_bytes: 1,
    duration_ms: 0,
    fps: 0,
    width: 1,
    height: 1,
    media_url: "",
    has_metadata: true,
  };
}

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

describe("NodeDraftController draft undo", () => {
  test("undoing a configuration edit keeps a later prompt edit", async () => {
    const initial = {
      ...draft(1, "旧提示词"),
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

    const changed = {
      ...initial,
      params: { duration: "10" },
    };
    value.recordLocalEdit(initial, changed);
    value.editDraft({
      ...value.effectiveDraft()!,
      prompt: "后来编辑的提示词",
    });

    await expect(value.undoDockEdit()).resolves.toEqual({ undone: true });
    expect(value.snapshot.pendingDraft?.prompt).toBe("后来编辑的提示词");
    expect(value.snapshot.pendingDraft?.params).toEqual({
      duration: "5",
    });

    const epochBeforeServer = value.snapshot.promptEpoch;
    await value.applyServerDraft(async (expectedRevision, baseDraft) => ({
      ...baseDraft,
      revision: expectedRevision + 1,
      expected_revision: expectedRevision + 1,
      prompt: "后来编辑的提示词",
    }));
    expect(value.snapshot.promptEpoch).toBeGreaterThan(epochBeforeServer);

    const epochBeforeSync = value.snapshot.promptEpoch;
    expect(
      value.syncFromServer({
        ...value.snapshot.confirmedDraft!,
        revision: 12,
        expected_revision: 12,
        prompt: "后来编辑的提示词",
      }),
    ).toBe(true);
    expect(value.snapshot.promptEpoch).toBe(epochBeforeSync);

    expect(
      value.syncFromServer({
        ...value.snapshot.confirmedDraft!,
        revision: 13,
        expected_revision: 13,
        prompt: "外部刷新提示词",
      }),
    ).toBe(true);
    expect(value.snapshot.promptEpoch).toBeGreaterThan(epochBeforeSync);
  });

  test("undoing a reorder keeps node references added after the edit", async () => {
    const first = independentReference("first", "first_frame");
    const second = independentReference("second", "first_frame");
    const initial = {
      ...draft(1, "初始提示词"),
      references: [nodeReference("source-a", "old-a"), first, second],
    };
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

    value.recordLocalEdit(
      initial,
      {
        ...initial,
        references: [nodeReference("source-a", "old-a"), second, first],
      },
      true,
      false,
    );
    value.editDraft(
      {
        ...initial,
        references: [
          nodeReference("source-a", "live-a"),
          nodeReference("source-b", "live-b"),
          second,
          first,
        ],
      },
      true,
    );

    await expect(value.undoDockEdit()).resolves.toEqual({ undone: true });
    expect(value.snapshot.pendingDraft?.references).toEqual([
      nodeReference("source-a", "live-a"),
      first,
      second,
      nodeReference("source-b", "live-b"),
    ]);
  });

  test("undoing an independent slot change keeps later node references", async () => {
    const first = independentReference("first", "first_frame");
    const added = independentReference("added", "last_frame");
    const initial = {
      ...draft(1, "初始提示词"),
      references: [nodeReference("source-a", "old-a"), first],
    };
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

    value.recordLocalEdit(
      initial,
      {
        ...initial,
        references: [nodeReference("source-a", "old-a"), first, added],
      },
      true,
      false,
    );
    value.editDraft(
      {
        ...initial,
        references: [
          nodeReference("source-a", "live-a"),
          nodeReference("source-b", "live-b"),
          first,
          added,
        ],
      },
      true,
    );

    await expect(value.undoDockEdit()).resolves.toEqual({ undone: true });
    expect(value.snapshot.pendingDraft?.references).toEqual([
      nodeReference("source-a", "live-a"),
      first,
      nodeReference("source-b", "live-b"),
    ]);
  });

  test("applies a version configuration as one undoable edit", async () => {
    const initial = {
      ...draft(1, "草稿原提示词"),
      references: [
        nodeReference("source-a", "source-a-old"),
        independentReference("old-input", "first_frame"),
      ],
    };
    const savedRequests: NodeDraft[] = [];
    let current = initial;
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        savedRequests.push(structuredClone(request));
        current = {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return structuredClone(current);
      },
    );
    value.initialize(initial);

    const applied = await value.applyVersionConfig(
      async (expectedRevision, baseDraft) => {
        expect(expectedRevision).toBe(1);
        expect(baseDraft.prompt).toBe("草稿原提示词");
        return {
          draft: {
            ...structuredClone(baseDraft),
            revision: 2,
            expected_revision: 2,
            prompt: "版本提示词",
            references: [
              nodeReference("source-a", "source-a-live"),
              independentReference("version-input", "first_frame"),
            ],
          },
          notice: "已跳过 1 项已删除参考图",
        };
      },
      { coupledToken: "version-1" },
    );

    expect(applied.coupledTracked).toBe(true);
    expect(value.snapshot.pendingDraft?.prompt).toBe("版本提示词");
    expect(value.snapshot.applyNotice).toBe("已跳过 1 项已删除参考图");
    expect(value.snapshot.canUndo).toBe(true);

    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: true,
    });
    expect(savedRequests).toHaveLength(1);
    expect(savedRequests[0]!.expected_revision).toBe(2);
    expect(savedRequests[0]!.prompt).toBe("草稿原提示词");
    expect(savedRequests[0]!.references).toEqual([
      nodeReference("source-a", "source-a-live"),
      independentReference("old-input", "first_frame"),
    ]);
    expect(value.snapshot.pendingDraft?.prompt).toBe("草稿原提示词");
    expect(value.snapshot.applyNotice).toBe("");
    expect(value.snapshot.canUndo).toBe(false);

    await expect(value.tryUndoCoupledApply("version-1")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(savedRequests).toHaveLength(1);
  });

  test("reverts a tracked coupled apply when no independent edit occurred", async () => {
    const initial = {
      ...draft(1, "草稿原提示词"),
      references: [
        nodeReference("source-a", "source-a-old"),
        independentReference("old-input", "first_frame"),
      ],
    };
    const savedRequests: NodeDraft[] = [];
    let current = initial;
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        savedRequests.push(structuredClone(request));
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
          references: [
            nodeReference("source-a", "source-a-live"),
            independentReference("version-input", "first_frame"),
          ],
        },
        notice: "已应用版本配置",
      }),
      { coupledToken: "coupled-1" },
    );

    await expect(value.tryUndoCoupledApply("coupled-1")).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    expect(savedRequests).toHaveLength(1);
    expect(savedRequests[0]!.expected_revision).toBe(2);
    expect(savedRequests[0]!.prompt).toBe("草稿原提示词");
    expect(savedRequests[0]!.references).toEqual([
      nodeReference("source-a", "source-a-live"),
      independentReference("old-input", "first_frame"),
    ]);
    expect(value.snapshot.pendingDraft?.prompt).toBe("草稿原提示词");
    expect(value.snapshot.applyNotice).toBe("");
    expect(value.snapshot.canUndo).toBe(false);

    await expect(value.tryUndoCoupledApply("coupled-1")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(savedRequests).toHaveLength(1);
  });

  test("does not track a coupled apply when a local edit lands in flight", async () => {
    const initial = draft(1, "初始提示词");
    const finish = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const savedRequests: NodeDraft[] = [];
    let current = initial;
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        savedRequests.push(structuredClone(request));
        current = {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return structuredClone(current);
      },
    );
    value.initialize(initial);

    const applying = value.applyVersionConfig(
      async (expectedRevision, baseDraft) => {
        entered.resolve();
        await finish.promise;
        return {
          draft: {
            ...structuredClone(baseDraft),
            revision: expectedRevision + 1,
            expected_revision: expectedRevision + 1,
            prompt: "版本提示词",
          },
          notice: "已应用版本配置",
        };
      },
      { coupledToken: "in-flight" },
    );
    await entered.promise;
    value.editDraft({
      ...value.effectiveDraft()!,
      prompt: "应用期间输入",
    });
    finish.resolve();

    const applied = await applying;
    expect(applied.coupledTracked).toBe(false);
    expect(value.snapshot.canUndo).toBe(false);
    await value.flush();
    expect(savedRequests).toHaveLength(1);
    expect(savedRequests[0]!.prompt).toBe("应用期间输入");

    await expect(value.tryUndoCoupledApply("in-flight")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(savedRequests).toHaveLength(1);
    expect(value.snapshot.pendingDraft?.prompt).toBe("应用期间输入");
  });

  test("skips a coupled undo after an independent dock edit", async () => {
    const initial = draft(1, "初始提示词");
    const savedRequests: NodeDraft[] = [];
    let current = initial;
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        savedRequests.push(structuredClone(request));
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
      { coupledToken: "edited" },
    );
    const beforeEdit = value.effectiveDraft()!;
    value.recordLocalEdit(beforeEdit, {
      ...structuredClone(beforeEdit),
      prompt: "浮舱编辑",
    });
    await value.flush();
    savedRequests.length = 0;

    await expect(value.tryUndoCoupledApply("edited")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(savedRequests).toHaveLength(0);
    expect(value.snapshot.pendingDraft?.prompt).toBe("浮舱编辑");
    expect(value.snapshot.canUndo).toBe(true);
  });

  test("skips the older coupled token after another version apply", async () => {
    const initial = draft(1, "初始提示词");
    const savedRequests: NodeDraft[] = [];
    let current = initial;
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        savedRequests.push(structuredClone(request));
        current = {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return structuredClone(current);
      },
    );
    value.initialize(initial);
    const apply = (prompt: string, coupledToken: string) =>
      value.applyVersionConfig(
        async (expectedRevision, baseDraft) => ({
          draft: {
            ...structuredClone(baseDraft),
            revision: expectedRevision + 1,
            expected_revision: expectedRevision + 1,
            prompt,
          },
          notice: `已应用 ${prompt}`,
        }),
        { coupledToken },
      );

    await apply("第一次版本", "first");
    await apply("第二次版本", "second");
    await expect(value.tryUndoCoupledApply("first")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(savedRequests).toHaveLength(0);
    expect(value.snapshot.pendingDraft?.prompt).toBe("第二次版本");

    await expect(value.tryUndoCoupledApply("second")).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    expect(savedRequests).toHaveLength(1);
    expect(value.snapshot.pendingDraft?.prompt).toBe("第一次版本");
    expect(value.snapshot.canUndo).toBe(true);
  });

  test("undoes two consecutive coupled applies in reverse order", async () => {
    const initial = draft(1, "初始提示词");
    const savedRequests: NodeDraft[] = [];
    let current = initial;
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        savedRequests.push(structuredClone(request));
        current = {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return structuredClone(current);
      },
    );
    value.initialize(initial);
    const apply = (prompt: string, coupledToken: string) =>
      value.applyVersionConfig(
        async (expectedRevision, baseDraft) => ({
          draft: {
            ...structuredClone(baseDraft),
            revision: expectedRevision + 1,
            expected_revision: expectedRevision + 1,
            prompt,
          },
          notice: `已应用 ${prompt}`,
        }),
        { coupledToken },
      );

    await apply("第一次版本", "first");
    await apply("第二次版本", "second");
    await expect(value.tryUndoCoupledApply("second")).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    expect(savedRequests).toHaveLength(1);
    expect(savedRequests[0]!.expected_revision).toBe(3);
    expect(savedRequests[0]!.prompt).toBe("第一次版本");
    await expect(value.tryUndoCoupledApply("first")).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    expect(savedRequests).toHaveLength(2);
    expect(savedRequests[1]!.expected_revision).toBe(4);
    expect(savedRequests[1]!.prompt).toBe("初始提示词");
    expect(value.snapshot.pendingDraft?.prompt).toBe("初始提示词");
    expect(value.snapshot.canUndo).toBe(false);
  });

  test("degrades a coupled undo after an edit between two undos", async () => {
    const initial = draft(1, "初始提示词");
    const savedRequests: NodeDraft[] = [];
    let current = initial;
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        savedRequests.push(structuredClone(request));
        current = {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return structuredClone(current);
      },
    );
    value.initialize(initial);
    const apply = (prompt: string, coupledToken: string) =>
      value.applyVersionConfig(
        async (expectedRevision, baseDraft) => ({
          draft: {
            ...structuredClone(baseDraft),
            revision: expectedRevision + 1,
            expected_revision: expectedRevision + 1,
            prompt,
          },
          notice: `已应用 ${prompt}`,
        }),
        { coupledToken },
      );

    await apply("第一次版本", "first");
    await apply("第二次版本", "second");
    await value.tryUndoCoupledApply("second");
    value.editDraft({
      ...value.effectiveDraft()!,
      prompt: "撤销之间的独立编辑",
    });
    await value.flush();

    await expect(value.tryUndoCoupledApply("first")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(savedRequests).toHaveLength(2);
    expect(value.snapshot.pendingDraft?.prompt).toBe("撤销之间的独立编辑");
  });

  test("keeps a version undo entry when its save fails", async () => {
    const initial = draft(1, "初始提示词");
    let failNextSave = true;
    let current = initial;
    const savedRequests: NodeDraft[] = [];
    const value = controller(
      async () => current,
      async (_nodeID, request) => {
        if (failNextSave) {
          failNextSave = false;
          throw new Error("参考素材已删除");
        }
        savedRequests.push(structuredClone(request));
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
      { coupledToken: "failing-save" },
    );

    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: false,
      error: "参考素材已删除",
    });
    expect(value.snapshot.pendingDraft?.prompt).toBe("版本提示词");
    expect(value.snapshot.applyNotice).toBe("已应用版本配置");
    expect(value.snapshot.canUndo).toBe(true);

    await expect(value.undoDockEdit()).resolves.toEqual({
      undone: true,
    });
    expect(value.snapshot.pendingDraft?.prompt).toBe("初始提示词");
    expect(value.snapshot.applyNotice).toBe("");
    expect(value.snapshot.canUndo).toBe(false);
  });

  test("clears undo state when the controller resets", async () => {
    const initial = draft(1, "初始提示词");
    const savedRequests: NodeDraft[] = [];
    const value = controller(
      async () => initial,
      async (_nodeID, request) => {
        savedRequests.push(structuredClone(request));
        return request;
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
      { coupledToken: "reset" },
    );

    value.reset(draft(5, "重置提示词"));
    expect(value.snapshot.applyNotice).toBe("");
    expect(value.snapshot.canUndo).toBe(false);
    await expect(value.tryUndoCoupledApply("reset")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(savedRequests).toHaveLength(0);
    expect(value.snapshot.pendingDraft?.prompt).toBe("重置提示词");
  });

  test("drops coupled tracking after a revision conflict", async () => {
    const initial = draft(1, "初始提示词");
    const refreshed = draft(7, "刷新提示词");
    const value = controller(
      async () => refreshed,
      async () => {
        throw new Error("draft revision conflict");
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
      { coupledToken: "conflicted" },
    );

    await expect(
      value.applyServerDraft(async () => {
        throw new Error("draft revision conflict");
      }),
    ).rejects.toThrow("已刷新为最新保存版本");
    expect(value.snapshot.canUndo).toBe(false);
    expect(value.snapshot.applyNotice).toBe("");
    await expect(value.tryUndoCoupledApply("conflicted")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
  });

  test("leaves undo state unchanged when version application fails", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(
      async () => initial,
      async () => initial,
    );
    value.initialize(initial);
    value.setApplyNotice("旧提示");
    expect(value.snapshot.applyNotice).toBe("旧提示");

    await expect(
      value.applyVersionConfig(async () => {
        throw new Error("version draft conflict");
      }),
    ).rejects.toThrow("version draft conflict");

    expect(value.snapshot.applyNotice).toBe("旧提示");
    expect(value.snapshot.canUndo).toBe(false);
  });
});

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

describe("NodeDraftController draft refresh checks", () => {
  test("rejects a lower revision snapshot without advancing promptEpoch", () => {
    const initial = draft(5, "latest");
    const value = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    value.initialize(initial);
    const promptEpoch = value.snapshot.promptEpoch;

    expect(value.syncFromServer(draft(4, "stale"))).toBe(false);

    expect(value.snapshot.confirmedDraft?.revision).toBe(5);
    expect(value.snapshot.confirmedDraft?.prompt).toBe("latest");
    expect(value.snapshot.pendingDraft?.prompt).toBe("latest");
    expect(value.snapshot.promptEpoch).toBe(promptEpoch);
  });

  test("rejects a refresh captured before local edits, server applies, or reset", async () => {
    const initial = draft(1, "initial");
    const local = controller(
      async () => initial,
      async (_nodeID, request) => ({
        ...request,
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      }),
    );
    local.initialize(initial);
    const localToken = local.captureRefreshToken();
    local.editDraft({ ...initial, prompt: "local edit" });
    await local.flush();
    const localPromptEpoch = local.snapshot.promptEpoch;

    expect(local.syncFromServer(draft(3, "late server snapshot"), localToken)).toBe(false);
    expect(local.snapshot.confirmedDraft?.prompt).toBe("local edit");
    expect(local.snapshot.promptEpoch).toBe(localPromptEpoch);

    const applied = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    applied.initialize(initial);
    const applyToken = applied.captureRefreshToken();
    await applied.applyServerDraft(async (expectedRevision, baseDraft) => ({
      ...baseDraft,
      revision: expectedRevision + 1,
      expected_revision: expectedRevision + 1,
    }));

    expect(applied.syncFromServer(draft(3, "late server snapshot"), applyToken)).toBe(false);
    expect(applied.snapshot.confirmedDraft?.revision).toBe(2);

    const reset = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    reset.initialize(initial);
    const resetToken = reset.captureRefreshToken();
    reset.reset(draft(1, "after reset"));

    expect(reset.syncFromServer(draft(2, "late server snapshot"), resetToken)).toBe(false);
    expect(reset.snapshot.confirmedDraft?.prompt).toBe("after reset");
  });

  test("initialize rejects stale loads and accepts a fresh higher revision", async () => {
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
    const token = value.captureRefreshToken();
    value.editDraft({ ...initial, prompt: "user typing" });
    await value.flush();

    expect(value.initialize(draft(9, "late load"), token)).toBe(false);
    expect(value.snapshot.confirmedDraft?.revision).toBe(2);
    expect(value.snapshot.confirmedDraft?.prompt).toBe("user typing");

    expect(value.initialize(draft(0, "older load"))).toBe(false);
    expect(value.snapshot.confirmedDraft?.prompt).toBe("user typing");

    expect(value.initialize(draft(5, "fresh load"), value.captureRefreshToken())).toBe(true);
    expect(value.snapshot.confirmedDraft?.prompt).toBe("fresh load");
  });

  test("retries an idle stale refresh once before converging", () => {
    const initial = draft(5, "latest");
    const value = controller(
      async () => initial,
      async (_nodeID, request) => request,
    );
    value.initialize(initial);
    const token = value.captureRefreshToken();
    const refreshEpoch = value.snapshot.refreshEpoch;

    expect(value.syncFromServer(draft(4, "stale"), token)).toBe(false);
    value.scheduleRefreshRetry(token);
    expect(value.snapshot.refreshEpoch).toBe(refreshEpoch + 1);

    expect(value.syncFromServer(draft(4, "stale"), token)).toBe(false);
    value.scheduleRefreshRetry(token);
    expect(value.snapshot.refreshEpoch).toBe(refreshEpoch + 1);
  });
});
