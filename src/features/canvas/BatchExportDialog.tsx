import { useId, useState, type ReactElement, type RefObject } from "react";
import type { BatchExportResult, BatchExportSource } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import {
  AudioLines,
  Check,
  CircleAlert,
  FileText,
  Film,
  FolderOpen,
  ImageIcon,
  LoaderCircle,
} from "@/components/ui/icons";
import { formatApiError, formatErrorCode } from "@/lib/errorMessages";
import { formatByteSize, formatDimensions, formatDuration } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  BATCH_EXPORT_ASSET_KIND_ORDER,
  BATCH_EXPORT_KIND_ORDER,
  type BatchExportItem,
  type BatchExportKind,
  type BatchExportKindFilter,
} from "./batchExportState";
import type { CanvasTextSaver } from "./canvasStore";
import type { TextEditorHandle } from "./TextEditor";
import { useBatchExport } from "./useBatchExport";

type ActiveMessages = ReturnType<typeof useLocale>["messages"];

export interface BatchExportDialogProps {
  open: boolean;
  projectID: string;
  initialSelectedNodeIDs?: readonly string[];
  textEditorRef: RefObject<TextEditorHandle | null>;
  textSaver: CanvasTextSaver;
  onClose: () => void;
}

function filterTabClass(active: boolean): string {
  return cn(
    "relative inline-flex h-[32px] cursor-pointer items-center border-0 bg-transparent px-0.5 text-xs whitespace-nowrap transition-colors duration-150 ease-optical motion-reduce:transition-none",
    active
      ? "font-semibold text-ink-primary after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-t-micro after:bg-ink-primary after:content-['']"
      : "font-medium text-ink-muted hover:text-ink-primary",
  );
}

function kindLabel(kind: BatchExportKind, messages: ActiveMessages): string {
  switch (kind) {
    case "video":
      return messages.sharedMediaKindVideo();
    case "image":
      return messages.sharedMediaKindImage();
    case "audio":
      return messages.sharedMediaKindAudio();
    case "text":
      return messages.sharedMediaKindText();
  }
}

function kindIcon(kind: BatchExportKind): ReactElement {
  switch (kind) {
    case "video":
      return <Film size={15} aria-hidden="true" />;
    case "image":
      return <ImageIcon size={15} aria-hidden="true" />;
    case "audio":
      return <AudioLines size={15} aria-hidden="true" />;
    case "text":
      return <FileText size={15} aria-hidden="true" />;
  }
}

function formatItemFacts(item: BatchExportItem, messages: ActiveMessages): string {
  const parts: string[] = [kindLabel(item.kind, messages)];
  if (item.kind === "text") {
    if (item.textPreview) parts.push(item.textPreview);
    return parts.join(" · ");
  }
  const dims = formatDimensions(item.widthPx, item.heightPx);
  if (dims) parts.push(dims);
  if (item.durationMS > 0) parts.push(formatDuration(item.durationMS));
  if (item.sizeBytes > 0) parts.push(formatByteSize(item.sizeBytes));
  return parts.join(" · ");
}

function resultHeading(
  result: BatchExportResult | null,
  fatalErrorCause: unknown,
  messages: ActiveMessages,
): string {
  if (fatalErrorCause || !result) return messages.batchExportResultFailedTitle();
  if (result.cancelled_count > 0 && result.exported_count === 0) {
    return messages.batchExportResultCancelledTitle();
  }
  if (result.failed_count > 0 || result.cancelled_count > 0) {
    return result.exported_count > 0
      ? messages.batchExportResultPartialTitle()
      : messages.batchExportResultFailedTitle();
  }
  return messages.batchExportResultSuccessTitle();
}

function BatchExportThumbnail({ item }: { item: BatchExportItem }): ReactElement {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = item.thumbnailURL || (item.kind === "image" ? item.mediaURL : "");

  if (item.kind === "image" && src && src !== failedSrc) {
    return (
      <img
        src={src}
        alt=""
        draggable={false}
        decoding="async"
        loading="lazy"
        className="block size-full object-cover"
        onError={() => setFailedSrc(src)}
      />
    );
  }
  if (item.kind === "video") {
    if (item.thumbnailURL && item.thumbnailURL !== failedSrc) {
      return (
        <img
          src={item.thumbnailURL}
          alt=""
          draggable={false}
          decoding="async"
          loading="lazy"
          className="block size-full object-cover"
          onError={() => setFailedSrc(item.thumbnailURL ?? null)}
        />
      );
    }
    if (item.mediaURL) {
      return (
        <video
          src={item.mediaURL}
          muted
          playsInline
          preload="metadata"
          className="block size-full object-cover"
          aria-hidden="true"
        />
      );
    }
  }
  return (
    <span className="grid size-full place-items-center text-ink-secondary">
      {kindIcon(item.kind)}
    </span>
  );
}

interface BatchExportRowProps {
  item: BatchExportItem;
  selected: boolean;
  duplicateOf: BatchExportItem | undefined;
  onToggle: (itemID: string) => void;
}

function renderTrailingStatus(
  item: BatchExportItem,
  selected: boolean,
  duplicateOf: BatchExportItem | undefined,
  messages: ActiveMessages,
): ReactElement | null {
  if (duplicateOf) {
    const duplicateOwnerName =
      duplicateOf.name || duplicateOf.suggestedFileName || messages.batchExportUntitledFallback();
    return (
      <Chip
        variant="warning"
        size="xs"
        data-testid={`batch-export-dup-${item.id}`}
        title={messages.batchExportDuplicateOfHint(duplicateOwnerName)}
      >
        {messages.batchExportDuplicateHint()}
      </Chip>
    );
  }
  if (selected) {
    return (
      <span
        className="max-w-[168px] truncate font-mono text-[11px] text-ink-secondary"
        title={item.suggestedFileName}
      >
        {item.suggestedFileName}
      </span>
    );
  }
  return null;
}

function BatchExportRow({
  item,
  selected,
  duplicateOf,
  onToggle,
}: BatchExportRowProps): ReactElement {
  const { messages } = useLocale();
  const checkboxID = useId();
  const displayName = item.name || item.suggestedFileName || messages.batchExportUntitledFallback();

  return (
    <li
      data-export-item-id={item.id}
      className={cn(
        "flex min-w-0 items-center gap-2.5 rounded-md border px-2.5 py-2 transition-colors duration-150 ease-optical motion-reduce:transition-none",
        selected
          ? "border-border-strong bg-interactive-rest"
          : "border-border-subtle bg-interactive-subtle hover:border-border-strong hover:bg-interactive-rest",
      )}
    >
      <Checkbox
        id={checkboxID}
        checked={selected}
        data-testid={`batch-export-check-${item.id}`}
        onCheckedChange={() => onToggle(item.id)}
      />
      <label
        htmlFor={checkboxID}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5"
      >
        <span className="size-10 shrink-0 overflow-hidden rounded-sm border border-rim-resting bg-sunken">
          <BatchExportThumbnail item={item} />
        </span>
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold text-ink-primary">
              {displayName}
            </span>
            {item.hasMetadata ? (
              <Chip variant="subtle" size="xs" className="shrink-0">
                {messages.batchExportGeneratedBadge()}
              </Chip>
            ) : null}
            {(item.source === "project_assets" || item.versionCount > 1) &&
            item.versionNumber > 0 ? (
              <Chip variant="subtle" size="xs" tabular className="shrink-0">
                {messages.sharedVersionBadge(item.versionNumber)}
              </Chip>
            ) : null}
          </span>
          <span className="truncate text-[11px] text-ink-muted tabular-nums">
            {formatItemFacts(item, messages)}
          </span>
        </span>
      </label>
      <span className="flex shrink-0 items-center gap-2 text-right">
        {renderTrailingStatus(item, selected, duplicateOf, messages)}
      </span>
    </li>
  );
}

export function BatchExportDialog(props: BatchExportDialogProps): ReactElement {
  const { open } = props;
  const { messages } = useLocale();
  const controller = useBatchExport(props);
  const { phase, dedupPlan, progressTracker, result, fatalErrorCause, targetDir } = controller;

  const availableKinds =
    controller.activeSource === "project_assets"
      ? BATCH_EXPORT_ASSET_KIND_ORDER
      : BATCH_EXPORT_KIND_ORDER;
  const kindFilters: Array<[BatchExportKindFilter, string]> = [
    ["all", messages.batchExportFilterAll()],
    ...availableKinds.map((kind): [BatchExportKindFilter, string] => [
      kind,
      kindLabel(kind, messages),
    ]),
  ];

  const loadErrorText = controller.loadErrorCause
    ? formatApiError(
        controller.loadErrorCause,
        "general",
        controller.loadErrorKind === "flush"
          ? messages.batchExportFlushFailed()
          : messages.batchExportLoadFailed(),
      )
    : "";

  const actionErrorText = controller.actionErrorCause
    ? formatApiError(
        controller.actionErrorCause,
        "general",
        controller.actionErrorKind === "flush"
          ? messages.batchExportFlushFailed()
          : messages.errExportFailed(),
      )
    : "";

  const openFolderErrorText = controller.openFolderErrorCause
    ? formatApiError(
        controller.openFolderErrorCause,
        "general",
        messages.batchExportOpenFolderFailed(),
      )
    : "";

  const progress = progressTracker?.progress ?? null;
  const progressTotal = progress?.total ?? dedupPlan.plannedFileCount;
  const progressCompleted = progress?.completed ?? 0;
  const progressPercent =
    progressTotal > 0 ? Math.min(100, Math.round((progressCompleted / progressTotal) * 100)) : 0;

  const exportedItems = result?.items.filter((item) => item.status === "exported") ?? [];
  const issueItems =
    result?.items.filter((item) => item.status === "failed" || item.status === "cancelled") ?? [];
  const showBackToList = Boolean(fatalErrorCause || issueItems.length > 0);

  let dialogTitle = messages.batchExportDialogTitle();
  if (phase === "running") dialogTitle = messages.batchExportRunningTitle();
  else if (phase === "result") dialogTitle = resultHeading(result, fatalErrorCause, messages);

  let selectBody: ReactElement;
  if (controller.loadPhase === "loading") {
    selectBody = (
      <div className="flex min-h-[200px] items-center justify-center gap-2 text-xs text-ink-secondary">
        <LoaderCircle className="spin" size={16} aria-hidden="true" />
        <span>{messages.batchExportLoadingCandidates()}</span>
      </div>
    );
  } else if (controller.loadPhase === "error") {
    selectBody = (
      <div
        role="alert"
        className="flex min-h-[200px] flex-col items-center justify-center gap-3 rounded-lg border border-status-failed-border bg-status-failed-soft px-4 py-6 text-center"
      >
        <span className="flex items-center gap-2 text-xs font-medium text-status-failed">
          <CircleAlert size={15} aria-hidden="true" />
          <span>{loadErrorText}</span>
        </span>
        <Button
          variant="secondary"
          size="sm"
          data-testid="batch-export-retry-load"
          onClick={() => void controller.reload()}
        >
          {messages.batchExportRetry()}
        </Button>
      </div>
    );
  } else if (controller.items.length === 0) {
    selectBody = (
      <div
        data-testid="batch-export-empty"
        className="flex min-h-[200px] items-center justify-center rounded-lg border border-dashed border-border-subtle px-4 text-center text-xs text-ink-muted"
      >
        {controller.activeSource === "project_assets"
          ? messages.batchExportEmptyAssets()
          : messages.batchExportEmptyCanvas()}
      </div>
    );
  } else if (controller.visibleItems.length === 0) {
    selectBody = (
      <div className="flex min-h-[200px] flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border-subtle px-4 text-center text-xs text-ink-muted">
        <span>{messages.batchExportEmptyFiltered()}</span>
        <Button variant="secondary" size="sm" onClick={controller.resetFilters}>
          {messages.batchExportShowAll()}
        </Button>
      </div>
    );
  } else {
    selectBody = (
      <>
        {controller.showEmptySelectionHint ? (
          <div
            role="status"
            data-testid="batch-export-empty-selection-hint"
            className="mb-2.5 flex items-center gap-2 rounded-md border border-status-warning-border bg-status-warning-soft px-3 py-2 text-xs text-status-warning"
          >
            <CircleAlert size={14} className="shrink-0" aria-hidden="true" />
            <span>{messages.batchExportEmptySelectionHint()}</span>
          </div>
        ) : null}
        <ul className="m-0 grid list-none gap-1.5 p-0" data-testid="batch-export-list">
          {controller.visibleItems.map((item) => (
            <BatchExportRow
              key={item.id}
              item={item}
              selected={controller.selectedIDs.has(item.id)}
              duplicateOf={dedupPlan.duplicateOfByID.get(item.id)}
              onToggle={controller.toggleItem}
            />
          ))}
        </ul>
      </>
    );
  }

  let resultBody: ReactElement | null = null;
  if (fatalErrorCause) {
    resultBody = (
      <div
        role="alert"
        className="flex flex-col gap-2 rounded-lg border border-status-failed-border bg-status-failed-soft px-3.5 py-3 text-xs text-status-failed"
      >
        <span className="flex items-center gap-2 font-medium">
          <CircleAlert size={14} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {formatApiError(fatalErrorCause, "general", messages.errExportFailed())}
          </span>
        </span>
        {targetDir ? (
          <code className="select-text break-all font-mono text-[11px] text-status-failed/80">
            {targetDir}
          </code>
        ) : null}
      </div>
    );
  } else if (result) {
    resultBody = (
      <>
        <div className="flex flex-wrap items-center gap-2">
          {result.exported_count > 0 ? (
            <Chip variant="done" size="sm" tabular>
              {messages.batchExportResultExportedCount(result.exported_count)}
            </Chip>
          ) : null}
          {result.deduped_count > 0 ? (
            <Chip variant="subtle" size="sm" tabular>
              {messages.batchExportResultDedupedCount(result.deduped_count)}
            </Chip>
          ) : null}
          {result.failed_count > 0 ? (
            <Chip variant="danger" size="sm" tabular>
              {messages.batchExportResultFailedCount(result.failed_count)}
            </Chip>
          ) : null}
          {result.cancelled_count > 0 ? (
            <Chip variant="warning" size="sm" tabular>
              {messages.batchExportResultCancelledCount(result.cancelled_count)}
            </Chip>
          ) : null}
        </div>

        {result.target_dir ? (
          <div className="grid gap-1 rounded-md border border-border-subtle bg-sunken px-3 py-2.5">
            <span className="text-[11px] font-medium text-ink-muted">
              {messages.batchExportResultDirectoryLabel()}
            </span>
            <code className="select-text break-all font-mono text-xs text-ink-secondary">
              {result.target_dir}
            </code>
          </div>
        ) : null}

        {issueItems.length > 0 ? (
          <section className="grid gap-1.5">
            <h3 className="m-0 text-xs font-semibold text-ink-secondary">
              {messages.batchExportResultIssuesLabel()}
            </h3>
            <ul className="m-0 grid list-none gap-1.5 p-0">
              {issueItems.map((item) => (
                <li
                  key={item.id}
                  className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 rounded-md border border-status-failed-border bg-status-failed-soft px-3 py-2 text-xs"
                >
                  <span className="truncate font-medium text-ink-primary">
                    {item.display_name || item.id}
                  </span>
                  <span className="text-[11px] text-status-failed">
                    {formatErrorCode(
                      item.error_code ?? "export_failed",
                      item.error_params,
                      messages.errExportFailed(),
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {exportedItems.length > 0 ? (
          <section className="grid gap-1.5">
            <h3 className="m-0 text-xs font-semibold text-ink-secondary">
              {messages.batchExportResultFilesLabel()}
            </h3>
            <ul className="m-0 grid list-none gap-1 p-0">
              {exportedItems.map((item) => (
                <li
                  key={item.id}
                  className="flex min-w-0 items-center gap-2 rounded-md border border-border-subtle bg-interactive-subtle px-3 py-1.5 text-xs"
                >
                  <Check size={13} className="shrink-0 text-status-done" aria-hidden="true" />
                  <code className="min-w-0 select-text truncate font-mono text-xs text-ink-primary">
                    {item.file_name || item.display_name}
                  </code>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) controller.requestClose();
      }}
    >
      <DialogContent
        size="wide"
        disableEscapeDismiss={controller.isRunning}
        data-testid="batch-export-dialog"
        className="flex min-h-[360px] max-w-[820px] flex-col"
      >
        <DialogHeader
          className="shrink-0 border-b border-border-subtle px-5 py-3.5"
          closeLabel={messages.batchExportCloseAriaLabel()}
          closeDisabled={controller.isRunning}
          onClose={controller.requestClose}
        >
          <DialogTitle className="text-[15px] font-semibold text-ink-primary">
            {dialogTitle}
          </DialogTitle>
        </DialogHeader>

        {phase === "select" ? (
          <>
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-5 py-2.5">
              <Tabs
                value={controller.activeSource}
                onValueChange={(value) => {
                  if (value === "canvas_nodes" || value === "project_assets") {
                    controller.setActiveSource(value as BatchExportSource);
                  }
                }}
              >
                <TabsList variant="segmented" aria-label={messages.batchExportSourceAriaLabel()}>
                  <TabsTab value="canvas_nodes" data-testid="batch-export-source-canvas">
                    {messages.batchExportSourceCanvas()}
                  </TabsTab>
                  <TabsTab value="project_assets" data-testid="batch-export-source-assets">
                    {messages.batchExportSourceAssets()}
                  </TabsTab>
                </TabsList>
              </Tabs>
            </div>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border-subtle px-5 pt-1">
              <div
                className="flex flex-wrap items-center gap-3.5"
                role="group"
                aria-label={messages.batchExportFilterKindAriaLabel()}
              >
                {kindFilters.map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    data-testid={`batch-export-kind-${value}`}
                    className={filterTabClass(controller.kindFilter === value)}
                    aria-pressed={controller.kindFilter === value}
                    onClick={() => controller.setKindFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 pb-1.5">
                <button
                  type="button"
                  data-testid="batch-export-generated-only"
                  className="effort-level-pill"
                  aria-pressed={controller.onlyGenerated}
                  onClick={() => controller.setOnlyGenerated((current) => !current)}
                >
                  <Check size={11} className="effort-level-pill-check" aria-hidden="true" />
                  <span>{messages.batchExportFilterGeneratedOnly()}</span>
                </button>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="batch-export-toggle-visible"
                  disabled={
                    controller.loadPhase !== "ready" || controller.visibleItems.length === 0
                  }
                  onClick={controller.toggleVisible}
                >
                  {controller.allVisibleSelected
                    ? messages.batchExportDeselectAllVisible()
                    : messages.batchExportSelectAllVisible()}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="batch-export-clear-selection"
                  disabled={controller.loadPhase !== "ready" || controller.selectedIDs.size === 0}
                  onClick={controller.clearSelection}
                >
                  {messages.batchExportClearSelection()}
                </Button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-5 py-3">
              {selectBody}
            </div>

            {actionErrorText ? (
              <div
                role="alert"
                className="mx-5 mb-2 flex shrink-0 items-center gap-2 rounded-md border border-status-failed-border bg-status-failed-soft px-3 py-2 text-xs text-status-failed"
              >
                <CircleAlert size={14} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{actionErrorText}</span>
              </div>
            ) : null}

            <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border-subtle px-5 py-3">
              <div
                className="flex flex-wrap items-center gap-2 text-xs tabular-nums"
                data-testid="batch-export-summary"
              >
                <span className="font-medium text-ink-primary">
                  {messages.batchExportSummaryPlanned(dedupPlan.plannedFileCount)}
                </span>
                {dedupPlan.dedupedCount > 0 ? (
                  <Chip variant="warning" size="xs" tabular>
                    {messages.batchExportSummaryDeduped(dedupPlan.dedupedCount)}
                  </Chip>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="md" onClick={controller.requestClose}>
                  {messages.batchExportCancel()}
                </Button>
                <Button
                  variant="primary"
                  size="md"
                  data-testid="batch-export-submit"
                  disabled={
                    controller.loadPhase !== "ready" ||
                    controller.choosingDirectory ||
                    dedupPlan.plannedFileCount === 0
                  }
                  onClick={() => void controller.startExport()}
                >
                  {messages.batchExportChooseAndExport(dedupPlan.plannedFileCount)}
                </Button>
              </div>
            </footer>
          </>
        ) : null}

        {phase === "running" ? (
          <>
            <div
              data-testid="batch-export-running"
              className="flex min-h-[220px] flex-1 flex-col justify-center gap-4 px-5 py-8"
            >
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="flex min-w-0 items-center gap-2 text-ink-primary">
                  <LoaderCircle className="spin shrink-0" size={14} aria-hidden="true" />
                  <span className="truncate">
                    {progress?.current_name
                      ? messages.batchExportCurrentFile(progress.current_name)
                      : messages.batchExportPreparing()}
                  </span>
                </span>
                <span className="shrink-0 font-mono text-ink-secondary tabular-nums">
                  {progressCompleted} / {progressTotal}
                </span>
              </div>
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={progressTotal}
                aria-valuenow={progressCompleted}
                className="h-1.5 w-full overflow-hidden rounded-pill bg-interactive-active"
              >
                <div
                  className="h-full rounded-pill bg-status-running transition-[width] duration-150 ease-optical motion-reduce:transition-none"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
            </div>
            <footer className="flex shrink-0 items-center justify-end border-t border-border-subtle px-5 py-3">
              <Button
                variant="secondary"
                size="md"
                data-testid="batch-export-cancel-job"
                disabled={controller.cancelling}
                onClick={() => void controller.cancelExport()}
              >
                {controller.cancelling ? (
                  <>
                    <LoaderCircle className="spin" size={14} aria-hidden="true" />
                    <span>{messages.batchExportCancelling()}</span>
                  </>
                ) : (
                  messages.batchExportCancelJob()
                )}
              </Button>
            </footer>
          </>
        ) : null}

        {phase === "result" ? (
          <>
            <div
              data-testid="batch-export-result"
              className="min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-5 py-4"
            >
              {resultBody}

              {actionErrorText ? (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-md border border-status-failed-border bg-status-failed-soft px-3 py-2 text-xs text-status-failed"
                >
                  <CircleAlert size={14} className="shrink-0" aria-hidden="true" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{actionErrorText}</span>
                </div>
              ) : null}

              {openFolderErrorText ? (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-md border border-status-failed-border bg-status-failed-soft px-3 py-2 text-xs text-status-failed"
                >
                  <CircleAlert size={14} className="shrink-0" aria-hidden="true" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{openFolderErrorText}</span>
                </div>
              ) : null}
            </div>

            <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border-subtle px-5 py-3">
              <div>
                {result && result.exported_count > 0 ? (
                  <Button
                    variant="secondary"
                    size="md"
                    data-testid="batch-export-open-folder"
                    disabled={controller.openingFolder}
                    onClick={() => void controller.openExportFolder()}
                  >
                    <FolderOpen size={15} aria-hidden="true" />
                    <span>{messages.batchExportOpenFolder()}</span>
                  </Button>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {showBackToList ? (
                  <Button
                    variant="secondary"
                    size="md"
                    data-testid="batch-export-back"
                    disabled={controller.choosingDirectory}
                    onClick={controller.backToList}
                  >
                    {messages.batchExportBackToList()}
                  </Button>
                ) : null}
                {controller.canRetryNewDirectory ? (
                  <Button
                    variant={controller.canRetryFailed ? "secondary" : "primary"}
                    size="md"
                    data-testid="batch-export-retry-new-dir"
                    disabled={controller.choosingDirectory}
                    onClick={() => void controller.retryWithNewDirectory()}
                  >
                    {messages.batchExportRetryNewDirectory()}
                  </Button>
                ) : null}
                {controller.canRetryFailed ? (
                  <Button
                    variant="primary"
                    size="md"
                    data-testid="batch-export-retry-failed"
                    disabled={controller.choosingDirectory}
                    onClick={() => void controller.retryFailedItems()}
                  >
                    {messages.batchExportRetryFailed()}
                  </Button>
                ) : null}
                <Button
                  variant={
                    controller.canRetryFailed || controller.canRetryNewDirectory
                      ? "secondary"
                      : "primary"
                  }
                  size="md"
                  data-testid="batch-export-done"
                  disabled={controller.choosingDirectory}
                  onClick={controller.requestClose}
                >
                  {messages.batchExportDone()}
                </Button>
              </div>
            </footer>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
