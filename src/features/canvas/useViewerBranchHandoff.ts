import { useCallback, useEffect, useRef } from "react";
import type { NodeVersion } from "@/api/client";
import {
  formatVersionBranchFeedback,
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

interface PendingViewerBranchFeedback {
  seq: number;
  feedback: BranchVersionFeedback;
}

export function useViewerBranchHandoff(
  projectID: string,
  hasOpenViewer: boolean,
  branchVersionToNode: BranchVersionFn,
  showNotice: ShowNoticeFn,
): BranchVersionFn {
  const pendingRef = useRef<PendingViewerBranchFeedback | null>(null);
  const requestSeqRef = useRef(0);
  const latestSuccessSeqRef = useRef(0);
  const projectEpochRef = useRef(0);
  const hasOpenViewerRef = useRef(hasOpenViewer);
  const prevHasOpenViewerRef = useRef(hasOpenViewer);
  const showNoticeRef = useRef(showNotice);
  const branchRef = useRef(branchVersionToNode);

  hasOpenViewerRef.current = hasOpenViewer;
  showNoticeRef.current = showNotice;
  branchRef.current = branchVersionToNode;

  const handoffPending = useCallback(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    const remainingMs = pending.feedback.expiresAt - Date.now();
    if (remainingMs <= 0) return;
    const { feedback } = pending;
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
    if (wasOpen && !hasOpenViewer) {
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
      const outcome = await branchRef.current(sourceNodeID, version, options);
      if (
        outcome.status === "branched" &&
        epoch === projectEpochRef.current &&
        seq >= latestSuccessSeqRef.current
      ) {
        latestSuccessSeqRef.current = seq;
        pendingRef.current = { seq, feedback: outcome.feedback };
        if (!hasOpenViewerRef.current) {
          handoffPending();
        }
      }
      return outcome;
    },
    [handoffPending],
  );
}
