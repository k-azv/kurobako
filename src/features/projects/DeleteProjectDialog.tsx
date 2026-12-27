import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { FolderOpen, LoaderCircle, Trash2 } from "@/components/ui/icons";
import { api, type Project } from "@/api/client";
import {
  ConfirmDialog,
  ConfirmDialogAlert,
  renderHighlightedTarget,
} from "@/components/shared/ConfirmDialog";
import { formatApiError, parseAppError } from "@/lib/errorMessages";
import { useLocale } from "@/lib/i18n";

interface DeleteProjectDialogProps {
  project: Project | null;
  onClose: () => void;
  onOpenProject: (project: Project) => void;
  onDeleted: (project: Project, outcome: { reclaimFailed: boolean }) => void;
}

export function DeleteProjectDialog({
  project,
  onClose,
  onOpenProject,
  onDeleted,
}: DeleteProjectDialogProps): React.JSX.Element {
  const { messages } = useLocale();
  const [submitting, setSubmitting] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [errorCause, setErrorCause] = useState<unknown | null>(null);
  // 隔离卸载或外部切换目标后的在途响应，避免跨目标写回状态
  const sessionRef = useRef(0);
  const targetID = project?.id ?? null;

  useEffect(() => {
    sessionRef.current += 1;
    setSubmitting(false);
    setBlocked(false);
    setErrorCause(null);
    return () => {
      sessionRef.current += 1;
    };
  }, [targetID]);

  const handleDelete = async () => {
    if (!project || submitting || blocked) return;
    const target = project;
    const session = sessionRef.current;
    setSubmitting(true);
    setErrorCause(null);
    try {
      await api.projects.deleteProject(target.id);
      if (sessionRef.current !== session) return;
      setSubmitting(false);
      onDeleted(target, { reclaimFailed: false });
    } catch (cause) {
      if (sessionRef.current !== session) return;
      setSubmitting(false);
      const error = parseAppError(cause);
      if (error?.code === "project_has_active_tasks") {
        setBlocked(true);
        return;
      }
      if (error?.code === "project_reclaim_failed") {
        onDeleted(target, { reclaimFailed: true });
        return;
      }
      setErrorCause(cause);
    }
  };

  const handleOpenProject = () => {
    if (!project) return;
    onClose();
    onOpenProject(project);
  };

  const errorText = errorCause === null ? "" : formatApiError(errorCause, "general");

  return (
    <ConfirmDialog
      open={project !== null}
      tone="danger"
      title={messages.projectsDeleteDialogTitle()}
      subtitle={messages.sharedConfirmCannotUndo()}
      description={
        project
          ? renderHighlightedTarget(messages.projectsDeleteDialogDescription, project.name)
          : undefined
      }
      closeLabel={messages.projectsDeleteCloseAriaLabel()}
      // 提交中禁止关闭弹窗，避免已提交的后端删除或 reclaim_failed 结果被中途丢弃
      busy={submitting}
      testID="delete-project-dialog"
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2 pt-1">
          <Button
            variant="secondary"
            size="sm"
            data-testid="delete-project-cancel"
            disabled={submitting}
            onClick={onClose}
          >
            {messages.sharedActionCancel()}
          </Button>
          {blocked ? (
            <Button
              variant="primary"
              size="sm"
              data-testid="delete-project-open"
              onClick={handleOpenProject}
            >
              <FolderOpen size={14} aria-hidden="true" />
              {messages.projectsDeleteOpenProject()}
            </Button>
          ) : (
            <Button
              variant="danger"
              size="sm"
              data-testid="delete-project-confirm"
              disabled={submitting}
              aria-busy={submitting}
              onClick={() => void handleDelete()}
            >
              {submitting ? (
                <LoaderCircle className="spin" size={14} />
              ) : (
                <Trash2 size={14} aria-hidden="true" />
              )}
              {messages.projectsDeleteConfirm()}
            </Button>
          )}
        </div>
      }
    >
      {project ? (
        <>
          <p
            className="m-0 border-l-2 border-status-done py-0.5 pl-2.5 text-xs leading-[1.5] text-ink-secondary"
            data-testid="delete-project-global-note"
          >
            {messages.projectsDeleteDialogGlobalLibraryNote()}
          </p>
          {blocked ? (
            <ConfirmDialogAlert tone="warning" testID="delete-project-blocked">
              {messages.errProjectHasActiveTasks()}
            </ConfirmDialogAlert>
          ) : null}
          {errorText ? (
            <ConfirmDialogAlert tone="danger" testID="delete-project-error">
              {errorText}
            </ConfirmDialogAlert>
          ) : null}
        </>
      ) : null}
    </ConfirmDialog>
  );
}
