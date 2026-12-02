import type { Asset, NodeDraft, ReferenceSlot } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";

export function draft(revision: number, prompt: string): NodeDraft {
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

export function nodeReference(sourceNodeID: string, assetID: string): ReferenceSlot {
  return {
    kind: "node_reference",
    source_node_id: sourceNodeID,
    asset_id: assetID,
    role: "reference",
  };
}

export function independentReference(assetID: string, role = "reference"): ReferenceSlot {
  return {
    kind: "independent_asset",
    source_node_id: "",
    asset_id: assetID,
    role,
  };
}

export function controller(
  load: (nodeID: string) => Promise<NodeDraft>,
  save: (nodeID: string, value: NodeDraft) => Promise<NodeDraft>,
  refreshView: (nodeID: string, value: NodeDraft) => Promise<NodeDraft> = async (_nodeID, value) =>
    value,
): NodeDraftController {
  return new NodeDraftController("node", {
    load,
    save,
    refreshView,
    deleteAsset: async () => {},
    onChange: () => {},
    isLive: () => true,
  });
}

export function waitForController(value: NodeDraftController, predicate: () => boolean): Promise<void> {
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

export function uploadedAsset(id: string): Asset {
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
