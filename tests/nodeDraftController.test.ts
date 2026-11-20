import { describe, expect, test } from "bun:test";
import type { NodeDraft } from "../src/mygo";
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

    await enteredServer;
    value.editDraft({ ...initial, prompt: "typed during server apply" });

    finishServer({
      ...initial,
      revision: 2,
      expected_revision: 2,
      prompt: "applied recipe",
    });
    await applying;
    await value.flush();

    expect(savedPrompts).toEqual([
      { revision: 2, prompt: "typed during server apply" },
    ]);
    expect(value.snapshot.confirmedDraft?.prompt).toBe(
      "typed during server apply",
    );
    expect(value.snapshot.confirmedDraft?.revision).toBe(3);
  });
});
