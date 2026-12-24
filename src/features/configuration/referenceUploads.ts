import { api, uploadPendingMedia, type Asset, type NodeConfig } from "@/api/client";
import { enqueueEntityWrite, flushEntityWriter } from "@/api/useEntityWriter";
import { activeMessages } from "@/lib/i18n";
import { mediaKindFromFile, mediaKindFromPath } from "@/lib/mediaAssets";
import { renderReferenceAdmissionReason } from "@/lib/validationMessages";
import { referenceKindRejection } from "./configFormHelpers";

const REFERENCE_ADMISSION_ERROR_NAME = "ReferenceAdmissionRejectionError";

function createReferenceAdmissionRejectionError(message: string): Error {
  const error = new Error(message);
  error.name = REFERENCE_ADMISSION_ERROR_NAME;
  return error;
}

export function isReferenceAdmissionRejectionError(error: unknown): boolean {
  return error instanceof Error && error.name === REFERENCE_ADMISSION_ERROR_NAME;
}

export interface ReferenceUploadContext {
  projectID: string;
  nodeID: string;
  config: NodeConfig;
  sourceTypes: Record<string, string>;
  reservedKinds?: Record<string, number>;
  getReservedKinds?: () => Record<string, number>;
  isStillWritable: () => boolean;
}

async function assertReferenceAdmission(
  context: ReferenceUploadContext,
  kind: string,
): Promise<void> {
  const reservedKinds = context.getReservedKinds?.() ?? context.reservedKinds ?? {};
  const localRejection = referenceKindRejection(
    context.config.reference_admission,
    kind,
    reservedKinds,
  );
  if (localRejection) {
    throw createReferenceAdmissionRejectionError(localRejection);
  }
  const assessment = await api.nodes.assessConfigReferenceAdmission(context.nodeID, {
    config: context.config,
    source_types: context.sourceTypes,
    kind,
    ...(Object.keys(reservedKinds).length > 0 ? { reserved_pending_kinds: reservedKinds } : {}),
  });
  if (!assessment.allowed) {
    throw createReferenceAdmissionRejectionError(renderReferenceAdmissionReason(assessment));
  }
}

async function attachUploadedReference(
  context: ReferenceUploadContext,
  uploaded: Asset,
): Promise<NodeConfig | undefined> {
  let deleted = false;
  const cleanup = async () => {
    if (deleted) return;
    deleted = true;
    await api.assets.deleteAsset(uploaded.id).catch(() => {});
  };
  try {
    await flushEntityWriter(context.nodeID);
    return await enqueueEntityWrite(context.nodeID, async () => {
      if (!context.isStillWritable()) {
        await cleanup();
        return undefined;
      }
      const latest = await api.nodes.getNodeConfig(context.nodeID);
      if (!context.isStillWritable()) {
        await cleanup();
        return undefined;
      }
      const planned = await api.nodes.planNodeConfigEdit(context.nodeID, {
        operation: "add_independent_asset",
        config: latest,
        source_types: context.sourceTypes,
        asset_id: uploaded.id,
        kind: uploaded.kind,
      });
      if (!context.isStillWritable()) {
        await cleanup();
        return undefined;
      }
      return api.nodes.updateNodeConfig(context.nodeID, {
        expected_revision: latest.revision,
        references: planned.references,
      });
    });
  } catch (cause) {
    await cleanup();
    throw cause;
  }
}

export async function uploadReferenceBrowserFile(
  context: ReferenceUploadContext,
  file: File,
): Promise<NodeConfig | undefined> {
  if (!context.isStillWritable()) return undefined;
  const kind = mediaKindFromFile(file);
  if (!kind) {
    throw new Error(activeMessages().panelUnrecognizedMediaType());
  }
  await assertReferenceAdmission(context, kind);
  if (!context.isStillWritable()) return undefined;

  const pending = await api.assets.beginPendingUpload(context.projectID, kind, file.name);
  if (!context.isStillWritable()) {
    await api.assets.failPendingUpload(pending.id).catch(() => {});
    return undefined;
  }
  let ready: Asset;
  try {
    ready = await uploadPendingMedia(pending.id, file);
  } catch (cause) {
    // 若连接在后端提交 ready 后、客户端读完 JSON 前断开，优先查询终态继续绑定，避免误判失败并残留孤立素材
    const recovered = await api.assets.getAsset(pending.id).catch(() => null);
    const isRecoveredReady =
      recovered !== null &&
      (recovered.status === "ready" ||
        (recovered.status === undefined && Boolean(recovered.blob_id)));
    if (isRecoveredReady) {
      ready = recovered;
    } else {
      await api.assets.failPendingUpload(pending.id).catch(() => {});
      throw cause;
    }
  }

  if (!context.isStillWritable()) {
    await api.assets.deleteAsset(ready.id).catch(() => {});
    return undefined;
  }

  return attachUploadedReference(context, ready);
}

export async function importReferenceLocalPath(
  context: ReferenceUploadContext,
  path: string,
): Promise<NodeConfig | undefined> {
  if (!context.isStillWritable()) return undefined;
  const guessedKind = mediaKindFromPath(path);
  if (guessedKind) {
    await assertReferenceAdmission(context, guessedKind);
    if (!context.isStillWritable()) return undefined;
  } else if (context.config.reference_admission?.ready !== true) {
    throw createReferenceAdmissionRejectionError(
      renderReferenceAdmissionReason({ reason_code: "not_loaded" }),
    );
  }
  const imported = await api.assets.importMediaFile(context.projectID, path);
  if (!context.isStillWritable()) {
    await api.assets.deleteAsset(imported.id).catch(() => {});
    return undefined;
  }
  if (!guessedKind || imported.kind !== guessedKind) {
    try {
      await assertReferenceAdmission(context, imported.kind);
    } catch (cause) {
      await api.assets.deleteAsset(imported.id).catch(() => {});
      throw cause;
    }
    if (!context.isStillWritable()) {
      await api.assets.deleteAsset(imported.id).catch(() => {});
      return undefined;
    }
  }
  return attachUploadedReference(context, imported);
}
