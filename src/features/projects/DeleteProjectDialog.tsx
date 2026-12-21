import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  CircleAlert,
  FolderOpen,
  LoaderCircle,
  Trash2,
  TriangleAlert,
} from "@/components/ui/icons";
import { api, type Project } from "@/api/client";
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
    <Dialog
      open={project !== null}
      onOpenChange={(next) => {
        // 提交中禁止关闭弹窗，避免已提交的后端删除或 reclaim_failed 结果被中途丢弃
        if (!next && !submitting) onClose();
      }}
    >
      <DialogContent size="compact" data-testid="delete-project-dialog">
        {project ? (
          <>
            <DialogHeader
              closeLabel={messages.projectsDeleteCloseAriaLabel()}
              closeDisabled={submitting}
              onClose={onClose}
            >
              <DialogTitle className="m-0 flex items-center gap-2 text-[15px] leading-[1.35] font-semibold tracking-[-0.01em] text-ink-primary">
                <TriangleAlert
                  className="flex-none text-status-failed"
                  size={16}
                  aria-hidden="true"
                />
                <span>{messages.projectsDeleteDialogTitle()}</span>
              </DialogTitle>
              <DialogDescription className="mt-2 mb-0 text-xs leading-[1.55] text-ink-secondary [overflow-wrap:anywhere]">
                {messages.projectsDeleteDialogDescription(project.name)}
              </DialogDescription>
            </DialogHeader>
            <p className="mt-3.5 mb-0 rounded-sm border border-border-subtle bg-panel px-3 py-2 text-[11px] leading-[1.55] text-ink-secondary">
              {messages.projectsDeleteDialogGlobalLibraryNote()}
            </p>
            {blocked ? (
              <p
                className="mt-3 mb-0 flex items-start gap-2 rounded-sm border border-status-warning-border bg-status-warning-soft px-3 py-2 text-[11px] leading-[1.55] text-status-warning"
                role="alert"
                data-testid="delete-project-blocked"
              >
                <CircleAlert className="mt-0.5 flex-none" size={13} aria-hidden="true" />
                <span>{messages.errProjectHasActiveTasks()}</span>
              </p>
            ) : null}
            {errorText ? (
              <p
                className="mt-3 mb-0 rounded-sm border border-status-failed-border bg-status-failed-soft px-3 py-2 text-[11px] leading-[1.55] text-status-failed [overflow-wrap:anywhere]"
                role="alert"
                data-testid="delete-project-error"
              >
                {errorText}
              </p>
            ) : null}
            <div className="mt-5 flex justify-end gap-2">
              <Button
                variant="secondary"
                size="md"
                data-testid="delete-project-cancel"
                disabled={submitting}
                onClick={onClose}
              >
                {messages.sharedActionCancel()}
              </Button>
              {blocked ? (
                <Button
                  variant="primary"
                  size="md"
                  data-testid="delete-project-open"
                  onClick={handleOpenProject}
                >
                  <FolderOpen size={14} aria-hidden="true" />
                  {messages.projectsDeleteOpenProject()}
                </Button>
              ) : (
                <Button
                  className="bg-status-danger-strong text-ink-on-strong shadow-none hover:not-disabled:bg-status-danger-strong-hover"
                  variant="primary"
                  size="md"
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
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
