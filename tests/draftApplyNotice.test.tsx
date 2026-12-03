import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { DraftApplyNotice } from "@/features/configuration/DraftApplyNotice";
import type { NodeDraftController } from "@/features/configuration/nodeDraftController";

let DraftApplyNoticeComponent: typeof DraftApplyNotice;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ DraftApplyNotice: DraftApplyNoticeComponent } = await import(
    "@/features/configuration/DraftApplyNotice"
  ));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

describe("DraftApplyNotice", () => {
  test("disappears when a later draft edit invalidates the application receipt", async () => {
    const { NodeDraftController } = await import("@/features/configuration/nodeDraftController");
    const initial = draft(1);
    let current = initial;
    const controller = new NodeDraftController("node", {
      load: async () => current,
      save: async (_nodeID, request) => {
        current = {
          ...structuredClone(request),
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return structuredClone(current);
      },
      refreshView: async (_nodeID, draft) => draft,
      deleteAsset: async () => {},
      onChange: () => {},
      isLive: () => true,
    });
    controller.initialize(initial);
    await controller.applyVersionConfig(
      async (expectedRevision, baseDraft) => ({
        draft: {
          ...baseDraft,
          revision: expectedRevision + 1,
          expected_revision: expectedRevision + 1,
          prompt: "应用后",
        },
        notice: "已应用",
      }),
      { coupledToken: "receipt", expectedRevision: 1 },
    );

    const { createRoot } = await import("react-dom/client");
    const container = document.body.appendChild(document.createElement("div"));
    let root: Root | undefined = createRoot(container);
    await renderNotice(root, controller);
    expect(document.querySelector('[data-testid="draft-apply-notice"]')).not.toBeNull();

    await act(async () => {
      const live = controller.effectiveDraft()!;
      controller.editDraft({ ...structuredClone(live), prompt: "后续编辑" });
    });
    expect(document.querySelector('[data-testid="draft-apply-notice"]')).toBeNull();

    await act(async () => root?.unmount());
    root = undefined;
    container.remove();
  });
});

async function renderNotice(root: Root, controller: NodeDraftController) {
  await act(async () => {
    root.render(
      <DraftApplyNoticeComponent
        controller={controller}
        receipt={{ nodeID: "node", token: "receipt", label: "已应用提示词" }}
        onUndo={() => {}}
        onDismiss={() => {}}
      />,
    );
  });
}

function draft(revision: number) {
  return {
    revision,
    expected_revision: revision,
    provider_id: "provider",
    provider_name: "服务商",
    provider_available: true,
    model_id: "model",
    model_available: true,
    input_mode: "generate",
    prompt: "原草稿",
    params: {},
    param_stash: {},
    references: [],
    errors: [],
    warnings: [],
  };
}
