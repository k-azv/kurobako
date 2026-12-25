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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import {
  DEFAULT_CANVAS_NOTICE_DURATION_MS,
  type CanvasNodeProjection,
  type CanvasNodeProjectionMap,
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
  libraryErrorText,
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
  const tier2Copy = isTier2 ? resolveTier2Copy(usage.usages, assetName, messages) : null;
  return (
    <Dialog open={Boolean(usage)} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        size={isTier2 ? "default" : "compact"}
        className={isTier2 ? "w-[min(520px,100%)]" : undefined}
        data-testid="asset-usage-dialog"
        data-tier={isTier2 ? "2" : undefined}
        onEscapeDismiss={onClose}
      >
        <div key={isTier2 ? "tier-2" : "tier-1"} className="library-step-fade">
          <DialogTitle className="m-0 text-[15px] font-semibold">
            {tier2Copy ? tier2Copy.title : messages.libraryUsageBlockedTitle()}
          </DialogTitle>
          <DialogDescription className="mt-1.5 mb-0 text-[11.5px] leading-[1.55] text-ink-secondary">
            {tier2Copy ? tier2Copy.description : messages.libraryUsageBlockedDescription(assetName)}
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
                      {group.entries
                        .map((entry) => tier2SlotLabel(entry, usage.asset.kind))
                        .join(" · ")}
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
                size="sm"
                data-testid="cancel-detach-delete"
                disabled={deleting === usage.asset.id}
                onClick={onClose}
              >
                {messages.sharedActionCancel()}
              </Button>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              className="px-4"
              data-testid={isTier2 ? "confirm-detach-delete" : undefined}
              disabled={isTier2 && deleting === usage.asset.id}
              aria-describedby={error ? "asset-usage-error" : undefined}
              onClick={() => (isTier2 ? onConfirmDetach() : onClose())}
            >
              {tier2Copy ? tier2Copy.confirmLabel : messages.libraryUsageAcknowledge()}
            </Button>
          </div>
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

function useTransientCopy(resetKey: unknown) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);
  const sessionRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    sessionRef.current += 1;
    clearTimer();
    setCopyState("idle");
    return () => {
      sessionRef.current += 1;
      clearTimer();
    };
  }, [clearTimer, resetKey]);

  const scheduleReset = (session: number) => {
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (session === sessionRef.current) setCopyState("idle");
    }, 1500);
  };

  const copyText = async (text: string) => {
    const session = sessionRef.current;
    try {
      await navigator.clipboard.writeText(text);
      if (session !== sessionRef.current) return;
      clearTimer();
      setCopyState("copied");
      scheduleReset(session);
    } catch {
      if (session !== sessionRef.current) return;
      clearTimer();
      setCopyState("failed");
      scheduleReset(session);
    }
  };

  return { copyState, copyText };
}

export function LibraryTextPreviewDialog({
  item,
  onOpenChange,
  onAddToCanvas,
}: LibraryTextPreviewDialogProps): ReactElement {
  const { messages } = useLocale();
  const { copyState, copyText } = useTransientCopy(item?.id);

  return (
    <Dialog open={Boolean(item)} onOpenChange={onOpenChange}>
      <DialogContent
        size="default"
        className="flex w-[min(520px,100%)] flex-col overflow-hidden p-0"
        data-testid="library-text-preview-dialog"
        onEscapeDismiss={() => onOpenChange(false)}
      >
        <DialogHeader
          className="flex-none px-5 pt-4 pb-3"
          closeLabel={messages.libraryTextPreviewCloseAriaLabel()}
          onClose={() => onOpenChange(false)}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <DialogTitle className="m-0 text-[15px] font-semibold">
                {item?.name || messages.libraryScriptTextFallback()}
              </DialogTitle>
              <DialogDescription className="mt-1 mb-0 text-xs leading-normal text-ink-muted">
                {messages.libraryTextPreviewDescription()}
              </DialogDescription>
            </div>
            {item?.text_body ? (
              <div className="flex flex-none items-center gap-2">
                {copyState === "failed" ? (
                  <span className="text-[11px] text-status-failed" role="alert">
                    {messages.viewerMetaCopyFailed()}
                  </span>
                ) : null}
                <Button
                  variant="secondary"
                  size="xs"
                  className="flex-none gap-1 px-2.5"
                  onClick={() => {
                    if (item.text_body) void copyText(item.text_body);
                  }}
                >
                  {copyState === "copied" ? <Check size={12} /> : <Copy size={12} />}
                  <span>
                    {copyState === "copied"
                      ? messages.libraryActionCopied()
                      : messages.libraryActionCopyText()}
                  </span>
                </Button>
              </div>
            ) : null}
          </div>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-5 pb-3.5">
          <div className="library-text-preview-body library-scroll scroll-fade-bottom m-0 min-h-0 max-h-[min(520px,calc(100vh-180px))] overflow-auto rounded-md border border-border-subtle bg-input p-3.5 font-sans text-[12.5px] leading-[1.65] break-words text-ink-secondary">
            {item?.text_body?.trim() ? (
              <MarkdownPreview source={item.text_body} />
            ) : (
              <p className="m-0 text-xs text-ink-muted">{messages.libraryEmptyScriptText()}</p>
            )}
          </div>
        </div>
        <footer className="flex flex-none justify-end gap-2 border-t border-border-subtle bg-base px-5 py-3">
          <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
            {messages.sharedActionClose()}
          </Button>
          {item && onAddToCanvas ? (
            <Button
              variant="primary"
              size="md"
              className="px-5"
              onClick={() => {
                onOpenChange(false);
                onAddToCanvas(item);
              }}
            >
              {messages.libraryActionAddToCanvas()}
            </Button>
          ) : null}
        </footer>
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
  const { copyState, copyText } = useTransientCopy(prompt);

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

  return (
    <Dialog open={Boolean(prompt)} onOpenChange={onOpenChange}>
      <DialogContent
        size="default"
        className="flex flex-col overflow-hidden p-0"
        data-testid="saved-prompt-detail-dialog"
        onEscapeDismiss={() => onOpenChange(false)}
      >
        <DialogHeader
          className="flex-none px-5 pt-4 pb-3"
          closeLabel={messages.libraryPromptDetailCloseAriaLabel()}
          onClose={() => onOpenChange(false)}
        >
          <DialogTitle className="m-0 text-[15px] font-semibold">
            {prompt?.name || messages.librarySavedPromptFallback()}
          </DialogTitle>
          <DialogDescription className="mt-1 mb-0 text-xs leading-normal text-ink-muted">
            {messages.libraryPromptDetailDescription()}
          </DialogDescription>
        </DialogHeader>
        <div className="library-scroll scroll-fade-bottom min-h-0 flex-1 overflow-y-auto px-5 pb-3.5">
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
                    <div className="flex flex-none items-center gap-2">
                      {copyState === "failed" ? (
                        <span className="text-[11px] text-status-failed" role="alert">
                          {messages.viewerMetaCopyFailed()}
                        </span>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="xs"
                        className="gap-1 px-2.5"
                        onClick={() => {
                          if (hasPromptContent) void copyText(promptDisplayText);
                        }}
                      >
                        {copyState === "copied" ? <Check size={12} /> : <Copy size={12} />}
                        <span>
                          {copyState === "copied"
                            ? messages.libraryActionCopied()
                            : messages.libraryActionCopy()}
                        </span>
                      </Button>
                    </div>
                  ) : null}
                </div>
                <pre
                  className="library-scroll m-0 max-h-[200px] overflow-auto rounded-sm bg-input p-2.5 font-mono text-[11px] leading-[1.6] break-words whitespace-pre-wrap text-ink-secondary"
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
                          className="h-8 w-[38px] flex-none ring-1 ring-border-strong [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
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
        </div>
        <footer className="flex flex-none justify-end gap-2 border-t border-border-subtle bg-base px-5 py-3">
          <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
            {messages.sharedActionClose()}
          </Button>
          {prompt && onApply ? (
            <Button
              variant="primary"
              size="md"
              className="px-5"
              data-testid="saved-prompt-detail-apply"
              onClick={() => onApply(prompt)}
            >
              {resolvedApplyLabel}
            </Button>
          ) : null}
        </footer>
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
        size="compact"
        className="flex flex-col gap-3.5"
        data-testid="library-delete-dialog"
        disableEscapeDismiss={deleting}
        onEscapeDismiss={onCancel}
      >
        <DialogHeader
          closeLabel={messages.libraryDeleteCloseAriaLabel()}
          closeDisabled={deleting}
          onClose={onCancel}
        >
          <DialogTitle className="m-0 text-[15px] font-semibold">
            {pendingDelete?.kind === "folder"
              ? messages.libraryDeleteEmptyFolderTitle()
              : messages.libraryConfirmDelete()}
          </DialogTitle>
          <DialogDescription className="mt-1 mb-0 text-xs leading-normal text-ink-muted">
            {messages.libraryDeleteConfirmDescription(pendingDelete?.name ?? "")}
          </DialogDescription>
        </DialogHeader>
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
        className="group flex min-h-12 w-full cursor-pointer items-center gap-2.5 rounded-sm border-0 bg-interactive-subtle px-2.5 py-2 text-left text-inherit font-inherit transition-[background-color,box-shadow,color] duration-150 ease-optical hover:bg-interactive-rest hover:ring-1 hover:ring-inset hover:ring-rim-focused"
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

function resolveTier2Copy(
  usages: readonly AssetUsage[],
  assetName: string,
  messages: ReturnType<typeof useLocale>["messages"],
): { title: string; description: string; confirmLabel: string } {
  let hasMetadata = false;
  let hasDerivation = false;
  for (const entry of usages) {
    if (entry.kind === "derivation_input") hasDerivation = true;
    else hasMetadata = true;
  }
  if (hasMetadata && hasDerivation) {
    return {
      title: messages.libraryUsageDetachMixedTitle(),
      description: messages.libraryUsageDetachMixedDescription(assetName),
      confirmLabel: messages.libraryUsageConfirmDetachMixed(),
    };
  }
  if (hasDerivation) {
    return {
      title: messages.libraryUsageDetachDerivationTitle(),
      description: messages.libraryUsageDetachDerivationDescription(assetName),
      confirmLabel: messages.libraryUsageConfirmDetachDerivation(),
    };
  }
  return {
    title: messages.libraryUsageDetachTitle(),
    description: messages.libraryUsageDetachDescription(assetName),
    confirmLabel: messages.libraryUsageConfirmDetach(),
  };
}

function derivationSourceRoleLabel(sourceAssetKind: string): string {
  const messages = activeMessages();
  switch (sourceAssetKind) {
    case "image":
      return messages.viewerDerivationRoleSource();
    case "video":
      return messages.viewerDerivationRoleSourceVideo();
    case "audio":
      return messages.viewerDerivationRoleSourceAudio();
    default:
      return messages.viewerDerivationRoleSourceMedia();
  }
}

function tier2SlotLabel(entry: AssetUsage, sourceAssetKind: string): string {
  const messages = activeMessages();
  if (entry.kind === "derivation_input") {
    const match = /^derivation_input:(\d+):(.*)$/.exec(entry.location);
    if (!match) return messages.libraryUsageDerivationSourceFallback();
    const role = match[2] || "source";
    const localizedRole =
      role === "source" ? derivationSourceRoleLabel(sourceAssetKind) : roleLabel(role);
    return messages.libraryUsageSlotRole(Number(match[1]) + 1, localizedRole);
  }
  const match = /^metadata_input:(\d+):(.*)$/.exec(entry.location);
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
    case "local_media_job_input":
      return messages.libraryUsageKindLocalMediaJobInput();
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
  const frozenNodeName = entry.node_name?.trim();
  if (frozenNodeName) return frozenNodeName;
  if (entry.kind === "local_media_job_input") return usageKindLabel(entry.kind);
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

export function LibraryErrorBanner({
  error,
  loadError,
  onClearError,
}: {
  error: LibraryErrorState;
  loadError: string;
  onClearError: (matcher?: (current: LibraryErrorState) => boolean) => void;
}): ReactElement | null {
  const { messages } = useLocale();
  useEffect(() => {
    if (error?.kind !== "local" || error.message !== "drop-design-sheet-blank") return;
    const timer = window.setTimeout(() => {
      onClearError(
        (current) => current?.kind === "local" && current.message === "drop-design-sheet-blank",
      );
    }, DEFAULT_CANVAS_NOTICE_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [error, onClearError]);

  const text = libraryErrorText(error) || loadError;
  if (!text) return null;
  return (
    <div
      className="flex items-center justify-between gap-2 rounded-sm border border-status-failed-border bg-status-failed-soft px-3 py-2 text-xs leading-normal text-status-failed"
      role="alert"
      data-testid="library-error"
    >
      <span className="min-w-0 flex-1">{text}</span>
      {error && !loadError ? (
        <button
          type="button"
          className="grid size-5 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-status-failed opacity-80 transition-opacity duration-150 ease-optical hover:opacity-100"
          data-testid="library-error-dismiss"
          aria-label={messages.sharedActionClose()}
          onClick={() => onClearError()}
        >
          <XIcon size={12} />
        </button>
      ) : null}
    </div>
  );
}
