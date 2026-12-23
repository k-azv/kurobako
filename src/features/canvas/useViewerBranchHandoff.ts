import { useCallback, useEffect, useRef } from "react";
import type { NodeVersion } from "@/api/client";
import {
  formatVersionBranchFeedback,
  formatVersionBranchReloadFailed,
  type BranchVersionFeedback,
  type BranchVersionOptions,
  type VersionBranchOutcome,
} from "@/components/shared/versionBranchFeedback";
import type {
  CanvasNoticeOptions,
  CanvasNoticeTarget,
} from "@/components/shared/workspaceContracts";

type BranchVersionFn = (
  sourceNodeID: string,
  version: NodeVersion,
  options: BranchVersionOptions,
) => Promise<VersionBranchOutcome>;

type ShowNoticeFn = (
  text: string,
  target?: CanvasNoticeTarget,
  options?: CanvasNoticeOptions,
) => void;

export function useViewerBranchHandoff(
  projectID: string,
  hasOpenViewer: boolean,
  branchVersionToNode: BranchVersionFn,
  showNotice: ShowNoticeFn,
  setError: (message: string) => void,
): BranchVersionFn {
  const pendingRef = useRef<BranchVersionFeedback | null>(null);
  const requestSeqRef = useRef(0);
  const latestSuccessSeqRef = useRef(0);
  const projectEpochRef = useRef(0);
  const viewerSessionRef = useRef(0);
  const hasOpenViewerRef = useRef(hasOpenViewer);
  const prevHasOpenViewerRef = useRef(hasOpenViewer);
  const showNoticeRef = useRef(showNotice);
  const setErrorRef = useRef(setError);
  const branchRef = useRef(branchVersionToNode);

  hasOpenViewerRef.current = hasOpenViewer;
  showNoticeRef.current = showNotice;
  setErrorRef.current = setError;
  branchRef.current = branchVersionToNode;

  const handoffPending = useCallback(() => {
    const feedback = pendingRef.current;
    if (!feedback) return;
    pendingRef.current = null;
    const remainingMs = feedback.expiresAt - Date.now();
    if (remainingMs <= 0) return;
    showNoticeRef.current(
      formatVersionBranchFeedback(feedback),
      { nodeID: feedback.nodeID, opensConfig: false },
      {
        durationMs: remainingMs,
        renderMessage: () => formatVersionBranchFeedback(feedback),
      },
    );
  }, []);

  useEffect(() => {
    projectEpochRef.current += 1;
    pendingRef.current = null;
    latestSuccessSeqRef.current = 0;
  }, [projectID]);

  useEffect(() => {
    const wasOpen = prevHasOpenViewerRef.current;
    prevHasOpenViewerRef.current = hasOpenViewer;
    if (!wasOpen && hasOpenViewer) {
      viewerSessionRef.current += 1;
    } else if (wasOpen && !hasOpenViewer) {
      handoffPending();
    }
  }, [handoffPending, hasOpenViewer]);

  useEffect(
    () => () => {
      projectEpochRef.current += 1;
      pendingRef.current = null;
    },
    [],
  );

  return useCallback(
    async (
      sourceNodeID: string,
      version: NodeVersion,
      options: BranchVersionOptions,
    ): Promise<VersionBranchOutcome> => {
      if (options.source !== "viewer") {
        return branchRef.current(sourceNodeID, version, options);
      }
      const seq = ++requestSeqRef.current;
      const epoch = projectEpochRef.current;
      const viewerSession = viewerSessionRef.current;
      const outcome = await branchRef.current(sourceNodeID, version, options);
      if (epoch !== projectEpochRef.current) return outcome;
      if (outcome.status === "branched" && seq >= latestSuccessSeqRef.current) {
        latestSuccessSeqRef.current = seq;
        pendingRef.current = outcome.feedback;
        if (!hasOpenViewerRef.current) {
          handoffPending();
        }
      } else if (
        outcome.status === "failed" &&
        (!hasOpenViewerRef.current || viewerSession !== viewerSessionRef.current)
      ) {
        if (outcome.reloadTarget) {
          const { feedback, renderReason } = outcome.reloadTarget;
          showNoticeRef.current(
            formatVersionBranchReloadFailed(feedback, renderReason()),
            { nodeID: feedback.nodeID, opensConfig: false },
            { renderMessage: () => formatVersionBranchReloadFailed(feedback, renderReason()) },
          );
        } else {
          setErrorRef.current(outcome.message);
        }
      }
      return outcome;
    },
    [handoffPending],
  );
}
