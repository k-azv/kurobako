import { formatConjunctionList } from "@/lib/formatters";
import { activeMessages } from "@/lib/i18n";
import type {
  ConfigApplicationReceipt,
  ConfigApplicationReceiptSkipped,
} from "./workspaceContracts";

export interface ReceiptSkippedCounts {
  skipped_removed_count: number;
  skipped_removed_names?: readonly string[];
  skipped_unwired_text_count: number;
  skipped_unwired_text_names?: readonly string[];
}

function normalizeSkippedNames(names: readonly string[] | undefined): string[] {
  return (names ?? []).map((name) => name.trim()).filter(Boolean);
}

export function receiptSkippedFromApplyResult(
  result: ReceiptSkippedCounts | undefined,
): ConfigApplicationReceiptSkipped | undefined {
  if (!result) return undefined;
  const removedCount = Math.max(0, result.skipped_removed_count || 0);
  const unwiredTextCount = Math.max(0, result.skipped_unwired_text_count || 0);
  if (removedCount === 0 && unwiredTextCount === 0) return undefined;
  return {
    removedCount,
    removedNames: removedCount > 0 ? normalizeSkippedNames(result.skipped_removed_names) : [],
    unwiredTextCount,
    unwiredTextNames:
      unwiredTextCount > 0 ? normalizeSkippedNames(result.skipped_unwired_text_names) : [],
  };
}

function skippedEntry(summary: string, names: string[]): string {
  const filtered = normalizeSkippedNames(names);
  if (!filtered.length) return summary;
  return activeMessages().canvasVersionApplySkippedWithNames(
    summary,
    formatConjunctionList(filtered),
  );
}

export function formatReceiptSkippedSummary(
  skipped: ConfigApplicationReceiptSkipped | undefined,
): string {
  if (!skipped) return "";
  const messages = activeMessages();
  const entries: string[] = [];
  if (skipped.removedCount > 0) {
    entries.push(
      skippedEntry(
        messages.canvasVersionApplySkippedRemoved(skipped.removedCount),
        skipped.removedNames,
      ),
    );
  }
  if (skipped.unwiredTextCount > 0) {
    entries.push(
      skippedEntry(
        messages.canvasVersionApplySkippedUnwiredText(skipped.unwiredTextCount),
        skipped.unwiredTextNames,
      ),
    );
  }
  if (entries.length === 0) return "";
  return messages.canvasVersionApplySkipped(formatConjunctionList(entries));
}

function receiptBaseLabel(receipt: ConfigApplicationReceipt): string {
  const messages = activeMessages();
  switch (receipt.kind) {
    case "switch-version-with-config":
      return receipt.versionNumber !== undefined
        ? messages.canvasReceiptSwitchedVersion(receipt.versionNumber)
        : messages.canvasReceiptSwitchedVersionFallback();
    case "apply-config-only":
      if (receipt.undoCommandID) {
        return receipt.versionNumber !== undefined
          ? messages.canvasReceiptAppliedVersion(receipt.versionNumber)
          : messages.canvasReceiptAppliedVersionFallback();
      }
      return receipt.versionNumber !== undefined
        ? messages.canvasReceiptMatchedVersion(receipt.versionNumber)
        : messages.canvasReceiptMatchedVersionFallback();
    case "apply-saved-prompt":
      return receipt.undoCommandID
        ? messages.canvasAppliedPromptNotice(receipt.promptName ?? "")
        : messages.canvasPromptAlreadyUpToDate(receipt.promptName ?? "");
  }
}

export function formatReceiptLabel(receipt: ConfigApplicationReceipt): string {
  const base = receiptBaseLabel(receipt);
  const skipped = formatReceiptSkippedSummary(receipt.skipped);
  if (!skipped) return base;
  return activeMessages().canvasReceiptWithSkipped(base, skipped);
}

export function formatReceiptUndoActionLabel(receipt: ConfigApplicationReceipt): string {
  const messages = activeMessages();
  return receipt.kind === "switch-version-with-config"
    ? messages.sharedConfigUndoSwitchVersionWithConfig()
    : messages.sharedConfigUndoOverwrite();
}

export function formatReceiptUndoneNotice(receipt: ConfigApplicationReceipt): string {
  const messages = activeMessages();
  return receipt.kind === "switch-version-with-config"
    ? messages.canvasUndoSwitchVersionWithConfig()
    : messages.canvasUndoOverwriteApplied();
}
