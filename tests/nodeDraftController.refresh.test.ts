import { describe, expect, test } from "bun:test";
import { draft, controller } from "./nodeDraftControllerFixtures";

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
