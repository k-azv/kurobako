import type {
  BatchExportAssetCandidate,
  BatchExportCandidates,
  BatchExportCanvasNodeCandidate,
  Project,
} from "@/mygo";
import { makeProject } from "./factories";

export const batchExportTestProject: Project = makeProject({
  id: "proj-export",
  name: "批量导出测试",
});

const EXTENSION_BY_KIND: Readonly<Record<string, string>> = {
  text: ".md",
  video: ".mp4",
  audio: ".wav",
  image: ".png",
};

const MIME_BY_KIND: Readonly<Record<string, string>> = {
  text: "text/markdown",
  video: "video/mp4",
  audio: "audio/wav",
  image: "image/png",
};

export function makeBatchExportCanvasCandidate(
  overrides: Partial<BatchExportCanvasNodeCandidate> & { node_id: string },
): BatchExportCanvasNodeCandidate {
  const kind = overrides.kind ?? "image";
  const assetID = overrides.asset_id ?? `asset-${overrides.node_id}`;
  const blobID = overrides.blob_id ?? `blob-${overrides.node_id}`;
  const name = overrides.name ?? overrides.node_id;
  const extension = EXTENSION_BY_KIND[kind] ?? ".png";
  return {
    name,
    kind,
    x: 0,
    y: 0,
    width: 224,
    height: 126,
    z_index: 1,
    asset_id: assetID,
    blob_id: blobID,
    text_hash: kind === "text" ? `hash-${overrides.node_id}` : "",
    text_preview: kind === "text" ? "第一行分镜剧本" : "",
    extension,
    suggested_file_name: `${name}${extension}`,
    dedup_key: kind === "text" ? `text:${assetID}` : `blob:${blobID}`,
    has_metadata: false,
    version_number: 0,
    version_count: 1,
    media_url: kind === "text" ? "" : `http://local/${overrides.node_id}${extension}`,
    mime_type: MIME_BY_KIND[kind] ?? "image/png",
    size_bytes: 2048,
    width_px: kind === "text" || kind === "audio" ? 0 : 1280,
    height_px: kind === "text" || kind === "audio" ? 0 : 720,
    duration_ms: kind === "video" || kind === "audio" ? 5000 : 0,
    fps: kind === "video" ? 24 : 0,
    ...overrides,
  };
}

export function makeBatchExportAssetCandidate(
  overrides: Partial<BatchExportAssetCandidate> & { asset_id: string },
): BatchExportAssetCandidate {
  const kind = overrides.kind ?? "image";
  const extension = EXTENSION_BY_KIND[kind] ?? ".png";
  const name = overrides.name ?? `${overrides.asset_id}${extension}`;
  return {
    name,
    kind,
    blob_id: `blob-${overrides.asset_id}`,
    extension,
    suggested_file_name: name,
    dedup_key: `blob:${overrides.blob_id ?? overrides.asset_id}`,
    has_metadata: false,
    version_number: 0,
    created_at: 1,
    media_url: `http://local/${overrides.asset_id}${extension}`,
    mime_type: MIME_BY_KIND[kind] ?? "image/png",
    size_bytes: 1024,
    width_px: kind === "audio" ? 0 : 1280,
    height_px: kind === "audio" ? 0 : 720,
    duration_ms: kind === "image" ? 0 : 4000,
    fps: kind === "video" ? 24 : 0,
    ...overrides,
  };
}

export function makeDefaultBatchExportCandidates(): BatchExportCandidates {
  return {
    project_id: batchExportTestProject.id,
    canvas_nodes: [
      makeBatchExportCanvasCandidate({
        node_id: "node-img-dup-b",
        name: "重复图 B",
        kind: "image",
        x: 400,
        y: 240,
        asset_id: "asset-dup-b",
        blob_id: "blob-shared",
        dedup_key: "blob:shared",
        has_metadata: true,
      }),
      makeBatchExportCanvasCandidate({
        node_id: "node-video-gen",
        name: "主镜头",
        kind: "video",
        x: 60,
        y: 20,
        asset_id: "asset-video",
        blob_id: "blob-video",
        dedup_key: "blob:video",
        has_metadata: true,
        version_number: 2,
        version_count: 3,
      }),
      makeBatchExportCanvasCandidate({
        node_id: "node-img-upload",
        name: "参考图",
        kind: "image",
        x: 400,
        y: 20,
        asset_id: "asset-upload",
        blob_id: "blob-upload",
        dedup_key: "blob:upload",
        has_metadata: false,
      }),
      makeBatchExportCanvasCandidate({
        node_id: "node-img-dup-a",
        name: "重复图 A",
        kind: "image",
        x: 60,
        y: 240,
        asset_id: "asset-dup-a",
        blob_id: "blob-shared",
        dedup_key: "blob:shared",
        has_metadata: true,
      }),
      makeBatchExportCanvasCandidate({
        node_id: "node-text",
        name: "分镜剧本",
        kind: "text",
        x: 700,
        y: 240,
        asset_id: "asset-text",
        blob_id: "",
        dedup_key: "text:asset-text",
        text_hash: "hash-text-v1",
        text_preview: "场次 1：雨夜天台",
        has_metadata: false,
      }),
    ],
    project_assets: [],
  };
}
