import { useEffect, useState, type ReactElement } from "react";
import type { CandidateSummary, NodeVersion, TaskSummary } from "@/api/client";
import { VERSION_WAVEFORM_HEIGHTS } from "@/components/shared/MediaAssetVisual";
import { registerMediaConsumer, useManagedMediaElement } from "@/components/shared/managedMedia";
import { MediaScrubber } from "@/components/shared/MediaScrubber";
import { useMediaPlayback } from "@/components/shared/useMediaPlayback";
import {
  CandidateActionErrorInline,
  CandidateActionNoticeInline,
  TaskActionErrorNotice,
  TaskActionOutcomeNotice,
  taskActionButtonClassName,
} from "@/components/tasks/TaskFeedback";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import {
  Check,
  CircleAlert,
  CircleSlash2,
  LoaderCircle,
  Pause,
  Play,
  SquareArrowUpRight,
  TriangleAlert,
} from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import type { MediaKind } from "@/lib/mediaAssets";
import { mediaPosterThumbnailURL } from "@/lib/mediaAssets";
import {
  TASK_ACTION_LABELS,
  candidateActionKey,
  candidateStatusLabel,
  hasPendingCandidateAction,
  taskErrorMessage,
  taskWithoutRetryAction,
  type CandidateLevelAction,
  type TaskActionController,
  type TaskActionFailure,
  type TaskActionNotice,
} from "@/lib/taskState";
import { cn } from "@/lib/utils";
import type { ViewerPlaybackArbitrator } from "./useViewerBatchState";

export type ViewerGridScope = "batch" | "all";

export type ViewerGridEntry =
  | { readonly kind: "version"; readonly key: string; readonly version: NodeVersion }
  | { readonly kind: "placeholder"; readonly key: string; readonly candidate: CandidateSummary };

export function buildViewerBatchGridItems(
  versions: readonly NodeVersion[],
  batchTask: TaskSummary | null,
): ViewerGridEntry[] {
  if (!batchTask || batchTask.requested_count <= 1) return [];
  const batchVersions = versions
    .filter((version) => version.task_id === batchTask.id)
    .sort((left, right) => {
      if (left.version_number !== right.version_number) {
        return left.version_number - right.version_number;
      }
      return left.candidate_index - right.candidate_index;
    });
  const archivedVersionIDs = new Set(batchVersions.map((version) => version.id));
  const archivedCandidateIndices = new Set(batchVersions.map((version) => version.candidate_index));

  const entries: ViewerGridEntry[] = batchVersions.map((version) => ({
    kind: "version",
    key: `v:${version.id}`,
    version,
  }));
  for (const candidate of [...batchTask.candidates].sort(
    (left, right) => left.candidate_index - right.candidate_index,
  )) {
    if (
      (candidate.version_id && archivedVersionIDs.has(candidate.version_id)) ||
      archivedCandidateIndices.has(candidate.candidate_index)
    ) {
      continue;
    }
    if (candidate.status === "succeeded") continue;
    entries.push({ kind: "placeholder", key: `c:${candidate.id}`, candidate });
  }
  return entries;
}

interface MediaViewerGridProps {
  kind: MediaKind;
  scope: ViewerGridScope;
  hasBatchScope: boolean;
  batchTask: TaskSummary | null;
  batchItems: readonly ViewerGridEntry[];
  allVersions: readonly NodeVersion[];
  previewVersionID: string;
  selectedVersionID: string;
  taskLocked: boolean;
  nodeAvailable?: boolean;
  taskControl?: TaskActionController;
  canSelectVersion: boolean;
  canBranchVersion: boolean;
  switchingVersionID: string | null;
  branchingVersionID: string | null;
  arbitrator: ViewerPlaybackArbitrator;
  onScopeChange: (scope: ViewerGridScope) => void;
  onSelectVersion: (version: NodeVersion) => void;
  onOpenSingle: (version: NodeVersion) => void;
  onUseVersion: (version: NodeVersion) => void;
  onBranchVersion: (version: NodeVersion) => void;
}

export function MediaViewerGrid({
  kind,
  scope,
  hasBatchScope,
  batchTask,
  batchItems,
  allVersions,
  previewVersionID,
  selectedVersionID,
  taskLocked,
  nodeAvailable = true,
  taskControl,
  canSelectVersion,
  canBranchVersion,
  switchingVersionID,
  branchingVersionID,
  arbitrator,
  onScopeChange,
  onSelectVersion,
  onOpenSingle,
  onUseVersion,
  onBranchVersion,
}: MediaViewerGridProps): ReactElement {
  const { messages } = useLocale();
  const effectiveScope: ViewerGridScope = hasBatchScope ? scope : "all";
  const items: ViewerGridEntry[] =
    effectiveScope === "batch"
      ? [...batchItems]
      : allVersions.map((version) => ({ kind: "version", key: `v:${version.id}`, version }));
  const gridRowsClass =
    items.length >= 3
      ? "grid-rows-[repeat(2,minmax(156px,1fr))] auto-rows-[minmax(156px,1fr)]"
      : "grid-rows-[minmax(156px,1fr)] auto-rows-[minmax(156px,1fr)]";
  const inBatchControlScope = effectiveScope === "batch" && Boolean(batchTask && taskControl);
  const taskPending = batchTask ? taskControl?.pendingTaskActions[batchTask.id] : undefined;
  const anyCandidateBusy =
    batchTask && taskControl
      ? hasPendingCandidateAction(batchTask.id, taskControl.pendingCandidateActions)
      : false;
  const showRetryFailed =
    inBatchControlScope && nodeAvailable && batchTask!.allowed_actions.includes("retry_failed");
  const taskActionError = inBatchControlScope
    ? taskControl!.taskActionErrors[batchTask!.id]
    : undefined;
  const taskActionNotice = inBatchControlScope
    ? taskControl!.taskActionNotices[batchTask!.id]
    : undefined;
  const showTaskFeedback = Boolean(taskActionError || taskActionNotice);
  const errorTask = batchTask ? taskWithoutRetryAction(batchTask, !nodeAvailable) : null;

  return (
    <div
      className="relative flex h-[min(68vh,600px)] min-h-[260px] min-w-0 flex-1 flex-col overflow-hidden bg-canvas"
      data-testid="media-viewer-grid"
      role="region"
      aria-label={messages.viewerGridAriaLabel()}
    >
      {hasBatchScope ? (
        <div
          className="absolute top-2.5 left-3 z-[8] flex max-w-[calc(100%-172px)] flex-wrap items-center gap-2"
          data-viewer-control="true"
        >
          <div
            className="inline-flex items-center gap-0.5 rounded-md border border-rim-resting bg-glass-hud p-[3px] shadow-hud-pill"
            role="tablist"
            aria-label={messages.viewerGridScopeAriaLabel()}
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveScope === "batch"}
              data-testid="viewer-grid-scope-batch"
              data-media-focus="outer"
              className={cn(
                "h-7 cursor-pointer rounded-sm border-0 px-2.5 text-[12px] font-medium whitespace-nowrap tabular-nums transition-[background-color,color] duration-150 ease-optical",
                effectiveScope === "batch"
                  ? "bg-interactive-strong text-ink-primary"
                  : "bg-transparent text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary",
              )}
              onClick={() => onScopeChange("batch")}
            >
              {messages.viewerGridScopeBatch(batchItems.length)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveScope === "all"}
              data-testid="viewer-grid-scope-all"
              data-media-focus="outer"
              className={cn(
                "h-7 cursor-pointer rounded-sm border-0 px-2.5 text-[12px] font-medium whitespace-nowrap tabular-nums transition-[background-color,color] duration-150 ease-optical",
                effectiveScope === "all"
                  ? "bg-interactive-strong text-ink-primary"
                  : "bg-transparent text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary",
              )}
              onClick={() => onScopeChange("all")}
            >
              {messages.viewerGridScopeAll(allVersions.length)}
            </button>
          </div>

          {showRetryFailed && batchTask && taskControl ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-[34px]! gap-1.5! rounded-pill! border! border-border-strong! bg-glass-hud! px-3! text-[12px]! leading-none font-semibold whitespace-nowrap text-ink-primary! shadow-hud-pill transition-[background-color,border-color,color,transform] duration-150 ease-optical active:scale-[0.97] enabled:hover:border-border-emphasis! enabled:hover:bg-well! disabled:cursor-wait disabled:opacity-50!"
              data-testid={`viewer-grid-retry-failed-${batchTask.id}`}
              data-media-focus="outer"
              aria-busy={taskPending === "retry_failed" || undefined}
              disabled={taskPending !== undefined || anyCandidateBusy}
              onClick={() => taskControl.onTaskAction("retry_failed", batchTask.id)}
            >
              {taskPending === "retry_failed" ? (
                <LoaderCircle className="spin" size={12} aria-hidden="true" />
              ) : null}
              {TASK_ACTION_LABELS.retry_failed}
            </Button>
          ) : null}
        </div>
      ) : null}

      {showTaskFeedback && batchTask && taskControl ? (
        <div
          className="flex flex-none flex-col gap-1.5 px-4 pt-14 pb-2"
          data-testid="viewer-grid-task-feedback"
        >
          {taskActionNotice ? (
            <TaskActionOutcomeNotice
              compact
              taskID={batchTask.id}
              notice={taskActionNotice}
              onDismiss={taskControl.onDismissTaskFeedback}
            />
          ) : null}
          {taskActionError && errorTask ? (
            <TaskActionErrorNotice
              compact
              task={errorTask}
              failure={taskActionError}
              pendingAction={taskPending}
              onRetry={taskControl.onTaskAction}
              onDismiss={taskControl.onDismissTaskFeedback}
            />
          ) : null}
        </div>
      ) : null}

      <div
        className={cn(
          "grid min-h-0 flex-1 grid-cols-2 gap-3 overflow-y-auto px-4 pb-4 max-[640px]:grid-cols-1 max-[640px]:grid-rows-none max-[640px]:auto-rows-[minmax(156px,1fr)]",
          showTaskFeedback ? "pt-1" : "pt-14",
          gridRowsClass,
        )}
        data-testid="media-viewer-grid-items"
      >
        {items.map((item) =>
          item.kind === "version" ? (
            <GridVersionTile
              key={item.key}
              kind={kind}
              version={item.version}
              previewed={item.version.id === previewVersionID}
              selected={item.version.id === selectedVersionID}
              taskLocked={taskLocked}
              canSelectVersion={canSelectVersion}
              canBranchVersion={canBranchVersion && Boolean(item.version.media?.media_url)}
              switching={switchingVersionID === item.version.id}
              switchBusy={switchingVersionID !== null}
              branching={branchingVersionID === item.version.id}
              branchBusy={branchingVersionID !== null}
              arbitrator={arbitrator}
              onSelect={() => onSelectVersion(item.version)}
              onOpenSingle={() => onOpenSingle(item.version)}
              onUse={() => onUseVersion(item.version)}
              onBranch={() => onBranchVersion(item.version)}
            />
          ) : (
            <GridPlaceholderTile
              key={item.key}
              candidate={item.candidate}
              batchTaskID={batchTask?.id ?? null}
              nodeAvailable={nodeAvailable}
              taskBusy={taskPending !== undefined}
              pendingAction={
                batchTask && taskControl
                  ? taskControl.pendingCandidateActions[
                      candidateActionKey(batchTask.id, item.candidate.candidate_index)
                    ]
                  : undefined
              }
              error={
                batchTask && taskControl
                  ? taskControl.candidateActionErrors[
                      candidateActionKey(batchTask.id, item.candidate.candidate_index)
                    ]
                  : undefined
              }
              notice={
                batchTask && taskControl
                  ? taskControl.candidateActionNotices[
                      candidateActionKey(batchTask.id, item.candidate.candidate_index)
                    ]
                  : undefined
              }
              onAction={taskControl?.onCandidateAction}
              onDismissFeedback={taskControl?.onDismissCandidateFeedback}
            />
          ),
        )}
      </div>
    </div>
  );
}

interface GridVersionTileProps {
  kind: MediaKind;
  version: NodeVersion;
  previewed: boolean;
  selected: boolean;
  taskLocked: boolean;
  canSelectVersion: boolean;
  canBranchVersion: boolean;
  switching: boolean;
  switchBusy: boolean;
  branching: boolean;
  branchBusy: boolean;
  arbitrator: ViewerPlaybackArbitrator;
  onSelect: () => void;
  onOpenSingle: () => void;
  onUse: () => void;
  onBranch: () => void;
}

function GridVersionTile({
  kind,
  version,
  previewed,
  selected,
  taskLocked,
  canSelectVersion,
  canBranchVersion,
  switching,
  switchBusy,
  branching,
  branchBusy,
  arbitrator,
  onSelect,
  onOpenSingle,
  onUse,
  onBranch,
}: GridVersionTileProps): ReactElement {
  const { messages } = useLocale();
  const media = version.media;

  return (
    <article
      className={cn(
        "group relative flex h-full min-h-0 min-w-0 cursor-pointer flex-col overflow-hidden rounded-sm border bg-sunken transition-[border-color,background-color] duration-150 ease-optical",
        previewed
          ? "border-ink-primary ring-1 ring-inset ring-ink-primary"
          : "border-rim-resting hover:border-border-strong",
      )}
      data-testid={`viewer-grid-tile-${version.id}`}
      data-version-id={version.id}
      data-selected={selected ? "true" : "false"}
      data-previewed={previewed ? "true" : "false"}
      data-media-focus="outer"
      tabIndex={0}
      aria-label={messages.sharedVersionAlt(version.version_number)}
      onClick={onSelect}
      onDoubleClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("button,input,[role='slider']")
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onOpenSingle();
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect();
        }
      }}
    >
      {kind === "audio" && media ? (
        <GridAudioTileMedia
          version={version}
          media={media}
          selected={selected}
          arbitrator={arbitrator}
        />
      ) : (
        <div className="relative min-h-0 w-full flex-1 overflow-hidden bg-canvas">
          {kind === "image" && media?.media_url ? (
            <img
              className="block size-full object-contain"
              src={media.media_url}
              alt={media.name || messages.sharedVersionAlt(version.version_number)}
              draggable={false}
              decoding="async"
            />
          ) : null}
          {kind === "video" && media?.media_url ? (
            <GridVideoTileMedia version={version} media={media} />
          ) : null}
        </div>
      )}

      <div className="flex min-h-[40px] flex-wrap items-center justify-between gap-2 border-t border-border-subtle bg-base px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="font-mono text-[11px] font-semibold text-ink-primary tabular-nums">
            {messages.sharedVersionBadge(version.version_number)}
          </span>
          {selected ? (
            <Chip
              size="xs"
              variant="status"
              className="h-auto bg-interactive-active px-1.5 py-px font-sans text-[11px] leading-tight text-ink-primary ring-0"
              data-testid={`viewer-grid-tile-selected-${version.id}`}
            >
              {messages.viewerVersionSelectedBadge()}
            </Chip>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {canBranchVersion ? (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              className="h-[24px] gap-1 rounded-pill! px-2 text-[11px] font-semibold"
              data-testid={`viewer-grid-branch-${version.id}`}
              aria-busy={branching || undefined}
              disabled={branchBusy}
              onClick={(event) => {
                event.stopPropagation();
                onBranch();
              }}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              {branching ? (
                <LoaderCircle className="spin" size={11} aria-hidden="true" />
              ) : (
                <SquareArrowUpRight size={11} aria-hidden="true" />
              )}
              <span>{messages.nodeCardBranchVersion()}</span>
            </Button>
          ) : null}
          {!selected && canSelectVersion ? (
            <Button
              type="button"
              variant="primary"
              size="xs"
              className="h-[24px] gap-1 rounded-pill! px-2 text-[11px] font-semibold"
              data-testid={`viewer-grid-use-${version.id}`}
              title={taskLocked ? messages.viewerGridTaskLockedSwitch() : undefined}
              aria-busy={switching || undefined}
              disabled={taskLocked || switchBusy}
              onClick={(event) => {
                event.stopPropagation();
                onUse();
              }}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              {switching ? (
                <LoaderCircle className="spin" size={11} aria-hidden="true" />
              ) : (
                <Check size={11} aria-hidden="true" />
              )}
              <span>{messages.viewerUseThisVersion()}</span>
            </Button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function GridVideoTileMedia({
  version,
  media,
}: {
  version: NodeVersion;
  media: NonNullable<NodeVersion["media"]>;
}): ReactElement {
  const { messages } = useLocale();
  const [failedPoster, setFailedPoster] = useState<string | null>(null);
  const poster = mediaPosterThumbnailURL(media);
  const alt = media.name || messages.sharedVersionAlt(version.version_number);

  if (poster && poster !== failedPoster) {
    return (
      <img
        className="block size-full object-contain"
        src={poster}
        alt={alt}
        draggable={false}
        decoding="async"
        onError={() => setFailedPoster(poster)}
      />
    );
  }
  return (
    <video
      className="block size-full bg-canvas object-contain"
      src={media.media_url}
      aria-label={alt}
      muted
      playsInline
      preload="metadata"
    />
  );
}

interface GridAudioTileMediaProps {
  version: NodeVersion;
  media: NonNullable<NodeVersion["media"]>;
  selected: boolean;
  arbitrator: ViewerPlaybackArbitrator;
}

function GridAudioTileMedia({
  version,
  media,
  selected,
  arbitrator,
}: GridAudioTileMediaProps): ReactElement {
  const { messages } = useLocale();
  const streamID = `grid:${version.id}`;
  const [element, setElement] = useState<HTMLAudioElement | null>(null);

  useManagedMediaElement(media.media_url, true, element);
  useEffect(() => registerMediaConsumer(media.media_url), [media.media_url]);
  useEffect(
    () => arbitrator.registerPause(streamID, () => element?.pause()),
    [arbitrator, element, streamID],
  );

  const playback = useMediaPlayback({
    mode: { kind: "coordinated", id: streamID, arbitrator },
    target: element,
    mediaURL: media.media_url,
    durationMs: media.duration_ms,
    failureMessage: messages.viewerMediaPlaybackFailed(),
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col justify-center gap-2.5 bg-panel px-3 py-2.5">
      <audio
        ref={setElement}
        className="pointer-events-none absolute size-0 opacity-0"
        aria-hidden="true"
        preload="metadata"
        {...playback.handlers}
      />
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          className="grid size-8 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink-primary p-0 text-ink-inverse transition-[background-color,transform] duration-150 ease-optical hover:bg-accent-hover active:scale-[0.94]"
          data-testid={`viewer-grid-audio-play-${version.id}`}
          data-media-focus="outer"
          aria-label={
            playback.paused
              ? messages.viewerAudioPlayAriaLabel()
              : messages.viewerAudioPauseAriaLabel()
          }
          onClick={(event) => {
            event.stopPropagation();
            playback.toggle();
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {playback.paused ? <Play size={14} variant="fill" /> : <Pause size={14} variant="fill" />}
        </button>
        <span
          className="flex h-7 min-w-0 flex-1 items-center justify-between gap-1"
          aria-hidden="true"
        >
          {VERSION_WAVEFORM_HEIGHTS.map((height, index) => (
            <span
              key={index}
              className={cn(
                "w-[3px] flex-none rounded-micro",
                selected || !playback.paused ? "bg-wave-played" : "bg-wave-unplayed",
              )}
              style={{ height: `${Math.min(24, height + 4)}px` }}
            />
          ))}
        </span>
      </div>
      <div
        className="flex min-w-0 items-center gap-2"
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <MediaScrubber
          testID={`viewer-grid-audio-scrubber-${version.id}`}
          label={messages.viewerAudioScrubberLabel()}
          value={playback.position}
          max={playback.duration}
          showTime
          onSeek={playback.seek}
        />
      </div>
      {playback.error ? (
        <p className="m-0 text-[11px] text-status-failed" role="alert">
          {playback.error}
        </p>
      ) : null}
    </div>
  );
}

interface GridPlaceholderTileProps {
  candidate: CandidateSummary;
  batchTaskID: string | null;
  nodeAvailable: boolean;
  taskBusy: boolean;
  pendingAction: CandidateLevelAction | undefined;
  error: TaskActionFailure | undefined;
  notice: TaskActionNotice | undefined;
  onAction: TaskActionController["onCandidateAction"] | undefined;
  onDismissFeedback: TaskActionController["onDismissCandidateFeedback"] | undefined;
}

function GridPlaceholderTile({
  candidate,
  batchTaskID,
  nodeAvailable,
  taskBusy,
  pendingAction,
  error,
  notice,
  onAction,
  onDismissFeedback,
}: GridPlaceholderTileProps): ReactElement {
  const { messages } = useLocale();
  const reason =
    candidate.status === "failed" || candidate.status === "uncertain"
      ? taskErrorMessage(candidate)
      : "";
  const statusLabel = candidateStatusLabel(candidate);
  const displayIndex = candidate.candidate_index + 1;
  const actions =
    batchTaskID && onAction
      ? (candidate.allowed_actions as CandidateLevelAction[]).filter(
          (action) => !(!nodeAvailable && action === "retry"),
        )
      : [];
  const controlsDisabled = taskBusy || pendingAction !== undefined;

  let icon: ReactElement;
  let toneClass = "border-rim-resting bg-interactive-subtle text-ink-muted";
  let titleClass = "text-ink-secondary";
  if (candidate.status === "failed") {
    icon = <CircleAlert size={18} aria-hidden="true" />;
    toneClass = "border-status-failed-border bg-status-failed-soft/30 text-status-failed";
    titleClass = "text-status-failed";
  } else if (candidate.status === "uncertain") {
    icon = <TriangleAlert size={18} aria-hidden="true" />;
    toneClass = "border-status-warning-border bg-status-warning-soft/30 text-status-warning";
    titleClass = "text-status-warning";
  } else if (candidate.status === "cancelled" || candidate.status === "abandoned") {
    icon = <CircleSlash2 size={18} aria-hidden="true" />;
  } else {
    icon = <LoaderCircle className="spin" size={18} aria-hidden="true" />;
    titleClass = "text-ink-primary";
  }

  return (
    <article
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-col items-center justify-center gap-1.5 overflow-y-auto rounded-sm border px-3 py-3 text-center",
        toneClass,
      )}
      data-testid={`viewer-grid-placeholder-${candidate.candidate_index}`}
      data-candidate-status={candidate.status}
    >
      <span className="font-mono text-[11px] font-medium text-ink-muted tabular-nums">
        {messages.tasksCandidateLabel(displayIndex)}
      </span>
      {icon}
      <span className={cn("text-[12px] font-semibold", titleClass)}>{statusLabel}</span>
      {reason ? (
        <p className="m-0 max-w-full text-[11px] leading-[1.45] text-ink-secondary [overflow-wrap:anywhere]">
          {reason}
        </p>
      ) : null}

      {actions.length > 0 && batchTaskID && onAction ? (
        <div className="mt-1 flex max-w-full flex-wrap items-center justify-center gap-1.5">
          {actions.map((action) => (
            <Button
              key={action}
              type="button"
              variant="secondary"
              size="sm"
              className={taskActionButtonClassName(action)}
              data-testid={`viewer-grid-candidate-action-${action}-${candidate.candidate_index}`}
              data-media-focus="outer"
              aria-busy={pendingAction === action || undefined}
              disabled={controlsDisabled}
              onClick={(event) => {
                event.stopPropagation();
                onAction(action, batchTaskID, candidate.candidate_index);
              }}
            >
              {pendingAction === action ? (
                <LoaderCircle className="spin" size={11} aria-hidden="true" />
              ) : null}
              {TASK_ACTION_LABELS[action]}
            </Button>
          ))}
        </div>
      ) : null}

      {notice && batchTaskID && onDismissFeedback ? (
        <CandidateActionNoticeInline
          taskID={batchTaskID}
          candidateIndex={candidate.candidate_index}
          notice={notice}
          testID={`viewer-grid-candidate-notice-${candidate.candidate_index}`}
          dismissTestID={`viewer-grid-candidate-notice-dismiss-${candidate.candidate_index}`}
          className="mt-1 w-full max-w-[320px] px-2 text-left"
          focusOuter
          onDismiss={onDismissFeedback}
        />
      ) : null}

      {error && batchTaskID && onAction && onDismissFeedback ? (
        <CandidateActionErrorInline
          taskID={batchTaskID}
          candidate={candidate}
          failure={error}
          disabled={controlsDisabled}
          pendingAction={pendingAction}
          hideRetry={!nodeAvailable}
          testID={`viewer-grid-candidate-error-${candidate.candidate_index}`}
          dismissTestID={`viewer-grid-candidate-error-dismiss-${candidate.candidate_index}`}
          className="mt-1 w-full max-w-[320px] px-2 text-left"
          focusOuter
          onRetry={onAction}
          onDismiss={onDismissFeedback}
        />
      ) : null}
    </article>
  );
}
