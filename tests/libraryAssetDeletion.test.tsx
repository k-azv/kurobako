import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useRef, useState, useSyncExternalStore } from "react";
import type { Root } from "react-dom/client";
import type { Asset, AssetUsage, DeleteAssetResult, MediaPreview } from "@/mygo";
import type { UsageReport } from "@/features/library/libraryTypes";

beforeAll(() => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  document.body.replaceChildren();
});

const asset: Asset = {
  id: "asset-reference",
  project_id: "project",
  kind: "image",
  blob_id: "blob-reference",
  text_body: "",
  name: "参考图",
  mime_type: "image/png",
  relative_path: "images/reference.png",
  size_bytes: 128,
  duration_ms: 0,
  fps: 0,
  width: 320,
  height: 180,
  media_url: "",
  has_metadata: false,
};

function usageResult(outputID: string, scopeExpanded = false): DeleteAssetResult {
  return {
    deleted: false,
    blocked_tier: 2,
    scope_expanded: scopeExpanded,
    usages: [
      {
        tier: 2,
        kind: "asset_metadata",
        node_id: "",
        location: "metadata_input:0:reference",
        output_asset_id: outputID,
        output_name: `成果 ${outputID}`,
      },
    ],
  };
}

function deletedResult(): DeleteAssetResult {
  return { deleted: true, blocked_tier: 0, scope_expanded: false, usages: [] };
}

function tierOneUsage(nodeID: string): AssetUsage {
  return {
    tier: 1,
    kind: "node_content",
    node_id: nodeID,
    location: "node_content",
    output_asset_id: "",
    output_name: "",
  };
}

function tierOneUsageReport(...entries: AssetUsage[]): UsageReport {
  return {
    asset,
    tier: 1,
    scopeExpanded: false,
    expectedAffectedOutputIDs: [],
    usages: entries,
  };
}

function thumbnailMedia(name: string): MediaPreview {
  return {
    duration_ms: 0,
    fps: 0,
    name,
    mime_type: "image/png",
    media_url: "http://127.0.0.1:41000/media/scene.png",
    size_bytes: 2048,
    width: 640,
    height: 360,
    has_metadata: false,
  };
}

async function renderTierOneUsage(
  report: UsageReport,
  nodeProjection: ReadonlyMap<
    string,
    { name: string; kind: "text" | "image" | "video" | "audio"; media: MediaPreview | null }
  >,
  onLocateNode = mock(() => {}),
): Promise<{ root: Root; container: HTMLDivElement; onLocateNode: ReturnType<typeof mock> }> {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { AssetUsageDialog } = await import("@/features/library/AssetUsageDialog");
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <AssetUsageDialog
        usage={report}
        nodeProjection={nodeProjection}
        onLocateNode={onLocateNode}
        error=""
        deleting=""
        onClose={() => {}}
        onConfirmDetach={() => {}}
      />,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return { root, container, onLocateNode };
}

async function renderDeletionHarness(
  call: (method: string, ...args: unknown[]) => Promise<unknown>,
): Promise<{ refreshAssets: ReturnType<typeof mock>; cleanup: () => Promise<void> }> {
  const globals = Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    mygo: { call, on: () => () => {} },
  });
  const refreshAssets = mock(async () => {});
  const { createRoot } = await import("react-dom/client");
  const { AssetUsageDialog } = await import("@/features/library/AssetUsageDialog");
  const { createLibraryAssetUsageActions, useAssetUsageReport } =
    await import("@/features/library/libraryAssetDeletion");
  const { ProjectAssetOperationGate } = await import("@/features/library/projectAssetOperations");

  let root: Root | undefined;
  function Harness() {
    const session = useAssetUsageReport();
    const version = useRef(0);
    const openRef = useRef(true);
    const gate = useRef<InstanceType<typeof ProjectAssetOperationGate> | null>(null);
    if (!gate.current) gate.current = new ProjectAssetOperationGate();
    const operationSnapshot = useSyncExternalStore(
      gate.current.subscribe,
      gate.current.getSnapshot,
      gate.current.getSnapshot,
    );
    const [globalError, setGlobalError] = useState("");
    const actions = createLibraryAssetUsageActions({
      responseVersion: version,
      openRef,
      usageRef: session.usageRef,
      setUsage: session.setUsage,
      setUsageError: session.setUsageError,
      beginProjectAssetOperation: (assetID, operation) =>
        gate.current?.begin(assetID, operation) ?? null,
      setError: setGlobalError,
      refreshAssets,
      closeUsage: session.closeUsage,
    });

    return (
      <>
        <button
          type="button"
          data-testid="request-delete"
          onClick={() => void actions.requestDeleteAsset(asset)}
        >
          请求删除
        </button>
        <output data-testid="global-error">{globalError}</output>
        <output data-testid="operation-snapshot">{JSON.stringify(operationSnapshot)}</output>
        <AssetUsageDialog
          usage={session.usage}
          nodeProjection={new Map()}
          onLocateNode={() => {}}
          error={session.usageError}
          deleting={
            session.usage && operationSnapshot[session.usage.asset.id] === "delete"
              ? session.usage.asset.id
              : ""
          }
          onClose={session.closeUsage}
          onConfirmDetach={() => void actions.confirmDetach()}
        />
      </>
    );
  }

  try {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root?.render(<Harness />));
    return {
      refreshAssets,
      cleanup: async () => {
        await act(async () => root?.unmount());
        Reflect.deleteProperty(globals, "mygo");
        Reflect.deleteProperty(globals, "IS_REACT_ACT_ENVIRONMENT");
      },
    };
  } catch (cause) {
    await act(async () => root?.unmount());
    Reflect.deleteProperty(globals, "mygo");
    Reflect.deleteProperty(globals, "IS_REACT_ACT_ENVIRONMENT");
    throw cause;
  }
}

async function click(testID: string): Promise<void> {
  await act(async () => {
    const button = document.querySelector<HTMLButtonElement>(`[data-testid="${testID}"]`);
    expect(button).not.toBeNull();
    button!.click();
  });
}

test("shows a tier-2 deletion failure in the confirmation and retries with the retained list", async () => {
  let confirmAttempts = 0;
  const calls: unknown[][] = [];
  const harness = await renderDeletionHarness(async (method, ...args) => {
    calls.push([method, ...args]);
    if (method !== "Assets.DeleteProjectAsset") throw new Error(`unexpected call ${method}`);
    if (args[2] !== true) return usageResult("output-1");
    confirmAttempts += 1;
    if (confirmAttempts === 1) throw new Error("library: disk is full");
    return deletedResult();
  });

  try {
    await click("request-delete");
    const dialog = document.querySelector<HTMLElement>('[data-testid="asset-usage-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("成果 output-1");

    await click("confirm-detach-delete");
    expect(
      document.querySelector('[data-testid="asset-usage-dialog"] [role="alert"]')?.textContent,
    ).toBe("disk is full");
    expect(document.querySelector('[data-testid="asset-usage-output-output-1"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="global-error"]')?.textContent).toBe("");
    expect(document.querySelector('[data-testid="operation-snapshot"]')?.textContent).toBe("{}");

    await click("confirm-detach-delete");
    expect(document.querySelector('[data-testid="asset-usage-dialog"]')).toBeNull();
    expect(harness.refreshAssets).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      ["Assets.DeleteProjectAsset", asset.id, [], false],
      ["Assets.DeleteProjectAsset", asset.id, ["output-1"], true],
      ["Assets.DeleteProjectAsset", asset.id, ["output-1"], true],
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("clears a failed deletion message when the confirmation is cancelled", async () => {
  let requestCount = 0;
  const harness = await renderDeletionHarness(async (method, ...args) => {
    if (method !== "Assets.DeleteProjectAsset") throw new Error(`unexpected call ${method}`);
    if (args[2] === true) throw new Error("library: disk is full");
    requestCount += 1;
    return usageResult(requestCount === 1 ? "output-failed" : "output-next");
  });

  try {
    await click("request-delete");
    await click("confirm-detach-delete");
    expect(
      document.querySelector('[data-testid="asset-usage-dialog"] [role="alert"]'),
    ).not.toBeNull();

    await click("cancel-detach-delete");
    expect(document.querySelector('[data-testid="asset-usage-dialog"]')).toBeNull();

    await click("request-delete");
    expect(document.querySelector('[data-testid="asset-usage-dialog"] [role="alert"]')).toBeNull();
    expect(document.querySelector('[data-testid="asset-usage-output-output-next"]')).not.toBeNull();
  } finally {
    await harness.cleanup();
  }
});

test("keeps the deletion lock while dismissed and ignores a late failure from that session", async () => {
  const pending = Promise.withResolvers<DeleteAssetResult>();
  let requestCount = 0;
  const harness = await renderDeletionHarness(async (method) => {
    if (method !== "Assets.DeleteProjectAsset") throw new Error(`unexpected call ${method}`);
    requestCount += 1;
    if (requestCount === 1) return usageResult("output-late");
    return pending.promise;
  });

  try {
    await click("request-delete");
    await click("confirm-detach-delete");
    expect(document.querySelector('[data-testid="operation-snapshot"]')?.textContent).toBe(
      `{"${asset.id}":"delete"}`,
    );

    await act(async () => {
      document
        .querySelector('[data-testid="asset-usage-dialog"]')!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[data-testid="asset-usage-dialog"]')).toBeNull();
    expect(document.querySelector('[data-testid="operation-snapshot"]')?.textContent).toBe(
      `{"${asset.id}":"delete"}`,
    );

    await act(async () => {
      pending.reject(new Error("library: disk is full"));
      await pending.promise.catch(() => {});
    });
    expect(document.querySelector('[data-testid="operation-snapshot"]')?.textContent).toBe("{}");
    expect(document.querySelector('[data-testid="global-error"]')?.textContent).toBe("");
    expect(document.querySelector('[data-testid="asset-usage-dialog"]')).toBeNull();
  } finally {
    await harness.cleanup();
  }
});

test("replaces an expanded usage report and clears the previous failure", async () => {
  let confirmAttempts = 0;
  const calls: unknown[][] = [];
  const harness = await renderDeletionHarness(async (method, ...args) => {
    calls.push([method, ...args]);
    if (method !== "Assets.DeleteProjectAsset") throw new Error(`unexpected call ${method}`);
    if (args[2] !== true) return usageResult("output-before");
    confirmAttempts += 1;
    if (confirmAttempts === 1) throw new Error("library: disk is full");
    if (confirmAttempts === 2) return usageResult("output-expanded", true);
    return deletedResult();
  });

  try {
    await click("request-delete");
    await click("confirm-detach-delete");
    expect(
      document.querySelector('[data-testid="asset-usage-dialog"] [role="alert"]'),
    ).not.toBeNull();

    await click("confirm-detach-delete");
    expect(document.querySelector('[data-testid="asset-usage-dialog"] [role="alert"]')).toBeNull();
    expect(document.querySelector('[data-testid="asset-usage-output-output-before"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="asset-usage-output-output-expanded"]'),
    ).not.toBeNull();
    expect(harness.refreshAssets).toHaveBeenCalledTimes(1);

    await click("confirm-detach-delete");
    expect(document.querySelector('[data-testid="asset-usage-dialog"]')).toBeNull();
    expect(harness.refreshAssets).toHaveBeenCalledTimes(2);
    expect(calls.at(-1)).toEqual([
      "Assets.DeleteProjectAsset",
      asset.id,
      ["output-expanded"],
      true,
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("a locatable tier-1 usage is one full-row target with live node identity", async () => {
  const onLocateNode = mock(() => {});
  const rendered = await renderTierOneUsage(
    tierOneUsageReport(tierOneUsage("node-scene")),
    new Map([
      [
        "node-scene",
        {
          name: "镜头 02 · 转场推镜",
          kind: "image" as const,
          media: thumbnailMedia("镜头 02.png"),
        },
      ],
    ]),
    onLocateNode,
  );
  try {
    const row = document.querySelector<HTMLButtonElement>(
      '[data-testid="asset-usage-node-scene"]',
    );
    expect(row).not.toBeNull();
    expect(row?.tagName).toBe("BUTTON");
    expect(row?.textContent).toContain("镜头 02 · 转场推镜");
    expect(row?.textContent).toContain("当前节点内容 · 图片节点");
    expect(row?.textContent).not.toContain("画布位置");
    expect(row?.querySelector(".asset-usage-thumbnail img")?.getAttribute("src")).toBe(
      "http://127.0.0.1:41000/media/scene.png",
    );
    expect(row?.querySelector(".asset-usage-locate-icon")).not.toBeNull();
    expect(row?.getAttribute("title")).toBe("定位到画布节点");
    expect(row?.getAttribute("aria-label")).toContain("镜头 02 · 转场推镜");

    await act(async () => row!.click());
    expect(onLocateNode).toHaveBeenCalledWith("node-scene");
  } finally {
    await act(async () => rendered.root.unmount());
    rendered.container.remove();
  }
});

test("a tier-1 usage whose node left the canvas stays readable without a locate action", async () => {
  const rendered = await renderTierOneUsage(
    tierOneUsageReport(tierOneUsage("node-missing")),
    new Map(),
  );
  try {
    const row = document.querySelector<HTMLElement>('[data-testid="asset-usage-node-missing"]');
    expect(row).not.toBeNull();
    expect(row?.tagName).not.toBe("BUTTON");
    expect(row?.textContent).toContain("当前节点内容");
    expect(row?.textContent).toContain("该节点已不在当前画布");
    expect(row?.querySelector(".asset-usage-locate-icon")).toBeNull();
  } finally {
    await act(async () => rendered.root.unmount());
    rendered.container.remove();
  }
});
