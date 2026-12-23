import type { CreateCanvasNodeFromVersionResult } from "@/api/client";
import { formatReceiptSkippedSummary } from "@/components/shared/configReceipt";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";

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
  | { status: "failed"; message: string; reloadFailed?: boolean };

const DEFAULT_VERSION_BRANCH_NOTICE_TTL_MS = 3200;

export function createBranchVersionFeedback(
  result: CreateCanvasNodeFromVersionResult,
  versionNumber: number,
  ttlMs = DEFAULT_VERSION_BRANCH_NOTICE_TTL_MS,
  now = Date.now(),
): BranchVersionFeedback {
  const removedCount = Math.max(0, result.skipped_removed_count || 0);
  const unwiredTextCount = Math.max(0, result.skipped_unwired_text_count || 0);
  return {
    nodeID: result.node.node.id,
    nodeName: result.node.node.name,
    versionNumber,
    configRestored: result.config_restored,
    ...(result.config_fallback_reason
      ? { configFallbackReason: result.config_fallback_reason }
      : {}),
    skippedRemovedCount: removedCount,
    skippedRemovedNames: removedCount > 0 ? [...(result.skipped_removed_names ?? [])] : [],
    skippedUnwiredTextCount: unwiredTextCount,
    skippedUnwiredTextNames:
      unwiredTextCount > 0 ? [...(result.skipped_unwired_text_names ?? [])] : [],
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
  return messages.canvasReceiptWithSkipped(base, summary);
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
  return messages.canvasReceiptWithSkipped(base, summary);
}

export function formatVersionBranchError(cause: unknown): string {
  return translateLibraryError(cause, activeMessages().canvasVersionBranchFailed());
}
