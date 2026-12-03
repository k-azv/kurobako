import { describe, expect, test } from "bun:test";
import { createLibraryActions } from "@/features/library/libraryPanelActions";
import type { ApplyPromptOutcome } from "@/features/library/libraryTypes";
import type { SavedPrompt } from "@/mygo";

function prompt(): SavedPrompt {
  return {
    id: "prompt",
    scope: "project-library",
    project_id: "project",
    folder_id: "",
    name: "镜头配置",
    node_kind: "video",
    provider_id: "provider",
    model_id: "model",
    input_mode: "reference",
    prompt: "提示词",
    params_json: "{}",
    attachments: [],
    created_at: 0,
    updated_at: 0,
  };
}

function createActions(outcome: ApplyPromptOutcome) {
  const calls = {
    applying: [] as string[],
    openChanges: [] as boolean[],
    errors: [] as string[],
  };
  const actions = createLibraryActions({
    selectedFolderID: "",
    folderByID: new Map(),
    folderFilter: "",
    setFolderFilter: () => {},
    setSelection: () => {},
    setInlineEdit: () => {},
    setCreatingFolderParent: () => {},
    creatingFolderParent: null,
    scope: "project-library",
    projectID: "project",
    setError: (value) => {
      const message = typeof value === "function" ? value("") : value;
      if (message) calls.errors.push(message);
    },
    refreshLibrary: async () => {},
    setDeleting: () => {},
    snapshot: { folders: [], asset_items: [], prompts: [] },
    selection: null,
    clipboard: null,
    setClipboard: () => {},
    setChoosingMedia: () => {},
    setPasting: () => {},
    moveItem: async () => {},
    onAddLibraryItem: undefined,
    setAddingItemID: () => {},
    requestOpenChange: (open) => calls.openChanges.push(open),
    onAddProjectAsset: undefined,
    responseVersion: { current: 0 },
    beginProjectAssetOperation: () => () => {},
    openRef: { current: true },
    setApplyingPrompt: (value) => {
      const promptID = typeof value === "function" ? value("") : value;
      if (promptID) calls.applying.push(promptID);
    },
    onApplyPrompt: async () => outcome,
    moveTarget: null,
    setMovingBusy: () => {},
    setMoveError: () => {},
    moveFolder: async () => {},
    setMoveTarget: () => {},
    pendingDelete: null,
    setPendingDelete: () => {},
    usageRef: { current: null },
    setUsage: () => {},
    setUsageError: () => {},
    refreshAssets: async () => {},
    closeUsage: () => {},
  } as Parameters<typeof createLibraryActions>[0]);
  return { actions, calls };
}

describe("saved prompt overwrite cancellation", () => {
  test("keeps the library open when the preview is cancelled", async () => {
    const { actions, calls } = createActions("cancelled");

    await expect(actions.applyPrompt(prompt(), "node")).resolves.toBe("cancelled");

    expect(calls.openChanges).toEqual([]);
    expect(calls.errors).toEqual([]);
    expect(calls.applying).toEqual(["prompt"]);
  });

  test("closes the library only after the prompt is written", async () => {
    const { actions, calls } = createActions("applied");

    await expect(actions.applyPrompt(prompt(), "node")).resolves.toBe("applied");

    expect(calls.openChanges).toEqual([false]);
    expect(calls.errors).toEqual([]);
    expect(calls.applying).toEqual(["prompt"]);
  });
});
