import type { CreateCanvasNodeFromVersionResult } from "@/api/client";
import {
  formatReceiptSkippedSummary,
  receiptSkippedFromApplyResult,
} from "@/components/shared/configReceipt";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import { DEFAULT_CANVAS_NOTICE_DURATION_MS } from "./workspaceContracts";

export type VersionBranchSource = "drag" | "menu" | "viewer";

export interface BranchVersionOptions {
  source: VersionBranchSource;
  flowPoint?: { readonly x: number; readonly y: number };
}

export interface BranchVersionFeedback {
  nodeID: string;
  nodeName: string;
  versionNumber: number;
  configRestored: boolean;
  configFallbackReason?: string;
  skippedRemovedCount: number;
  skippedRemovedNames: string[];
  skippedUnwiredTextCount: number;
  skippedUnwiredTextNames: string[];
  expiresAt: number;
}

export type VersionBranchOutcome =
  | { status: "branched"; feedback: BranchVersionFeedback }
  | {
      status: "failed";
      message: string;
      reloadTarget?: { feedback: BranchVersionFeedback; renderReason: () => string };
    };

export function createBranchVersionFeedback(
  result: CreateCanvasNodeFromVersionResult,
  versionNumber: number,
  ttlMs = DEFAULT_CANVAS_NOTICE_DURATION_MS,
  now = Date.now(),
): BranchVersionFeedback {
  const skipped = receiptSkippedFromApplyResult(result);
  return {
    nodeID: result.node.node.id,
    nodeName: result.node.node.name,
    versionNumber,
    configRestored: result.config_restored,
    ...(result.config_fallback_reason
      ? { configFallbackReason: result.config_fallback_reason }
      : {}),
    skippedRemovedCount: skipped?.removedCount ?? 0,
    skippedRemovedNames: skipped?.removedNames ?? [],
    skippedUnwiredTextCount: skipped?.unwiredTextCount ?? 0,
    skippedUnwiredTextNames: skipped?.unwiredTextNames ?? [],
    expiresAt: now + Math.max(0, ttlMs),
  };
}

function hasBranchVersionCaveat(feedback: BranchVersionFeedback): boolean {
  return (
    !feedback.configRestored ||
    feedback.skippedRemovedCount > 0 ||
    feedback.skippedUnwiredTextCount > 0
  );
}

export function shouldShowBranchCanvasNotice(
  feedback: BranchVersionFeedback,
  source: VersionBranchSource,
): boolean {
  return source !== "drag" || hasBranchVersionCaveat(feedback);
}

function formatVersionBranchFallbackReason(reason?: string): string {
  const messages = activeMessages();
  switch (reason) {
    case "metadata_missing":
      return messages.canvasVersionBranchFallbackMissing();
    case "metadata_invalid":
      return messages.canvasVersionBranchFallbackInvalid();
    default:
      return messages.canvasVersionBranchFallbackDefault();
  }
}

function formatVersionBranchSummary(feedback: BranchVersionFeedback): string {
  if (!feedback.configRestored) {
    return formatVersionBranchFallbackReason(feedback.configFallbackReason);
  }
  return formatReceiptSkippedSummary({
    removedCount: feedback.skippedRemovedCount,
    removedNames: feedback.skippedRemovedNames,
    unwiredTextCount: feedback.skippedUnwiredTextCount,
    unwiredTextNames: feedback.skippedUnwiredTextNames,
  });
}

export function formatVersionBranchFeedback(feedback: BranchVersionFeedback): string {
  const messages = activeMessages();
  const base = messages.canvasVersionBranchCreated(feedback.versionNumber, feedback.nodeName);
  const summary = formatVersionBranchSummary(feedback);
  if (!summary) return base;
  return messages.canvasVersionBranchWithDetail(base, summary);
}

export function formatVersionBranchReloadFailed(
  feedback: BranchVersionFeedback,
  reason: string,
): string {
  const messages = activeMessages();
  const base = messages.canvasVersionBranchReloadFailed(
    feedback.versionNumber,
    feedback.nodeName,
    reason,
  );
  const summary = formatVersionBranchSummary(feedback);
  if (!summary) return base;
  return messages.canvasVersionBranchWithDetail(base, summary);
}

export function formatVersionBranchError(cause: unknown): string {
  return translateLibraryError(cause, activeMessages().canvasVersionBranchFailed());
}
