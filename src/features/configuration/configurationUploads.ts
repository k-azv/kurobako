import type { Dispatch, RefObject, SetStateAction } from "react";
import { useRef } from "react";
import { formatConfigurationError } from "./ConfigurationControls";
import { Assets, Nodes, type Asset } from "@/mygo";
import {
  mediaKindFromFile,
  mediaKindFromPath,
  uploadBrowserMedia,
} from "@/features/media/mediaAssets";
import type { NodeDraftController } from "./nodeDraftController";

interface CreateConfigurationUploadsOptions {
  snapshotSourceTypes: () => Record<string, string>;
  controller: NodeDraftController;
  nodeID: string;
  readOnlyRef: RefObject<boolean>;
  referenceError: (kind: string) => string;
  nodeDeleted: RefObject<boolean>;
  projectID: string;
  setError: Dispatch<SetStateAction<string>>;
  active: RefObject<boolean>;
}

export function createConfigurationUploads({
  snapshotSourceTypes,
  controller,
  nodeID,
  readOnlyRef,
  referenceError,
  nodeDeleted,
  projectID,
  setError,
  active,
}: CreateConfigurationUploadsOptions): {
  addLocalPathRef: RefObject<(path: string) => Promise<void>>;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
} {
  const authorizeUploadKind = (kind: string, token: string) => {
    const sourceTypes = snapshotSourceTypes();
    return controller.authorizeUpload(token, (base, reservedKinds) =>
      Nodes.assessDraftReferenceAdmission(nodeID, {
        draft: base,
        source_types: sourceTypes,
        kind,
        reserved_pending_kinds: reservedKinds,
      }),
    );
  };

  const finishUpload = async (token: string, uploaded: Asset) => {
    const sourceTypes = snapshotSourceTypes();
    await controller.commitUploadedAsset(token, uploaded, (base, reservedKinds) =>
      Nodes.planNodeDraftEdit(nodeID, {
        operation: "add_independent_asset",
        draft: base,
        source_types: sourceTypes,
        asset_id: uploaded.id,
        kind: uploaded.kind,
        reserved_pending_kinds: reservedKinds,
      }),
    );
  };

  // transfer 返回 undefined 表示复检后节点已删除或进入只读态，此时在导入前释放预留；
  // 归档完成但尚未移交控制器时，失败路径负责取消预留并删除已导入素材
  const runTrackedUpload = async (
    token: string | undefined,
    transfer: () => Promise<Asset | undefined>,
  ): Promise<void> => {
    let uploaded: Asset | undefined;
    let handedOff = false;
    try {
      uploaded = await transfer();
      if (!uploaded) {
        if (token) controller.cancelUpload(token);
        return;
      }
      if (!token) throw new Error("无法识别媒体类型");
      handedOff = true;
      await finishUpload(token, uploaded);
    } catch (cause) {
      if (!handedOff) {
        if (token) controller.cancelUpload(token);
        if (uploaded) {
          await Assets.deleteAsset(uploaded.id).catch(() => {});
        }
      }
      throw cause;
    }
  };

  const addLocalPath = async (path: string) => {
    if (readOnlyRef.current) return;
    const guessedKind = mediaKindFromPath(path);
    let token: string | undefined;
    if (guessedKind) {
      const rejection = referenceError(guessedKind);
      if (rejection) throw new Error(rejection);
      token = controller.beginUpload(guessedKind);
    }
    await runTrackedUpload(token, async () => {
      if (guessedKind && token) {
        await authorizeUploadKind(guessedKind, token);
        if (nodeDeleted.current || readOnlyRef.current) return undefined;
      }
      return Assets.importMediaFile(projectID, path);
    });
  };

  const addBrowserFile = async (file: File) => {
    if (readOnlyRef.current) return;
    const kind = mediaKindFromFile(file);
    if (!kind) {
      setError("无法识别媒体类型");
      return;
    }
    const rejection = referenceError(kind);
    if (rejection) {
      setError(rejection);
      return;
    }
    const token = controller.beginUpload(kind);
    try {
      await runTrackedUpload(token, async () => {
        await authorizeUploadKind(kind, token);
        if (nodeDeleted.current || readOnlyRef.current) return undefined;
        return uploadBrowserMedia(projectID, file);
      });
    } catch (cause) {
      if (active.current && !nodeDeleted.current) {
        setError(formatConfigurationError(cause));
      }
    }
  };

  const addLocalPathRef = useRef(addLocalPath);
  addLocalPathRef.current = addLocalPath;
  return { addLocalPathRef, addBrowserFile, addLocalPath };
}
