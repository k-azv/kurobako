import { describe, expect, test } from "bun:test";
import type { NodeDraft } from "@/mygo";
import { draft, nodeReference, independentReference, controller } from "./nodeDraftControllerFixtures";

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
});

describe("NodeDraftController draft undo", () => {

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
});

describe("NodeDraftController draft undo", () => {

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
});

describe("NodeDraftController draft undo", () => {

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
});

describe("NodeDraftController draft undo", () => {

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
});
