import { describe, expect, test } from "bun:test";
import { useRef, useState } from "react";
import { useConfigurationUploads } from "@/features/configuration/configurationUploads";
import type { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { click, render, waitFor } from "./helpers/dom";
import { createDraftHarness } from "./helpers/draftController";
import { registerCleanup } from "./setup";

const REJECTION = "该输入模式最多支持 1 个图片参考";

function UploadHarness({ controller }: { controller: NodeDraftController }) {
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const readOnlyRef = useRef(false);
  const nodeDeleted = useRef(false);
  const sessionID = useRef(1);
  const { addBrowserFile } = useConfigurationUploads({
    sourceTypes: {},
    controller,
    nodeID: controller.nodeID,
    readOnlyRef,
    referenceError: () => "",
    nodeDeleted,
    projectID: "project",
    setError,
    setNotice,
    sessionID,
    isCurrentSession: () => true,
  });
  return (
    <div>
      <button
        type="button"
        onClick={() =>
          void addBrowserFile(new File(["x"], "reference.png", { type: "image/png" }))
        }
      >
        上传
      </button>
      <span data-testid="error">{error}</span>
      <span data-testid="notice">{notice}</span>
    </div>
  );
}

describe("configuration uploads", () => {
  test("surfaces an admission rejection as a neutral notice", async () => {
    const hd = createDraftHarness({ nodeID: "node-admission" });
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method === "Nodes.AssessDraftReferenceAdmission") {
          return { allowed: false, reason: REJECTION };
        }
        throw new Error(`Unexpected call: ${method}`);
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      hd.controller.dispose();
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const view = await render(<UploadHarness controller={hd.controller} />);
    await click(view.container.querySelector("button")!);
    await waitFor(() => view.byTestID("notice").textContent === REJECTION, "admission notice");
    expect(view.byTestID("error").textContent).toBe("");
    expect(hd.controller.reservedKinds()).toEqual({});
  });
});
