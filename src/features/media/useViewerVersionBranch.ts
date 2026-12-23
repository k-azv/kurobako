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
  feedback: ViewerBranchInlineFeedback | null;
  branchCurrentVersion: () => Promise<void>;
} {
  const [branching, setBranching] = useState(false);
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

  const branchCurrentVersion = useCallback(async (): Promise<void> => {
    if (!previewVersion || !onBranchVersion || branchingRef.current) return;
    const seq = ++branchSeqRef.current;
    const sourceNodeID = nodeIDRef.current;
    const sourceVersionID = previewVersion.id;
    branchingRef.current = true;
    setBranching(true);
    setInlineFeedback(null);
    let nextFeedback: ViewerBranchInlineFeedback;
    try {
      const outcome = await onBranchVersion(previewVersion);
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
        if (mountedRef.current) setBranching(false);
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
  }, [onBranchVersion, previewVersion]);

  const feedback =
    inlineFeedback &&
    inlineFeedback.nodeID === currentNodeID &&
    inlineFeedback.versionID === currentVersionID
      ? inlineFeedback
      : null;

  return { branching, feedback, branchCurrentVersion };
}
