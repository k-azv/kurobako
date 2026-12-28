import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { LoaderCircle, XIcon } from "@/components/ui/icons";
import { Surface } from "@/components/ui/surface";
import { VersionApplyReloadActions } from "@/components/shared/ConfigOverwriteDialog";
import type { MediaExportSnapshot } from "@/components/shared/mediaExport";
import { MediaExportFeedback } from "@/components/shared/MediaExportFeedback";
import {
  DEFAULT_CANVAS_NOTICE_DURATION_MS,
  type CanvasActionNoticeOptions,
  type CanvasNotice,
  type CanvasNoticeOptions,
  type CanvasNoticeTarget,
  type VersionApplyError,
} from "@/components/shared/workspaceContracts";
import { canvasFeedbackBottom } from "@/lib/canvasHudLayout";
import { useLocale } from "@/lib/i18n";
import type { LocalMediaReloadError } from "@/components/shared/workspaceContracts";
import { canvasStore, useCanvasStore } from "./canvasStore";

export interface CanvasNoticeController {
  readonly notice: CanvasNotice | null;
  readonly dismissNotice: (noticeID?: number) => void;
  readonly showNotice: (
    text: string,
    target?: CanvasNoticeTarget,
    options?: CanvasNoticeOptions,
  ) => void;
  readonly showActionNotice: (
    text: string,
    onAction: () => void | Promise<void>,
    options?: CanvasActionNoticeOptions,
  ) => number;
}

export function useCanvasNotice(clearError: () => void): CanvasNoticeController {
  const [notice, setNotice] = useState<CanvasNotice | null>(null);
  const noticeRef = useRef<CanvasNotice | null>(null);
  const nextNoticeIDRef = useRef(1);
  const noticeTimer = useRef<number | undefined>(undefined);
  const clearErrorRef = useRef(clearError);
  clearErrorRef.current = clearError;

  const clearNoticeTimer = useCallback(() => {
    if (noticeTimer.current !== undefined) {
      window.clearTimeout(noticeTimer.current);
      noticeTimer.current = undefined;
    }
  }, []);

  const dismissNotice = useCallback(
    (noticeID?: number) => {
      if (noticeID !== undefined && noticeRef.current?.id !== noticeID) return;
      clearNoticeTimer();
      noticeRef.current = null;
      setNotice(null);
    },
    [clearNoticeTimer],
  );

  const showNotice = useCallback(
    (text: string, target?: CanvasNoticeTarget, options?: CanvasNoticeOptions) => {
      clearErrorRef.current();
      clearNoticeTimer();
      const rawDuration = options?.durationMs ?? DEFAULT_CANVAS_NOTICE_DURATION_MS;
      const durationMs = Number.isFinite(rawDuration)
        ? Math.max(0, rawDuration)
        : DEFAULT_CANVAS_NOTICE_DURATION_MS;
      if (durationMs === 0) {
        noticeRef.current = null;
        setNotice(null);
        return;
      }
      const id = nextNoticeIDRef.current++;
      const next: CanvasNotice = {
        kind: "notice",
        id,
        message: text,
        ...(target ? { target } : {}),
        ...(options?.renderMessage ? { renderMessage: options.renderMessage } : {}),
      };
      noticeRef.current = next;
      setNotice(next);
      noticeTimer.current = window.setTimeout(() => {
        if (noticeRef.current?.id === id) {
          noticeRef.current = null;
          setNotice(null);
        }
        noticeTimer.current = undefined;
      }, durationMs);
    },
    [clearNoticeTimer],
  );

  const showActionNotice = useCallback(
    (
      text: string,
      onAction: () => void | Promise<void>,
      options?: CanvasActionNoticeOptions,
    ): number => {
      clearErrorRef.current();
      clearNoticeTimer();
      const id = nextNoticeIDRef.current++;
      const next: CanvasNotice = {
        kind: "action",
        id,
        message: text,
        onAction,
        ...(options?.renderMessage ? { renderMessage: options.renderMessage } : {}),
      };
      noticeRef.current = next;
      setNotice(next);
      return id;
    },
    [clearNoticeTimer],
  );

  useEffect(() => clearNoticeTimer, [clearNoticeTimer]);

  return { notice, dismissNotice, showNotice, showActionNotice };
}

export interface CanvasBottomFeedbackProps {
  notice: CanvasNotice | null;
  focusCanvasNode: (
    nodeID: string,
    options?: { openConfig?: boolean; allowRecordFallback?: boolean },
  ) => boolean;
  focusCanvasGroup: (groupID: string) => boolean;
  dismissNotice: () => void;
  error: string;
  positionError: string;
  detachedPromptError: string;
  retryFailedPositions: () => Promise<void>;
  retryDetachedPromptSaves: () => Promise<void>;
  discardDetachedPromptSaves: () => void;
  hasOpenViewer: boolean;
  versionApplyError: VersionApplyError | null;
  reloadingVersionApplyError: boolean;
  undoingVersionApplyError: boolean;
  onRetryVersionApplyReload: (
    target: Extract<VersionApplyError, { kind: "reload-failed" }>,
  ) => void;
  onUndoVersionApplyError: (target: Extract<VersionApplyError, { kind: "reload-failed" }>) => void;
  onDismissVersionApplyError: (errorID?: string) => void;
  localMediaReloadError?: LocalMediaReloadError | null;
  configApplyNotice: ReactNode;
  exportState: MediaExportSnapshot;
}

export function CanvasBottomFeedback({
  notice,
  focusCanvasNode,
  focusCanvasGroup,
  dismissNotice,
  error,
  positionError,
  detachedPromptError,
  retryFailedPositions,
  retryDetachedPromptSaves,
  discardDetachedPromptSaves,
  hasOpenViewer,
  versionApplyError,
  reloadingVersionApplyError,
  undoingVersionApplyError,
  onRetryVersionApplyReload,
  onUndoVersionApplyError,
  onDismissVersionApplyError,
  localMediaReloadError = null,
  configApplyNotice,
  exportState,
}: CanvasBottomFeedbackProps): ReactElement {
  const { messages } = useLocale();
  const nodes = useCanvasStore((state) => state.nodes);
  const groups = useCanvasStore((state) => state.groups);

  const noticeTarget = notice?.kind === "notice" ? notice.target : undefined;
  const liveNoticeTarget =
    noticeTarget &&
    (noticeTarget.groupID
      ? groups.some((group) => group.id === noticeTarget.groupID)
      : nodes.some((node) => node.id === noticeTarget.nodeID))
      ? noticeTarget
      : null;

  const activateNotice = () => {
    if (!notice) return;
    if (notice.kind === "action") {
      try {
        const result = notice.onAction();
        if (result && typeof result.then === "function") {
          void result.catch(() => {});
        }
      } catch {
        // 动作回调自行维护重试反馈或错误状态
      }
      return;
    }
    if (!liveNoticeTarget) return;
    if (liveNoticeTarget.groupID !== undefined) {
      if (focusCanvasGroup(liveNoticeTarget.groupID)) {
        dismissNotice();
      }
      return;
    }
    const targetNodeID = liveNoticeTarget.nodeID;
    const live = canvasStore.getState().records.some((record) => record.node.id === targetNodeID);
    if (!live) return;
    if (
      focusCanvasNode(targetNodeID, {
        openConfig: liveNoticeTarget.opensConfig,
        allowRecordFallback: true,
      })
    ) {
      dismissNotice();
    }
  };

  let noticeElement: ReactNode = null;
  if (notice && !error && !positionError && !detachedPromptError) {
    const noticeText = notice.renderMessage ? notice.renderMessage() : notice.message;
    if (notice.kind === "action" || liveNoticeTarget) {
      noticeElement = (
        <button
          type="button"
          className="ui-feedback-toast ui-surface-hud pointer-events-auto max-w-[min(560px,100%)] cursor-pointer rounded-md border border-status-done/30 bg-glass-hud px-3.5 py-2 text-xs font-medium text-ink-primary transition-[background-color,border-color,color,transform] duration-150 ease-optical hover:border-rim-focused hover:bg-well active:scale-[0.99] motion-reduce:transition-none"
          data-testid="canvas-notice"
          onClick={activateNotice}
        >
          {noticeText}
        </button>
      );
    } else {
      noticeElement = (
        <Surface
          variant="hud"
          radius="md"
          className="ui-feedback-toast pointer-events-none max-w-[min(560px,100%)] border border-status-done/30 bg-glass-hud px-3.5 py-2 text-xs font-medium text-ink-primary"
          role="status"
          data-testid="canvas-notice"
        >
          {noticeText}
        </Surface>
      );
    }
  }

  return (
    <div
      className="canvas-bottom-feedback pointer-events-none absolute inset-x-0 flex flex-col items-center gap-2 px-6"
      style={{ bottom: canvasFeedbackBottom }}
      data-testid="canvas-bottom-feedback"
    >
      {noticeElement}

      {error || positionError || detachedPromptError ? (
        <Surface
          variant="elevated"
          radius="md"
          rim="none"
          className="canvas-error ui-feedback-toast pointer-events-auto flex min-h-[42px] max-w-[min(640px,100%)] flex-col justify-center gap-1.5 border border-status-failed-border bg-elevated px-3 py-1.5 text-[11px] text-status-failed shadow-hud-pill"
          role="alert"
          data-testid="canvas-error"
        >
          {error ? <span>{error}</span> : null}
          {positionError ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>{messages.canvasPositionSaveFailed(positionError)}</span>
              <span className="inline-flex items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="sm"
                  className="h-6 border border-border-strong bg-interactive-rest px-2 text-xs font-normal text-ink-primary shadow-none ring-0 hover:bg-interactive-active"
                  data-testid="retry-position-save"
                  onClick={() => void retryFailedPositions().catch(() => {})}
                >
                  {messages.canvasRetrySavePosition()}
                </Button>
              </span>
            </div>
          ) : null}
          {detachedPromptError ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>{messages.canvasDetachedPromptSaveFailed(detachedPromptError)}</span>
              <span className="inline-flex items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="sm"
                  className="h-6 border border-border-strong bg-interactive-rest px-2 text-xs font-normal text-ink-primary shadow-none ring-0 hover:bg-interactive-active"
                  data-testid="retry-detached-prompt-save"
                  onClick={() => void retryDetachedPromptSaves().catch(() => {})}
                >
                  {messages.canvasRetrySavePrompt()}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  className="h-6 border border-border-strong bg-interactive-rest px-2 text-xs font-normal text-ink-primary shadow-none ring-0 hover:bg-interactive-active"
                  data-testid="discard-detached-prompt-save"
                  onClick={discardDetachedPromptSaves}
                >
                  {messages.canvasDiscardUnsavedPrompt()}
                </Button>
              </span>
            </div>
          ) : null}
        </Surface>
      ) : null}

      {!hasOpenViewer && versionApplyError ? (
        <Surface
          variant="elevated"
          radius="md"
          rim="none"
          className="ui-feedback-toast pointer-events-auto flex min-h-[42px] max-w-[min(640px,100%)] flex-wrap items-center gap-2 border border-status-failed-border bg-elevated px-3 py-1.5 text-[11px] leading-[1.45] text-status-failed shadow-hud-pill"
          role="alert"
          data-testid="version-apply-error"
          data-error-kind={versionApplyError.kind}
        >
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {versionApplyError.message}
          </span>
          {versionApplyError.kind === "reload-failed" ? (
            <VersionApplyReloadActions
              canUndo={Boolean(versionApplyError.pendingReceipt.undoCommandID)}
              reloading={reloadingVersionApplyError}
              undoing={undoingVersionApplyError}
              retryTestID="retry-version-apply-reload"
              undoTestID="undo-version-apply-reload"
              buttonClassName="h-6 border border-border-strong bg-interactive-rest px-2 text-xs font-normal text-ink-primary shadow-none ring-0 hover:bg-interactive-active"
              onRetry={() => onRetryVersionApplyReload(versionApplyError)}
              onUndo={() => onUndoVersionApplyError(versionApplyError)}
            />
          ) : null}
          <Button
            variant="icon"
            className="size-[22px] flex-none p-0 text-status-failed/80 hover:bg-status-failed-soft hover:text-status-failed"
            data-testid="dismiss-version-apply-error"
            aria-label={messages.canvasDismissApplyErrorAriaLabel()}
            onClick={() => onDismissVersionApplyError(versionApplyError.id)}
          >
            <XIcon size={10} />
          </Button>
        </Surface>
      ) : null}

      {localMediaReloadError ? (
        <Surface
          variant="elevated"
          radius="md"
          rim="none"
          className="ui-feedback-toast pointer-events-auto flex min-h-[42px] max-w-[min(640px,100%)] flex-wrap items-center gap-2 border border-status-failed-border bg-elevated px-3 py-1.5 text-[11px] leading-[1.45] text-status-failed shadow-hud-pill"
          role="alert"
          data-testid="local-media-reload-error"
        >
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {localMediaReloadError.message}
          </span>
          <Button
            variant="secondary"
            size="sm"
            className="h-6 border border-border-strong bg-interactive-rest px-2 text-xs font-normal text-ink-primary shadow-none ring-0 hover:bg-interactive-active"
            data-testid="retry-local-media-reload"
            type="button"
            disabled={localMediaReloadError.retrying}
            aria-busy={localMediaReloadError.retrying || undefined}
            onClick={localMediaReloadError.onRetry}
          >
            {localMediaReloadError.retrying ? (
              <LoaderCircle className="spin" size={12} aria-hidden="true" />
            ) : null}
            {messages.tasksLocalReloadCanvasRetry()}
          </Button>
          {localMediaReloadError.onDismiss ? (
            <Button
              variant="icon"
              className="size-[22px] flex-none p-0 text-status-failed/80 hover:bg-status-failed-soft hover:text-status-failed"
              data-testid="dismiss-local-media-reload-error"
              aria-label={messages.tasksLocalReloadErrorDismissAriaLabel()}
              onClick={localMediaReloadError.onDismiss}
            >
              <XIcon size={10} />
            </Button>
          ) : null}
        </Surface>
      ) : null}

      {!hasOpenViewer ? configApplyNotice : null}

      {!hasOpenViewer ? <MediaExportFeedback state={exportState} placement="canvas" /> : null}
    </div>
  );
}
