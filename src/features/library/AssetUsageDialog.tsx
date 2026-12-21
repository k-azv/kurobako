import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { MarkdownPreview } from "@/components/MarkdownPreview";
import { NodeThumbnail } from "@/components/NodeThumbnail";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Check, Copy, Crosshair, LoaderCircle, XIcon } from "@/components/ui/icons";
import { MediaFrame } from "@/components/ui/media-frame";
import { Surface } from "@/components/ui/surface";
import {
  api,
  type Asset,
  type AssetItem,
  type AssetUsage,
  type DeleteAssetResult,
  type SavedPrompt,
} from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import type {
  CanvasNodeProjection,
  CanvasNodeProjectionMap,
} from "@/components/shared/workspaceContracts";
import { libraryInputModeLabel, mediaKindLabel, roleLabel } from "@/lib/catalogLabels";
import { activeMessages, useLocale } from "@/lib/i18n";
import {
  archivedPromptTokensDisplayText,
  archivedPromptTokensHaveContent,
} from "@/lib/promptTokens";
import { nodeKindTaskTitle } from "@/lib/taskState";
import { cn } from "@/lib/utils";
import {
  parseParamEntries,
  type LibraryErrorState,
  type PendingDelete,
  type UsageReport,
} from "./libraryTypes";

export interface AssetUsageDialogProps {
  usage: UsageReport | null;
  nodeProjection: CanvasNodeProjectionMap;
  onLocateNode: (nodeID: string) => void;
  error: string;
  deleting: string;
  onClose: () => void;
  onConfirmDetach: () => void;
}

interface UsageOutputGroup {
  outputAssetID: string;
  outputName: string;
  entries: AssetUsage[];
}

export function AssetUsageDialog({
  usage,
  nodeProjection,
  onLocateNode,
  error,
  deleting,
  onClose,
  onConfirmDetach,
}: AssetUsageDialogProps): ReactElement {
  const { messages } = useLocale();
  const isTier2 = usage?.tier === 2;
  const assetName = usage ? usage.asset.name || usage.asset.id : "";
  return (
    <Dialog open={Boolean(usage)} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className={isTier2 ? "w-[min(520px,100%)]!" : "w-[min(420px,100%)]!"}
        data-testid="asset-usage-dialog"
        data-tier={isTier2 ? "2" : undefined}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <DialogTitle className="m-0 text-[15px] font-semibold">
          {isTier2 ? messages.libraryUsageDetachTitle() : messages.libraryUsageBlockedTitle()}
        </DialogTitle>
        <DialogDescription className="mt-1.5 mb-0 text-[11.5px] leading-[1.55] text-ink-secondary">
          {isTier2
            ? messages.libraryUsageDetachDescription(assetName)
            : messages.libraryUsageBlockedDescription(assetName)}
        </DialogDescription>
        {isTier2 && usage.scopeExpanded ? (
          <p
            className="mt-2.5 mb-0 rounded-sm bg-status-warning-soft px-2.5 py-2 text-[11.5px] leading-[1.55] text-status-warning"
            role="status"
            data-testid="asset-usage-expanded"
          >
            {messages.libraryUsageScopeExpandedNotice()}
          </p>
        ) : null}
        <div className="library-scroll mt-4 grid max-h-[220px] gap-1.5 overflow-y-auto">
          {isTier2
            ? usageOutputGroups(usage.usages).map((group) => (
                <div
                  key={group.outputAssetID}
                  className="grid w-full gap-0.5 rounded-sm bg-interactive-subtle px-2.5 py-2 text-left"
                  data-testid={`asset-usage-output-${group.outputAssetID}`}
                >
                  <strong className="text-[11px] font-semibold">
                    {group.outputName || group.outputAssetID}
                  </strong>
                  <span className="text-[11px] text-ink-muted">
                    {group.entries.map((entry) => metadataSlotLabel(entry.location)).join(" · ")}
                  </span>
                </div>
              ))
            : renderUsageReferences(usage?.usages ?? [], nodeProjection, onLocateNode)}
        </div>
        {error ? (
          <p
            id="asset-usage-error"
            className="mt-3 mb-0 rounded-sm bg-status-failed-soft px-2.5 py-2 text-xs leading-normal text-status-failed"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        <div className="mt-4 flex justify-end gap-2">
          {isTier2 ? (
            <Button
              variant="secondary"
              size="md"
              className="h-8! text-[11.5px]!"
              data-testid="cancel-detach-delete"
              disabled={deleting === usage.asset.id}
              onClick={onClose}
            >
              {messages.sharedActionCancel()}
            </Button>
          ) : null}
          <Button
            variant="primary"
            size="md"
            className="h-8! px-4! text-[11.5px]! font-semibold! hover:not-disabled:transform-none!"
            data-testid={isTier2 ? "confirm-detach-delete" : undefined}
            disabled={isTier2 && deleting === usage.asset.id}
            aria-describedby={error ? "asset-usage-error" : undefined}
            onClick={() => (isTier2 ? onConfirmDetach() : onClose())}
          >
            {isTier2 ? messages.libraryUsageConfirmDetach() : messages.libraryUsageAcknowledge()}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function useAssetUsageReport(): {
  usage: UsageReport | null;
  usageRef: RefObject<UsageReport | null>;
  usageError: LibraryErrorState;
  setUsage: (report: UsageReport | null) => void;
  setUsageError: (error: LibraryErrorState) => void;
  closeUsage: () => void;
} {
  const [usage, renderUsage] = useState<UsageReport | null>(null);
  const [usageError, setUsageError] = useState<LibraryErrorState>(null);
  const usageRef = useRef<UsageReport | null>(null);
  const setUsage = useCallback((report: UsageReport | null) => {
    usageRef.current = report;
    setUsageError(null);
    renderUsage(report);
  }, []);
  const closeUsage = useCallback(() => setUsage(null), [setUsage]);
  return { usage, usageRef, usageError, setUsage, setUsageError, closeUsage };
}

interface CreateLibraryAssetUsageActionsOptions {
  responseVersion: RefObject<number>;
  openRef: RefObject<boolean>;
  usageRef: RefObject<UsageReport | null>;
  setUsage: (report: UsageReport | null) => void;
  setUsageError: (error: LibraryErrorState) => void;
  beginProjectAssetOperation: (assetID: string, operation: "add" | "delete") => (() => void) | null;
  setError: Dispatch<SetStateAction<LibraryErrorState>>;
  refreshAssets: () => Promise<void>;
  closeUsage: () => void;
}

export function createLibraryAssetUsageActions({
  responseVersion,
  openRef,
  usageRef,
  setUsage,
  setUsageError,
  beginProjectAssetOperation,
  setError,
  refreshAssets,
  closeUsage,
}: CreateLibraryAssetUsageActionsOptions): {
  requestDeleteAsset: (asset: Asset) => Promise<void>;
  confirmDetach: () => Promise<void>;
} {
  const showUsage = (
    asset: Asset,
    { usages, blocked_tier: tier, scope_expanded: scopeExpanded }: DeleteAssetResult,
    version: number,
    originatingReport: UsageReport | null,
  ): void => {
    if (tier !== 1 && tier !== 2) return;
    if (
      version !== responseVersion.current ||
      !openRef.current ||
      usageRef.current !== originatingReport
    ) {
      return;
    }
    setUsage({
      asset,
      tier,
      scopeExpanded,
      expectedAffectedOutputIDs: uniqueOutputIDs(usages),
      usages,
    });
  };

  const requestDeleteAsset = async (asset: Asset) => {
    const release = beginProjectAssetOperation(asset.id, "delete");
    if (!release) return;
    const version = responseVersion.current;
    try {
      const result = await api.assets.deleteProjectAsset(asset.id, [], false);
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        setError(null);
        await refreshAssets();
        return;
      }
      showUsage(asset, result, version, null);
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current) return;
      setError({ kind: "cause", cause });
    } finally {
      release();
    }
  };

  const confirmDetach = async () => {
    const report = usageRef.current;
    if (!report || report.tier !== 2) return;
    const version = responseVersion.current;
    const asset = report.asset;
    // Escape 关闭确认弹窗后请求仍持有锁；仅当前展示的 report 可消费结果
    const release = beginProjectAssetOperation(asset.id, "delete");
    if (!release) return;
    setUsageError(null);
    try {
      const result = await api.assets.deleteProjectAsset(
        asset.id,
        report.expectedAffectedOutputIDs,
        true,
      );
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        if (usageRef.current === report) {
          setError(null);
          closeUsage();
        }
        await refreshAssets();
        return;
      }
      if (usageRef.current !== report) return;
      if (result.blocked_tier === 1 || result.blocked_tier === 2) {
        showUsage(asset, result, version, report);
        if (result.scope_expanded) await refreshAssets();
      }
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current || usageRef.current !== report) {
        return;
      }
      setUsageError({ kind: "cause", cause });
    } finally {
      release();
    }
  };

  return { requestDeleteAsset, confirmDetach };
}

export interface LibraryTextPreviewDialogProps {
  item: AssetItem | null;
  onOpenChange: (open: boolean) => void;
  onAddToCanvas?: (item: AssetItem) => void;
}

export function LibraryTextPreviewDialog({
  item,
  onOpenChange,
  onAddToCanvas,
}: LibraryTextPreviewDialogProps): ReactElement {
  const { messages } = useLocale();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const copySessionRef = useRef(0);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    copySessionRef.current += 1;
    clearCopyTimer();
    setCopied(false);
    return () => {
      copySessionRef.current += 1;
      clearCopyTimer();
    };
  }, [clearCopyTimer, item?.id]);

  const copyBody = async () => {
    if (!item?.text_body) return;
    const session = copySessionRef.current;
    try {
      await navigator.clipboard.writeText(item.text_body);
      if (session !== copySessionRef.current) return;
      clearCopyTimer();
      setCopied(true);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (session === copySessionRef.current) setCopied(false);
      }, 1500);
    } catch {
      // 受限环境可能不支持剪贴板 API
    }
  };

  return (
    <Dialog open={Boolean(item)} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[min(720px,calc(100vh-48px))]! w-[min(480px,100%)]! flex-col gap-[13px] overflow-y-auto! rounded-xl! p-[18px]!"
        data-testid="library-text-preview-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          onOpenChange(false);
        }}
      >
        <header className="flex items-start justify-between gap-3.5">
          <div>
            <DialogTitle className="m-0 text-[15px] font-semibold">
              {item?.name || messages.libraryScriptTextFallback()}
            </DialogTitle>
            <DialogDescription className="mt-1 mb-0 text-xs leading-normal text-ink-muted">
              {messages.libraryTextPreviewDescription()}
            </DialogDescription>
          </div>
          <div className="flex flex-none items-center gap-2">
            {item?.text_body ? (
              <Chip
                interactive
                size="md"
                variant="status"
                className="gap-[5px] border border-border-subtle px-[11px] text-[11.5px] ring-0 hover:border-border-strong hover:bg-interactive-active hover:text-ink-primary"
                onClick={() => void copyBody()}
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
                <span>
                  {copied ? messages.libraryActionCopied() : messages.libraryActionCopyText()}
                </span>
              </Chip>
            ) : null}
            <Button
              variant="icon"
              size="sm"
              className="h-[30px]! w-[30px]! flex-none bg-interactive-rest text-ink-secondary hover:bg-interactive-active hover:text-ink-primary"
              aria-label={messages.libraryTextPreviewCloseAriaLabel()}
              onClick={() => onOpenChange(false)}
            >
              <XIcon size={16} />
            </Button>
          </div>
        </header>
        <div className="library-text-preview-body library-scroll m-0 max-h-[min(520px,calc(100vh-180px))] overflow-auto rounded-md border border-border-subtle bg-input p-3.5 font-sans text-[12.5px] leading-[1.65] break-words text-ink-secondary">
          {item?.text_body?.trim() ? (
            <MarkdownPreview source={item.text_body} />
          ) : (
            <p className="m-0 text-xs text-ink-muted">{messages.libraryEmptyScriptText()}</p>
          )}
        </div>
        <div className="flex justify-end gap-2 pt-0.5">
          <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
            {messages.sharedActionClose()}
          </Button>
          {item && onAddToCanvas ? (
            <Button
              variant="primary"
              size="md"
              className="px-6! text-[13px]! hover:not-disabled:transform-none!"
              onClick={() => {
                onOpenChange(false);
                onAddToCanvas(item);
              }}
            >
              {messages.libraryActionAddToCanvas()}
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface SavedPromptDetailDialogProps {
  prompt: SavedPrompt | null;
  onOpenChange: (open: boolean) => void;
  onApply?: (prompt: SavedPrompt) => void;
  applyLabel?: string;
}

export function SavedPromptDetailDialog(props: SavedPromptDetailDialogProps): ReactElement {
  return (
    <EnsureQueryClientProvider>
      <SavedPromptDetailDialogContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function SavedPromptDetailDialogContent({
  prompt,
  onOpenChange,
  onApply,
  applyLabel,
}: SavedPromptDetailDialogProps): ReactElement {
  const { messages } = useLocale();
  const resolvedApplyLabel = applyLabel ?? messages.libraryActionApply();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const copySessionRef = useRef(0);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    copySessionRef.current += 1;
    clearCopyTimer();
    setCopied(false);
    return () => {
      copySessionRef.current += 1;
      clearCopyTimer();
    };
  }, [clearCopyTimer, prompt]);

  const providersQuery = useQuery({
    queryKey: queryKeys.providers.state(),
    queryFn: () => api.generation.getProvidersState(),
    enabled: Boolean(prompt),
  });

  const providerDisplay = useMemo(() => {
    if (!prompt?.provider_id) {
      return { text: messages.libraryProviderUnrecorded(), removed: false };
    }
    if (providersQuery.isPending) {
      return { text: messages.libraryProviderLoading(), removed: false };
    }
    if (providersQuery.isError) {
      return { text: messages.libraryProviderLoadFailed(), removed: false };
    }
    const providers = providersQuery.data?.providers;
    if (!providers) {
      return { text: messages.libraryProviderLoading(), removed: false };
    }
    const matched = providers.find((provider) => provider.id === prompt.provider_id);
    if (matched) {
      return { text: matched.name, removed: false };
    }
    return { text: messages.libraryProviderRemoved(), removed: true };
  }, [
    messages,
    prompt?.provider_id,
    providersQuery.data,
    providersQuery.isError,
    providersQuery.isPending,
  ]);

  const paramEntries = useMemo(
    () => (prompt ? parseParamEntries(prompt.params_json) : []),
    [prompt],
  );
  const hasPromptContent = Boolean(prompt && archivedPromptTokensHaveContent(prompt.prompt));
  const promptDisplayText = useMemo(
    () => (prompt ? archivedPromptTokensDisplayText(prompt.prompt, prompt.attachments) : ""),
    [messages, prompt],
  );

  const copyPrompt = async () => {
    if (!hasPromptContent) return;
    const session = copySessionRef.current;
    try {
      await navigator.clipboard.writeText(promptDisplayText);
      if (session !== copySessionRef.current) return;
      clearCopyTimer();
      setCopied(true);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (session === copySessionRef.current) setCopied(false);
      }, 1500);
    } catch {
      // 受限环境可能不支持剪贴板 API
    }
  };

  return (
    <Dialog open={Boolean(prompt)} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[min(720px,calc(100vh-48px))]! w-[min(560px,100%)]! flex-col gap-[13px] overflow-y-auto! rounded-xl! p-[18px]!"
        data-testid="saved-prompt-detail-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          onOpenChange(false);
        }}
      >
        <header className="flex items-start justify-between gap-3.5">
          <div>
            <DialogTitle className="m-0 text-[15px] font-semibold">
              {prompt?.name || messages.librarySavedPromptFallback()}
            </DialogTitle>
            <DialogDescription className="mt-1 mb-0 text-xs leading-normal text-ink-muted">
              {messages.libraryPromptDetailDescription()}
            </DialogDescription>
          </div>
          <Button
            variant="icon"
            size="sm"
            className="h-[30px]! w-[30px]! flex-none bg-interactive-rest text-ink-secondary hover:bg-interactive-active hover:text-ink-primary"
            aria-label={messages.libraryPromptDetailCloseAriaLabel()}
            onClick={() => onOpenChange(false)}
          >
            <XIcon size={16} />
          </Button>
        </header>
        {prompt ? (
          <div className="grid min-w-0 gap-[13px]">
            <div className="flex min-w-0 flex-wrap gap-[5px]">
              <Chip variant="status" size="xs" className="h-6 px-2 font-normal ring-0">
                {mediaKindLabel(prompt.node_kind)}
              </Chip>
              <Chip variant="status" size="xs" className="h-6 px-2 font-normal ring-0">
                {prompt.model_id || messages.libraryModelUnrecorded()}
              </Chip>
              <Chip
                variant={providerDisplay.removed ? "warning" : "status"}
                size="xs"
                data-testid="saved-prompt-provider-status"
                data-warning={providerDisplay.removed ? "true" : undefined}
                className={cn(
                  "h-auto min-h-6 min-w-0 max-w-full px-2 py-0.5 font-normal whitespace-normal wrap-anywhere",
                  !providerDisplay.removed && "ring-0",
                )}
              >
                {providerDisplay.text}
              </Chip>
              <Chip variant="status" size="xs" className="h-6 px-2 font-normal ring-0">
                {libraryInputModeLabel(prompt.input_mode)}
              </Chip>
            </div>
            <section className="grid gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink-muted">
                  {messages.librarySectionPrompt()}
                </span>
                {hasPromptContent ? (
                  <Chip
                    interactive
                    size="md"
                    variant="status"
                    className="gap-[5px] border border-border-subtle px-[11px] text-[11.5px] ring-0 hover:border-border-strong hover:bg-interactive-active hover:text-ink-primary"
                    onClick={() => void copyPrompt()}
                  >
                    {copied ? <Check size={12} /> : <Copy size={12} />}
                    <span>
                      {copied ? messages.libraryActionCopied() : messages.libraryActionCopy()}
                    </span>
                  </Chip>
                ) : null}
              </div>
              <pre
                className="m-0 max-h-[200px] overflow-auto rounded-sm bg-input p-2.5 font-mono text-[11px] leading-[1.6] break-words whitespace-pre-wrap text-ink-secondary"
                data-testid="saved-prompt-detail-text"
              >
                {hasPromptContent ? promptDisplayText : messages.sharedConfigEmptyPrompt()}
              </pre>
            </section>
            <section className="grid gap-1.5">
              <span className="text-xs font-semibold text-ink-muted">
                {messages.librarySectionParameters()}
              </span>
              {paramEntries.length ? (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-1.5">
                  {paramEntries.map(([paramKey, paramValue]) => (
                    <Surface
                      key={paramKey}
                      variant="panel"
                      rim="resting"
                      radius="sm"
                      className="grid gap-0.5 bg-interactive-subtle px-[9px] py-[7px]"
                    >
                      <span className="text-[11px] text-ink-muted">{paramKey}</span>
                      <strong className="truncate font-mono text-[11.5px] font-semibold tabular-nums text-ink-primary">
                        {paramValue}
                      </strong>
                    </Surface>
                  ))}
                </div>
              ) : (
                <p className="m-0 rounded-sm border border-dashed border-border-subtle p-[11px] text-xs text-ink-muted">
                  {messages.libraryDefaultParameters()}
                </p>
              )}
            </section>
            <section className="grid gap-1.5">
              <span className="text-xs font-semibold text-ink-muted">
                {messages.librarySectionReferenceImages()}
              </span>
              {prompt.attachments.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {prompt.attachments.map((attachment) => (
                    <div
                      key={attachment.id}
                      className="flex w-[150px] items-center gap-1.5 rounded-sm bg-interactive-subtle p-[5px]"
                    >
                      <MediaFrame
                        radius="xs"
                        rim={false}
                        className="h-8 w-[38px] flex-none [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
                      >
                        <MediaAssetVisual
                          kind={attachment.kind}
                          media={attachment.media}
                          name={attachment.name}
                        />
                      </MediaFrame>
                      <span className="grid min-w-0 gap-[1px]">
                        <strong className="truncate text-xs font-semibold">
                          {attachment.name || messages.libraryAttachmentFallbackName()}
                        </strong>
                        <small className="truncate text-[11px] text-ink-muted">
                          {roleLabel(attachment.role)}
                        </small>
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="m-0 rounded-sm border border-dashed border-border-subtle p-[11px] text-xs text-ink-muted">
                  {messages.libraryNoReferenceImages()}
                </p>
              )}
            </section>
          </div>
        ) : null}
        <div className="flex justify-end gap-2 pt-0.5">
          <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
            {messages.sharedActionClose()}
          </Button>
          {prompt && onApply ? (
            <Button
              variant="primary"
              size="md"
              className="px-6! text-[13px]! hover:not-disabled:transform-none!"
              data-testid="saved-prompt-detail-apply"
              onClick={() => onApply(prompt)}
            >
              {resolvedApplyLabel}
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface LibraryDeleteDialogProps {
  pendingDelete: PendingDelete | null;
  deleting: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function LibraryDeleteDialog({
  pendingDelete,
  deleting,
  error = "",
  onCancel,
  onConfirm,
}: LibraryDeleteDialogProps): ReactElement {
  const { messages } = useLocale();
  return (
    <Dialog
      open={Boolean(pendingDelete)}
      onOpenChange={(next) => {
        if (!next && !deleting) onCancel();
      }}
    >
      <DialogContent
        className="flex max-h-[min(720px,calc(100vh-48px))]! w-[min(400px,100%)]! flex-col gap-[13px] overflow-y-auto! rounded-xl! p-[18px]!"
        data-testid="library-delete-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          if (deleting) return;
          onCancel();
        }}
      >
        <header className="flex items-start justify-between gap-3.5">
          <div>
            <DialogTitle className="m-0 text-[15px] font-semibold">
              {pendingDelete?.kind === "folder"
                ? messages.libraryDeleteEmptyFolderTitle()
                : messages.libraryConfirmDelete()}
            </DialogTitle>
            <DialogDescription className="mt-1 mb-0 text-xs leading-normal text-ink-muted">
              {messages.libraryDeleteConfirmDescription(pendingDelete?.name ?? "")}
            </DialogDescription>
          </div>
          <Button
            variant="icon"
            size="sm"
            className="h-[30px]! w-[30px]! flex-none bg-interactive-rest text-ink-secondary hover:bg-interactive-active hover:text-ink-primary"
            aria-label={messages.libraryDeleteCloseAriaLabel()}
            disabled={deleting}
            onClick={onCancel}
          >
            <XIcon size={16} />
          </Button>
        </header>
        {error ? (
          <p
            className="m-0 rounded-sm bg-status-failed-soft px-2.5 py-2 text-xs leading-normal text-status-failed"
            role="alert"
            data-testid="library-delete-error"
          >
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 pt-0.5">
          <Button variant="secondary" size="md" disabled={deleting} onClick={onCancel}>
            {messages.sharedActionCancel()}
          </Button>
          <Button
            variant="danger"
            size="md"
            className="px-5 text-[12.5px]"
            data-testid="library-delete-confirm"
            disabled={deleting}
            onClick={onConfirm}
          >
            {deleting ? <LoaderCircle className="spin" size={14} /> : null}
            {messages.libraryConfirmDelete()}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function renderUsageReferences(
  usages: AssetUsage[],
  nodeProjection: CanvasNodeProjectionMap,
  onLocateNode: (nodeID: string) => void,
): ReactElement[] {
  const messages = activeMessages();
  return usages.map((entry) => {
    const nodeID = entry.node_id;
    const node = nodeID ? nodeProjection.get(nodeID) : undefined;
    const testID = `asset-usage-${nodeID || entry.kind}`;
    const content = (
      <>
        {node ? (
          <MediaFrame
            as="span"
            radius="xs"
            data-testid="asset-usage-thumbnail"
            className="h-7 w-11 flex-none [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
          >
            <NodeThumbnail className="size-full" kind={node.kind} media={node.media} />
          </MediaFrame>
        ) : null}
        <span className="grid min-w-0 flex-1 gap-0.5">
          <strong className="truncate text-[11px] font-semibold text-ink-primary">
            {usageNodeLabel(entry, node)}
          </strong>
          <span className="truncate text-[11px] text-ink-muted">{usageDetail(entry, node)}</span>
        </span>
        {node ? (
          <span
            data-testid="asset-usage-locate-icon"
            className="grid size-[26px] flex-none place-items-center rounded-xs text-ink-muted transition-colors duration-150 ease-optical group-hover:bg-interactive-hover group-hover:text-ink-primary group-focus-visible:bg-interactive-hover group-focus-visible:text-ink-primary"
            title={messages.libraryUsageLocateNodeTitle()}
            aria-hidden="true"
          >
            <Crosshair size={14} />
          </span>
        ) : null}
      </>
    );
    return node && nodeID ? (
      <button
        key={`${nodeID}-${entry.location}`}
        className="group flex min-h-12 w-full cursor-pointer items-center gap-2.5 rounded-sm border-0 bg-interactive-subtle px-2.5 py-2 text-left text-inherit font-inherit transition-all duration-150 ease-optical hover:bg-interactive-rest hover:ring-1 hover:ring-inset hover:ring-rim-focused"
        data-testid={testID}
        data-locatable="true"
        type="button"
        title={messages.libraryUsageLocateNodeTitle()}
        aria-label={messages.libraryUsageLocateNodeAriaLabel(usageNodeLabel(entry, node))}
        onClick={() => {
          if (nodeProjection.has(nodeID)) onLocateNode(nodeID);
        }}
      >
        {content}
      </button>
    ) : (
      <div
        key={`${nodeID || entry.kind}-${entry.location}`}
        className="grid w-full gap-0.5 rounded-sm bg-interactive-subtle px-2.5 py-2 text-left opacity-72"
        data-testid={testID}
        data-locatable="false"
      >
        {content}
      </div>
    );
  });
}

function uniqueOutputIDs(usages: AssetUsage[]): string[] {
  return Array.from(new Set(usages.map((usage) => usage.output_asset_id).filter(Boolean))).sort();
}

function usageOutputGroups(usages: AssetUsage[]): UsageOutputGroup[] {
  const groups = new Map<string, UsageOutputGroup>();
  for (const usage of usages) {
    const existing = groups.get(usage.output_asset_id);
    if (existing) {
      existing.entries.push(usage);
      continue;
    }
    groups.set(usage.output_asset_id, {
      outputAssetID: usage.output_asset_id,
      outputName: usage.output_name,
      entries: [usage],
    });
  }
  return Array.from(groups.values()).sort((left, right) =>
    (left.outputName || left.outputAssetID).localeCompare(right.outputName || right.outputAssetID),
  );
}

function metadataSlotLabel(location: string): string {
  const messages = activeMessages();
  const match = /^metadata_input:(\d+):(.*)$/.exec(location);
  if (!match) return messages.libraryUsageHistoryRefFallback();
  return messages.libraryUsageSlotRole(Number(match[1]) + 1, roleLabel(match[2] || "reference"));
}

function usageKindLabel(kind: string): string {
  const messages = activeMessages();
  switch (kind) {
    case "node_content":
      return messages.libraryUsageKindNodeContent();
    case "node_config":
      return messages.libraryUsageKindNodeConfig();
    case "generation_task_input":
      return messages.libraryUsageKindTaskInput();
    case "generation_version_output":
      return messages.libraryUsageKindVersionOutput();
    default:
      return messages.libraryUsageKindFallback();
  }
}

function usageNodeLabel(entry: AssetUsage, node?: CanvasNodeProjection): string {
  if (node) {
    return node.name.trim() || nodeKindTaskTitle(node.kind);
  }
  if (entry.node_id) return activeMessages().libraryUsageUnknownNode(entry.node_id);
  return usageKindLabel(entry.kind);
}

function usageDetail(entry: AssetUsage, node?: CanvasNodeProjection): string {
  const messages = activeMessages();
  const label = usageKindLabel(entry.kind);
  if (node) return messages.libraryUsageDetailNode(label, nodeKindTaskTitle(node.kind));
  if (entry.node_id) return messages.libraryUsageDetailMissingNode(label);
  return label;
}
