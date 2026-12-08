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
import { ReferenceAdmissionRejectionError } from "./draftReferenceUploads";

interface UseConfigurationUploadsOptions {
  sourceTypes: Record<string, string>;
  controller: NodeDraftController;
  nodeID: string;
  readOnlyRef: RefObject<boolean>;
  referenceError: (kind: string) => string;
  nodeDeleted: RefObject<boolean>;
  projectID: string;
  setError: Dispatch<SetStateAction<string>>;
  setNotice: Dispatch<SetStateAction<string>>;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
}

export function useConfigurationUploads({
  sourceTypes,
  controller,
  nodeID,
  readOnlyRef,
  referenceError,
  nodeDeleted,
  projectID,
  setError,
  setNotice,
  sessionID,
  isCurrentSession,
}: UseConfigurationUploadsOptions): {
  addLocalPathRef: RefObject<(path: string) => Promise<void>>;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
} {
  const authorizeUploadKind = (kind: string, token: string) => {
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
      if (rejection) {
        setNotice(rejection);
        return;
      }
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
    const session = sessionID.current;
    const kind = mediaKindFromFile(file);
    if (!kind) {
      setError("无法识别媒体类型");
      return;
    }
    const rejection = referenceError(kind);
    if (rejection) {
      setNotice(rejection);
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
      if (isCurrentSession(session)) {
        if (cause instanceof ReferenceAdmissionRejectionError) setNotice(cause.message);
        else setError(formatConfigurationError(cause));
      }
    }
  };

  const addLocalPathRef = useRef(addLocalPath);
  addLocalPathRef.current = addLocalPath;
  return { addLocalPathRef, addBrowserFile, addLocalPath };
}
