import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type {
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  SetStateAction,
} from "react";
import {
  Copy,
  Ellipsis,
  FolderOpen,
  LoaderCircle,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import {
  ContextMenu,
  MenuItem,
  MenuSeparator,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { Project } from "@/api/client";
import { enterKeyboardFocusModality } from "@/lib/focusModality";
import { formatDateTime, formatRelativeTime } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { isProjectPinned } from "./projectListModel";

export type RenameDraft = {
  id: string;
  initialValue: string;
  value: string;
};

export interface ProjectCardMenuState {
  projectID: string;
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
}

interface ProjectCardActions {
  renameDraft: RenameDraft | null;
  setRenameDraft: Dispatch<SetStateAction<RenameDraft | null>>;
  renameRestoreFocus: { current: boolean };
  renameInputRef: { current: HTMLInputElement | null };
  openCard: (project: Project) => void;
  openCardContextMenu: (event: ReactMouseEvent<HTMLElement>, project: Project) => void;
  handleCardKeyDown: (event: ReactKeyboardEvent<HTMLElement>, project: Project) => void;
  openCardMenuFromMore: (event: ReactMouseEvent<HTMLButtonElement>, project: Project) => void;
  togglePin: (project: Project, focusTarget: "pin" | "open") => Promise<void>;
  beginRename: (project: Project) => void;
  commitRename: (project: Project, nextName: string, restoreFocus: boolean) => Promise<void>;
  cancelRename: () => void;
}

interface ProjectCardProps {
  project: Project;
  now: number;
  opening: boolean;
  menuOpen: boolean;
  actions: ProjectCardActions;
}

export function ProjectCard({
  project,
  now,
  opening,
  menuOpen,
  actions,
}: ProjectCardProps): ReactElement {
  const { messages } = useLocale();
  const renaming = actions.renameDraft?.id === project.id;
  const titleRef = useRef<HTMLSpanElement>(null);
  const [titleTruncated, setTitleTruncated] = useState(false);
  const checkTitleTruncation = useCallback(() => {
    const el = titleRef.current;
    setTitleTruncated(Boolean(el && el.scrollWidth > el.clientWidth + 1));
  }, []);

  useLayoutEffect(() => {
    if (renaming) {
      setTitleTruncated(false);
      return;
    }
    checkTitleTruncation();
  }, [checkTitleTruncation, project.name, renaming]);

  const pinned = isProjectPinned(project);
  const counts = messages.projectsCardMeta(
    messages.projectsNodeCount(project.node_count),
    messages.projectsAssetCount(project.asset_count),
  );
  const updatedTitle = `${messages.projectsCardUpdatedTitle(formatDateTime(project.updated_at))}\n${messages.projectsCardCreatedTitle(formatDateTime(project.created_at))}`;
  return (
    <article
      className="group relative min-w-0 cursor-pointer overflow-hidden rounded-lg border border-border-subtle bg-panel text-left transition-[transform,border-color] duration-150 ease-optical hover:-translate-y-px hover:border-border-emphasis has-[button[data-testid^='open-project-']:active]:translate-y-0 has-[button[data-testid^='open-project-']:active]:scale-[0.992]"
      data-project-card={project.id}
      data-testid={`project-card-${project.id}`}
      aria-busy={opening}
      onContextMenu={(event) => actions.openCardContextMenu(event, project)}
      onKeyDown={(event) => actions.handleCardKeyDown(event, project)}
    >
      <Tooltip disabled={renaming || !titleTruncated}>
        <TooltipTrigger
          delay={480}
          render={
            <button
              className="absolute inset-0 z-[1] cursor-pointer rounded-lg border-0 bg-transparent p-0"
              data-media-focus="inset"
              data-testid={`open-project-${project.id}`}
              type="button"
              aria-label={messages.projectsOpenCardAriaLabel(project.name)}
              onPointerEnter={checkTitleTruncation}
              onFocus={checkTitleTruncation}
              onClick={() => actions.openCard(project)}
            />
          }
        />
        <TooltipContent
          side="top"
          sideOffset={8}
          className="max-w-[280px] [overflow-wrap:anywhere]"
        >
          {project.name}
        </TooltipContent>
      </Tooltip>

      <ProjectCover project={project} />

      <div className="flex flex-col gap-1.5 px-3.5 pt-3 pb-3">
        <div className="flex min-h-6 min-w-0 items-center gap-1.5">
          {renaming ? (
            <InputWell
              ref={actions.renameInputRef}
              radius="xs"
              size="sm"
              className="relative z-[2] h-6 flex-1 border-border-strong px-[7px] text-[13px] font-semibold focus-within:border-border-emphasis"
              data-testid={`rename-project-input-${project.id}`}
              value={actions.renameDraft?.value ?? ""}
              maxLength={120}
              autoFocus
              aria-label={messages.projectsRenameInputAriaLabel(project.name)}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) =>
                actions.setRenameDraft((current) =>
                  current && current.id === project.id
                    ? { ...current, value: event.target.value }
                    : { id: project.id, initialValue: project.name, value: event.target.value },
                )
              }
              onBlur={(event) => {
                const restoreFocus = actions.renameRestoreFocus.current;
                actions.renameRestoreFocus.current = false;
                void actions.commitRename(project, event.currentTarget.value, restoreFocus);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                  event.preventDefault();
                  enterKeyboardFocusModality();
                  actions.renameRestoreFocus.current = true;
                  event.currentTarget.blur();
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  actions.cancelRename();
                }
              }}
            />
          ) : (
            <span
              ref={titleRef}
              className="min-w-0 flex-1 truncate text-[13px] leading-[1.35] font-semibold tracking-[-0.005em] text-ink-primary"
              data-testid="project-card-title"
            >
              {project.name}
            </span>
          )}
          {renaming ? null : (
            <div className="relative z-[2] flex flex-none items-center gap-1">
              <Tooltip>
                <TooltipTrigger
                  delay={300}
                  render={
                    <button
                      className={cn(
                        "grid size-6 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 transition-[opacity,background-color,color,transform] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary active:scale-[0.94] focus:opacity-100 focus:text-ink-primary",
                        pinned
                          ? "text-ink-primary opacity-100"
                          : "text-ink-muted opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
                      )}
                      data-testid={`project-card-pin-${project.id}`}
                      data-pinned={pinned ? "true" : "false"}
                      type="button"
                      aria-pressed={pinned}
                      aria-label={
                        pinned
                          ? messages.projectsCardUnpinAriaLabel(project.name)
                          : messages.projectsCardPinAriaLabel(project.name)
                      }
                      onClick={(event) => {
                        event.stopPropagation();
                        void actions.togglePin(project, "pin");
                      }}
                    >
                      <Pin size={13} aria-hidden="true" />
                    </button>
                  }
                />
                <TooltipContent side="top" sideOffset={6}>
                  {pinned ? messages.projectsCardUnpin() : messages.projectsCardPin()}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  delay={300}
                  render={
                    <button
                      className="grid size-6 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted transition-[background-color,color,transform] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary active:scale-[0.94] focus:text-ink-primary aria-expanded:bg-interactive-active aria-expanded:text-ink-primary"
                      data-testid={`project-card-more-${project.id}`}
                      type="button"
                      aria-label={messages.projectsCardMenuButtonAriaLabel(project.name)}
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      onClick={(event) => actions.openCardMenuFromMore(event, project)}
                    >
                      <Ellipsis size={14} />
                    </button>
                  }
                />
                <TooltipContent side="top" sideOffset={6}>
                  {messages.projectsCardMenuButtonTitle()}
                </TooltipContent>
              </Tooltip>
            </div>
          )}
        </div>
        <div className="flex flex-col gap-0.5" data-testid="project-card-meta">
          <div
            className="truncate font-mono text-[11px] leading-[1.4] tracking-[-0.015em] text-ink-secondary tabular-nums"
            data-testid="project-card-counts"
          >
            {counts}
          </div>
          <Tooltip>
            <TooltipTrigger
              delay={320}
              render={
                <div
                  className="relative z-[2] w-fit max-w-full cursor-pointer truncate text-[11px] leading-[1.4] text-ink-muted tabular-nums"
                  data-testid="project-card-updated"
                  onClick={() => actions.openCard(project)}
                >
                  {messages.projectsCardUpdatedAt(
                    formatRelativeTime(project.updated_at, Math.max(now, project.updated_at)),
                  )}
                </div>
              }
            />
            <TooltipContent
              side="bottom"
              align="start"
              sideOffset={6}
              className="whitespace-pre-line font-mono text-[11px] tabular-nums"
            >
              {updatedTitle}
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      {opening ? (
        <span
          className="absolute inset-0 z-[3] grid place-items-center bg-canvas/72 text-ink-primary"
          style={{
            backdropFilter: "blur(var(--blur-subtle))",
            WebkitBackdropFilter: "blur(var(--blur-subtle))",
          }}
          aria-hidden="true"
        >
          <LoaderCircle className="spin" size={18} />
        </span>
      ) : null}
    </article>
  );
}

interface ProjectCardMenuProps {
  menu: ProjectCardMenuState;
  project: Project;
  duplicating: boolean;
  onClose: () => void;
  onOpen: (projectID: string) => void;
  onTogglePin: (project: Project) => void;
  onRename: (project: Project) => void;
  onDuplicate: (project: Project) => void;
  onDelete: (project: Project) => void;
}

export function ProjectCardMenu({
  menu,
  project,
  duplicating,
  onClose,
  onOpen,
  onTogglePin,
  onRename,
  onDuplicate,
  onDelete,
}: ProjectCardMenuProps): ReactElement {
  const { messages } = useLocale();
  const pinned = isProjectPinned(project);
  const focusReturn = useMenuFocusReturn({
    menuKey: menu,
    returnFocus: menu.returnFocus,
  });

  const runAction = (action: () => void) => {
    focusReturn.handoff();
    action();
  };

  return (
    <ContextMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      anchor={menu.anchor}
      align="start"
      side="bottom"
      sideOffset={8}
      finalFocus={focusReturn.finalFocus}
      testID="project-card-menu"
      ariaLabel={messages.projectsCardMenuAriaLabel(project.name)}
    >
      <MenuItem
        testID="project-context-open"
        icon={<FolderOpen size={15} />}
        onClick={() => runAction(() => onOpen(project.id))}
      >
        {messages.sharedActionOpen()}
      </MenuItem>
      <MenuItem
        testID="project-context-pin"
        icon={pinned ? <PinOff size={15} /> : <Pin size={15} />}
        onClick={() => runAction(() => onTogglePin(project))}
      >
        {pinned ? messages.projectsCardUnpin() : messages.projectsCardPin()}
      </MenuItem>
      <MenuItem
        testID="project-context-rename"
        icon={<Pencil size={15} />}
        onClick={() => runAction(() => onRename(project))}
      >
        <span>{messages.sharedActionRename()}</span>{" "}
        <kbd className="ml-auto pl-4 font-mono text-[11px] font-normal text-ink-muted">F2</kbd>
      </MenuItem>
      <MenuItem
        testID="project-context-duplicate"
        icon={<Copy size={15} />}
        disabled={duplicating}
        onClick={() => runAction(() => onDuplicate(project))}
      >
        {messages.projectsCardMenuDuplicate()}
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        testID="project-context-delete"
        danger
        icon={<Trash2 size={15} />}
        onClick={() => runAction(() => onDelete(project))}
      >
        <span>{messages.sharedActionDelete()}</span>{" "}
        <kbd className="ml-auto pl-4 font-mono text-[11px] font-normal text-ink-muted">Del</kbd>
      </MenuItem>
    </ContextMenu>
  );
}

type CoverStage = "thumbnail" | "media" | "placeholder";

function initialCoverStage(project: Project): CoverStage {
  if (project.cover_thumbnail_url) return "thumbnail";
  if (project.cover_media_url) return "media";
  return "placeholder";
}

function ProjectCover({ project }: { project: Project }): ReactElement {
  // 通过 key 重挂载以在封面 URL 或媒体类型变化时重置 CoverStage 降级状态
  const coverKey = `${project.cover_thumbnail_url ?? ""}|${project.cover_media_url}|${project.cover_media_kind ?? ""}`;
  return <ProjectCoverContent key={coverKey} project={project} />;
}

function ProjectCoverContent({ project }: { project: Project }): ReactElement {
  const [stage, setStage] = useState<CoverStage>(() => initialCoverStage(project));
  const baseClass =
    "block aspect-video w-full border-b border-border-subtle bg-sunken object-cover";
  if (stage === "thumbnail" && project.cover_thumbnail_url) {
    return (
      <img
        className={baseClass}
        data-testid="project-card-cover"
        src={project.cover_thumbnail_url}
        alt=""
        decoding="async"
        loading="lazy"
        onError={() => setStage(project.cover_media_url ? "media" : "placeholder")}
      />
    );
  }
  if (stage === "media" && project.cover_media_url) {
    if (project.cover_media_kind === "video") {
      return (
        <video
          className={baseClass}
          data-testid="project-card-cover"
          src={project.cover_media_url}
          muted
          playsInline
          preload="metadata"
          aria-hidden="true"
          onError={() => setStage("placeholder")}
        />
      );
    }
    return (
      <img
        className={baseClass}
        data-testid="project-card-cover"
        src={project.cover_media_url}
        alt=""
        decoding="async"
        loading="lazy"
        onError={() => setStage("placeholder")}
      />
    );
  }
  return (
    <div
      className={cn(baseClass, "relative grid place-items-center overflow-hidden bg-base")}
      style={{
        backgroundImage: "radial-gradient(var(--canvas-dot) 1px, transparent 1px)",
        backgroundSize: "14px 14px",
        backgroundPosition: "center",
      }}
      data-testid="project-card-cover"
      data-placeholder="true"
      aria-hidden="true"
    >
      <span className="relative flex items-center gap-2 opacity-65 transition-opacity duration-150 ease-optical group-hover:opacity-90">
        <span className="h-6 w-8 rounded-xs border border-border-strong bg-panel" />
        <span className="h-px w-3 bg-border-emphasis" />
        <span className="h-7 w-10 rounded-xs border border-border-emphasis bg-elevated" />
      </span>
    </div>
  );
}
