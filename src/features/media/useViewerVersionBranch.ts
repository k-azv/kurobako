import { useCallback, useEffect, useRef, useState } from "react";
import type { NodeVersion } from "@/api/client";
import {
  formatVersionBranchError,
  type VersionBranchOutcome,
} from "@/components/shared/versionBranchFeedback";
import type { ViewerBranchInlineFeedback } from "@/components/shared/ViewerStatusBanner";

export function useViewerVersionBranch(
  nodeID: string | undefined,
  previewVersion: NodeVersion | null,
  onBranchVersion?: (version: NodeVersion) => Promise<VersionBranchOutcome>,
): {
  branching: boolean;
  branchingVersionID: string | null;
  feedback: ViewerBranchInlineFeedback | null;
  branchCurrentVersion: () => Promise<void>;
  branchVersion: (target: NodeVersion) => Promise<void>;
} {
  const [branchingVersionID, setBranchingVersionID] = useState<string | null>(null);
  const [inlineFeedback, setInlineFeedback] = useState<ViewerBranchInlineFeedback | null>(null);
  const branchingRef = useRef(false);
  const branchSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const currentNodeID = nodeID ?? "";
  const currentVersionID = previewVersion?.id ?? "";
  const nodeIDRef = useRef(currentNodeID);
  const versionIDRef = useRef(currentVersionID);
  nodeIDRef.current = currentNodeID;
  versionIDRef.current = currentVersionID;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setInlineFeedback(null);
  }, [currentNodeID, currentVersionID]);

  const branchVersion = useCallback(
    async (target: NodeVersion): Promise<void> => {
      if (!onBranchVersion || branchingRef.current) return;
      const seq = ++branchSeqRef.current;
      const sourceNodeID = nodeIDRef.current;
      const sourceVersionID = target.id;
      branchingRef.current = true;
      setBranchingVersionID(sourceVersionID);
      setInlineFeedback(null);
      let nextFeedback: ViewerBranchInlineFeedback;
      try {
        const outcome = await onBranchVersion(target);
        if (outcome.status === "branched") {
          nextFeedback = {
            kind: "success",
            nodeID: sourceNodeID,
            versionID: sourceVersionID,
            data: outcome.feedback,
          };
        } else {
          nextFeedback = {
            kind: "error",
            nodeID: sourceNodeID,
            versionID: sourceVersionID,
            message: outcome.message,
          };
        }
      } catch (cause) {
        nextFeedback = {
          kind: "error",
          nodeID: sourceNodeID,
          versionID: sourceVersionID,
          message: formatVersionBranchError(cause),
        };
      } finally {
        if (seq === branchSeqRef.current) {
          branchingRef.current = false;
          if (mountedRef.current) setBranchingVersionID(null);
        }
      }
      if (
        mountedRef.current &&
        seq === branchSeqRef.current &&
        nodeIDRef.current === sourceNodeID &&
        versionIDRef.current === sourceVersionID
      ) {
        setInlineFeedback(nextFeedback);
      }
    },
    [onBranchVersion],
  );

  const branchCurrentVersion = useCallback(async (): Promise<void> => {
    if (!previewVersion) return;
    await branchVersion(previewVersion);
  }, [branchVersion, previewVersion]);

  const feedback =
    inlineFeedback &&
    inlineFeedback.nodeID === currentNodeID &&
    inlineFeedback.versionID === currentVersionID
      ? inlineFeedback
      : null;

  return {
    branching: branchingVersionID !== null,
    branchingVersionID,
    feedback,
    branchCurrentVersion,
    branchVersion,
  };
}
