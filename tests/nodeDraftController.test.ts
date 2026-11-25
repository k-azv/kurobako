import { describe, expect, test } from "bun:test";
import type { Asset, NodeDraft, ReferenceSlot } from "../src/mygo";
import { NodeDraftController } from "../src/nodeDraftController";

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

function nodeReference(
  sourceNodeID: string,
  assetID: string,
): ReferenceSlot {
  return {
    kind: "node_reference",
    source_node_id: sourceNodeID,
    asset_id: assetID,
    role: "reference",
  };
}

function independentReference(
  assetID: string,
  role = "reference",
): ReferenceSlot {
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
  refreshView: (
    nodeID: string,
    value: NodeDraft,
  ) => Promise<NodeDraft> = async (_nodeID, value) => value,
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

function waitForController(
  value: NodeDraftController,
  predicate: () => boolean,
) {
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
    let executed:
      | { expectedRevision: number; basePrompt: string }
      | undefined;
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

    const applied = await value.applyServerDraft(
      async (expectedRevision, baseDraft) => {
        executed = { expectedRevision, basePrompt: baseDraft.prompt };
        return {
          ...baseDraft,
          revision: expectedRevision + 1,
          expected_revision: expectedRevision + 1,
          prompt: "server result",
        };
      },
    );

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
    const flushedRevision = value.flush().then(
      () => value.snapshot.confirmedDraft?.revision,
    );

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

    expect(savedPrompts).toEqual([
      { revision: 2, prompt: "typed during server apply" },
    ]);
    expect(value.snapshot.confirmedDraft?.prompt).toBe(
      "typed during server apply",
    );
    expect(value.snapshot.confirmedDraft?.revision).toBe(3);
    expect(value.snapshot.refreshEpoch).toBe(refreshBefore + 1);
    expect(refreshableRevisions).toEqual([3]);
  });

  test("resumes a deferred refresh after a failed server apply with no local edits", async () => {
    const initial = draft(1, "initial");
    const value = controller(async () => initial, async () => initial);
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
    const value = controller(async () => initial, () => localSave.promise);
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
    expect(value.snapshot.pendingDraft?.prompt).toBe(
      "后来编辑的提示词",
    );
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
    expect(value.snapshot.applyNotice).toBe(
      "已跳过 1 项已删除参考图",
    );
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

    await expect(
      value.tryUndoCoupledApply("version-1"),
    ).resolves.toEqual({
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

    await expect(
      value.tryUndoCoupledApply("coupled-1"),
    ).resolves.toEqual({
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

    await expect(
      value.tryUndoCoupledApply("coupled-1"),
    ).resolves.toEqual({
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

    await expect(
      value.tryUndoCoupledApply("in-flight"),
    ).resolves.toEqual({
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

    await expect(
      value.tryUndoCoupledApply("edited"),
    ).resolves.toEqual({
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
    await expect(
      value.tryUndoCoupledApply("first"),
    ).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(savedRequests).toHaveLength(0);
    expect(value.snapshot.pendingDraft?.prompt).toBe("第二次版本");

    await expect(
      value.tryUndoCoupledApply("second"),
    ).resolves.toEqual({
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
    await expect(
      value.tryUndoCoupledApply("second"),
    ).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    expect(savedRequests).toHaveLength(1);
    expect(savedRequests[0]!.expected_revision).toBe(3);
    expect(savedRequests[0]!.prompt).toBe("第一次版本");
    await expect(
      value.tryUndoCoupledApply("first"),
    ).resolves.toEqual({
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

    await expect(
      value.tryUndoCoupledApply("first"),
    ).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
    expect(savedRequests).toHaveLength(2);
    expect(value.snapshot.pendingDraft?.prompt).toBe(
      "撤销之间的独立编辑",
    );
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
    await expect(
      value.tryUndoCoupledApply("reset"),
    ).resolves.toEqual({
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
    await expect(
      value.tryUndoCoupledApply("conflicted"),
    ).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
  });

  test("leaves undo state unchanged when version application fails", async () => {
    const initial = draft(1, "初始提示词");
    const value = controller(async () => initial, async () => initial);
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
      await (action === "reset"
        ? value.reset(resetDraft)
        : value.discard());
      releaseRefresh.resolve();

      await expect(undoing).resolves.toEqual({ undone: false });
      expect(value.effectiveDraft()?.prompt).toBe(
        action === "reset" ? "重置提示词" : "初始提示词",
      );
      expect(value.effectiveDraft()?.params).toEqual(
        action === "reset"
          ? { duration: "7" }
          : { duration: "10" },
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
    await waitForController(
      value,
      () => Boolean(value.snapshot.failedSave),
    );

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
      references: [
        nodeReference("source-a", "old-a"),
        independentReference("old-image"),
      ],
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
        references: [
          nodeReference("source-a", "old-a"),
          independentReference("new-image"),
        ],
      },
      true,
      false,
    );
    await value.flush();

    const undoing = value.undoDockEdit();
    await refreshStarted.promise;
    value.editDraft({
      ...value.effectiveDraft()!,
      references: [
        nodeReference("source-a", "server-new-a"),
        independentReference("new-image"),
      ],
    }, true);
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

    expect(observed).toEqual([
      "first:初始提示词",
      "second:10",
    ]);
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
    await waitForController(
      value,
      () => Boolean(value.snapshot.failedSave),
    );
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
    const undoing = value
      .tryUndoCoupledApply("queued-edit")
      .then((result) => {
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
    await expect(
      value.enqueueDraftEdit(async (base) => base),
    ).resolves.toBeUndefined();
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
    await waitForController(
      value,
      () => value.snapshot.confirmedDraft?.revision === 9,
    );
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
    await waitForController(
      value,
      () => Boolean(value.snapshot.failedSave),
    );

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
          references: [
            ...base.references,
            independentReference(asset.id),
          ],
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
    expect(value.effectiveDraft()?.references).toEqual([
      independentReference(asset.id),
    ]);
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
        references: [
          ...base.references,
          independentReference(asset.id, "first_frame"),
        ],
      })),
    ).rejects.toThrow("节点已删除");

    expect(value.reservedKinds()).toEqual({});
    expect(deleted).toEqual([asset.id]);
    expect(saveCalls).toBe(0);
    expect(value.snapshot.canUndo).toBe(false);
    expect(value.snapshot.pendingDraft?.references).toEqual([]);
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
      references: [
        ...base.references,
        independentReference(asset.id, "first_frame"),
      ],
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

    await expect(value.flush()).rejects.toThrow(
      "检测到草稿版本冲突，已刷新为最新保存版本",
    );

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
});
