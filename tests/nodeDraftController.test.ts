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
) {
  return new NodeDraftController("node", {
    load,
    save,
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
