import {
  memo,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { MediaFrame } from "@/components/ui/media-frame";
import {
  Ellipsis,
  Eye,
  FileText,
  Folder as FolderIcon,
  FolderInput,
  FolderOpen,
  Layers3,
  LoaderCircle,
  Pencil,
  Plus,
  Save,
  Scissors,
  Trash2,
} from "@/components/ui/icons";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  menuPointAnchor,
  menuRectAnchor,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import type { Asset, AssetItem, Folder, SavedPrompt } from "@/api/client";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { mediaKindLabel } from "@/lib/catalogLabels";
import { formatByteSize, formatDimensions, formatDuration, formatNumber } from "@/lib/formatters";
import { activeMessages, useLocale } from "@/lib/i18n";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { archivedPromptTokensDisplayText } from "@/lib/promptTokens";
import { cn } from "@/lib/utils";
import { InlineNameInput } from "./InlineNameInput";
import {
  designSheetCoverItems,
  excerpt,
  formatAssetItemMetric,
  type DragPayload,
  type SelectedNodeInfo,
} from "./libraryTypes";

const INTERACTIVE_SELECTOR = "button,input,select,[role='menu'],[role='menuitem']";

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_SELECTOR));
}

export function canApplyPromptToSelected(
  prompt: SavedPrompt,
  selectedNode?: SelectedNodeInfo,
): boolean {
  return Boolean(
    selectedNode && selectedNode.type === prompt.node_kind && !selectedNode.taskLocked,
  );
}

export function promptApplyLabel(
  prompt: SavedPrompt | null,
  selectedNode?: SelectedNodeInfo,
): string {
  const messages = activeMessages();
  if (!prompt) return messages.libraryActionApply();
  if (canApplyPromptToSelected(prompt, selectedNode)) {
    return messages.libraryActionApplyToSelected();
  }
  return messages.libraryActionCreateKindNode(mediaKindLabel(prompt.node_kind));
}

interface CardMenu {
  readonly menuOpen: boolean;
  readonly menuAnchor: MenuAnchor | null;
  readonly confirmDelete: boolean;
  readonly setConfirmDelete: Dispatch<SetStateAction<boolean>>;
  readonly inlineEditActiveRef: RefObject<boolean>;
  onOpenChange(open: boolean): void;
  openAtPoint(event: MouseEvent<HTMLElement>): void;
  openFromKeyboard(event: KeyboardEvent<HTMLElement>): boolean;
  prepareTrigger(): void;
  handoffFocus(): void;
  finalFocus(): boolean | HTMLElement;
}

export function useCardMenu(
  renaming: boolean,
  onSelect: () => void,
  cardRef: RefObject<HTMLElement | null>,
): CardMenu {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const inlineEditActiveRef = useRef(renaming);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const focusReturn = useMenuFocusReturn({
    menuKey: menuAnchor,
    returnFocus: returnFocusRef.current,
    blockReturn: () => inlineEditActiveRef.current,
  });

  useEffect(() => {
    inlineEditActiveRef.current = renaming;
  }, [renaming]);

  const onOpenChange = (open: boolean): void => {
    setMenuOpen(open);
    if (!open) {
      setConfirmDelete(false);
      setMenuAnchor(null);
    }
  };

  const openAtPoint = (event: MouseEvent<HTMLElement>): void => {
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect();
    focusReturn.reset();
    returnFocusRef.current = cardRef.current;
    setMenuAnchor(menuPointAnchor(event.clientX, event.clientY));
    setConfirmDelete(false);
    setMenuOpen(true);
  };

  const openFromKeyboard = (event: KeyboardEvent<HTMLElement>): boolean => {
    const requested = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    if (!requested || event.target !== event.currentTarget) return false;
    if (shouldPreserveNativeContextMenuForKeyboard(event.currentTarget)) return false;
    const card = cardRef.current;
    if (!card) return false;
    event.preventDefault();
    event.stopPropagation();
    onSelect();
    focusReturn.reset();
    returnFocusRef.current = card;
    setMenuAnchor(menuRectAnchor(card.getBoundingClientRect()));
    setConfirmDelete(false);
    setMenuOpen(true);
    return true;
  };

  const prepareTrigger = (): void => {
    focusReturn.reset();
    returnFocusRef.current = null;
    setMenuAnchor(null);
  };

  return {
    menuOpen,
    menuAnchor,
    confirmDelete,
    setConfirmDelete,
    inlineEditActiveRef,
    onOpenChange,
    openAtPoint,
    openFromKeyboard,
    prepareTrigger,
    handoffFocus: focusReturn.handoff,
    finalFocus: focusReturn.finalFocus,
  };
}

type CardInteractionOptions = {
  cut?: boolean;
  renaming?: boolean;
  onSelect: () => void;
  onActivate: () => void;
  onBeginDrag: (event: PointerEvent<HTMLElement>) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  onContextMenuFromKeyboard: (event: KeyboardEvent<HTMLElement>) => boolean;
};

interface CardInteractionProps {
  "data-library-card": "true";
  className: string;
  role: "group";
  tabIndex: 0;
  onClick: (event: MouseEvent<HTMLElement>) => void;
  onDoubleClick: (event: MouseEvent<HTMLElement>) => void;
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

export function cardInteractions(
  className: string,
  options: CardInteractionOptions,
): CardInteractionProps {
  return {
    "data-library-card": "true",
    className: cn(className, options.cut && "opacity-48"),
    role: "group",
    tabIndex: 0,
    onClick: (event: MouseEvent<HTMLElement>): void => {
      if (!isInteractiveTarget(event.target)) options.onSelect();
    },
    onDoubleClick: (event: MouseEvent<HTMLElement>): void => {
      if (!isInteractiveTarget(event.target)) options.onActivate();
    },
    onPointerDown: (event: PointerEvent<HTMLElement>): void => {
      if (!options.renaming && !isInteractiveTarget(event.target)) {
        options.onBeginDrag(event);
      }
    },
    onContextMenu: options.onContextMenu,
    onKeyDown: (event: KeyboardEvent<HTMLElement>): void => {
      if (options.onContextMenuFromKeyboard(event)) return;
      if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        options.onActivate();
      }
    },
  };
}

export type CommonCardProps = {
  selected?: boolean;
  cut?: boolean;
  renaming?: boolean;
  deleting?: boolean;
  onSelect: () => void;
  onBeginDrag: (event: PointerEvent<HTMLElement>) => void;
  onStartRename: () => void;
  onCommitRename: (nextName: string) => void;
  onCancelRename: () => void;
  onMove: () => void;
  onDelete: () => void;
};

export function CardActionMenu({
  menu,
  triggerTestID,
  triggerLabel,
  triggerClassName,
  triggerDisabled = false,
  mediaOverlay = false,
  menuTestID,
  deleteLabel,
  deleteTestID,
  deleting,
  deleteHandoffFocus = false,
  primaryItems,
  onStartRename,
  onCut,
  onMove,
  onDelete,
}: {
  menu: CardMenu;
  triggerTestID: string;
  triggerLabel: string;
  triggerClassName?: string;
  triggerDisabled?: boolean;
  mediaOverlay?: boolean;
  menuTestID: string;
  deleteLabel: string;
  deleteTestID?: string;
  deleting: boolean;
  deleteHandoffFocus?: boolean;
  primaryItems: ReactNode;
  onStartRename?: () => void;
  onCut?: () => void;
  onMove?: () => void;
  onDelete: () => void;
}): ReactElement {
  const { messages } = useLocale();
  const hasEditItems = Boolean(onStartRename || onCut || onMove);
  return (
    <Menu open={menu.menuOpen} onOpenChange={menu.onOpenChange}>
      <MenuTrigger
        type="button"
        data-media-focus={mediaOverlay ? "outer" : undefined}
        className={cn(
          "grid size-6 flex-none cursor-pointer place-items-center border-0 p-0 transition-[background-color,color,opacity,transform] duration-150 ease-optical active:scale-[0.96] disabled:cursor-wait disabled:opacity-55",
          mediaOverlay
            ? "rounded-pill bg-media-overlay text-ink-secondary ring-1 ring-inset ring-border-strong hover:not-disabled:bg-interactive-strong hover:not-disabled:text-ink-primary aria-expanded:bg-interactive-strong aria-expanded:text-ink-primary"
            : "rounded-xs bg-transparent text-ink-secondary hover:not-disabled:bg-interactive-strong hover:not-disabled:text-ink-primary aria-expanded:bg-interactive-strong aria-expanded:text-ink-primary",
          triggerClassName,
        )}
        aria-label={triggerLabel}
        data-testid={triggerTestID}
        disabled={triggerDisabled}
        onPointerDown={(event) => {
          event.stopPropagation();
          menu.prepareTrigger();
        }}
        onClick={(event) => {
          event.stopPropagation();
          menu.prepareTrigger();
        }}
      >
        <Ellipsis size={14} />
      </MenuTrigger>
      <MenuContent
        open={menu.menuOpen}
        anchor={menu.menuAnchor ?? undefined}
        align={menu.menuAnchor ? "start" : "end"}
        finalFocus={menu.finalFocus}
        data-testid={menuTestID}
      >
        {primaryItems}
        {hasEditItems ? (
          <>
            <MenuSeparator />
            {onStartRename ? (
              <MenuItem
                onClick={() => {
                  menu.inlineEditActiveRef.current = true;
                  menu.handoffFocus();
                  onStartRename();
                }}
              >
                <Pencil size={14} />
                {messages.sharedActionRename()}
              </MenuItem>
            ) : null}
            {onCut ? (
              <MenuItem onClick={onCut}>
                <Scissors size={14} />
                {messages.libraryActionCut()}
              </MenuItem>
            ) : null}
            {onMove ? (
              <MenuItem
                onClick={() => {
                  menu.handoffFocus();
                  onMove();
                }}
              >
                <FolderInput size={14} />
                {messages.libraryActionMoveTo()}
              </MenuItem>
            ) : null}
          </>
        ) : null}
        <MenuSeparator />
        <MenuItem
          danger
          confirming={menu.confirmDelete}
          disabled={deleting || triggerDisabled}
          closeOnClick={menu.confirmDelete}
          testID={deleteTestID}
          onClick={() => {
            if (!menu.confirmDelete) {
              menu.setConfirmDelete(true);
              return;
            }
            if (deleteHandoffFocus) menu.handoffFocus();
            onDelete();
          }}
        >
          <Trash2 size={14} />
          {menu.confirmDelete ? messages.libraryConfirmDelete() : deleteLabel}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

export interface LibraryFolderCardProps extends CommonCardProps {
  folder: Folder;
  itemCount: number;
  dropActive?: boolean;
  onOpen: () => void;
}

export const LibraryFolderCard = memo(function LibraryFolderCard({
  folder,
  itemCount,
  selected = false,
  cut = false,
  dropActive = false,
  renaming = false,
  deleting = false,
  onSelect,
  onOpen,
  onBeginDrag,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onMove,
  onDelete,
}: LibraryFolderCardProps): ReactElement {
  const { messages } = useLocale();
  const cardRef = useRef<HTMLElement>(null);
  const menu = useCardMenu(renaming, onSelect, cardRef);
  return (
    <article
      ref={cardRef}
      {...cardInteractions(
        cn(
          "group relative flex min-w-0 cursor-grab touch-none items-center gap-[9px] rounded-md bg-elevated p-[9px_10px] transition-[background-color,box-shadow,opacity] duration-150 ease-optical active:cursor-grabbing [contain-intrinsic-size:auto_48px] [content-visibility:auto]",
          selected
            ? "shadow-card-sm ring-[1.5px] ring-inset ring-focus-ring"
            : "ring-1 ring-inset ring-rim-resting hover:bg-well hover:ring-rim-focused",
        ),
        {
          cut,
          renaming,
          onSelect,
          onActivate: onOpen,
          onBeginDrag,
          onContextMenu: menu.openAtPoint,
          onContextMenuFromKeyboard: menu.openFromKeyboard,
        },
      )}
      data-testid={`library-folder-card-${folder.id}`}
      data-drop-folder-id={folder.id}
      data-drop-active={dropActive ? "true" : undefined}
      aria-label={messages.libraryFolderCardAriaLabel(folder.name)}
    >
      <span
        className="grid size-[30px] flex-none place-items-center rounded-xs bg-interactive-subtle text-ink-secondary"
        aria-hidden="true"
      >
        <FolderIcon size={16} />
      </span>
      <div className="grid min-w-0 flex-1 gap-0.5">
        {renaming ? (
          <InlineNameInput
            initialValue={folder.name}
            testID={`library-folder-rename-${folder.id}`}
            ariaLabel={messages.libraryRenameFolderAriaLabel(folder.name)}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <strong className="truncate text-xs font-semibold text-ink-primary" title={folder.name}>
            {folder.name}
          </strong>
        )}
        <span className="font-mono text-[11px] tabular-nums text-ink-muted">
          {messages.libraryItemCount(itemCount)}
        </span>
      </div>
      <CardActionMenu
        menu={menu}
        triggerTestID={`library-folder-card-menu-${folder.id}`}
        triggerLabel={messages.libraryFolderActionsAriaLabel(folder.name)}
        triggerClassName={
          selected
            ? "opacity-100"
            : "library-card-actions opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100"
        }
        menuTestID={`library-folder-context-menu-${folder.id}`}
        deleteLabel={messages.libraryActionDeleteEmptyFolder()}
        deleting={deleting}
        onStartRename={onStartRename}
        onMove={onMove}
        onDelete={onDelete}
        primaryItems={
          <MenuItem onClick={onOpen}>
            <FolderOpen size={14} />
            {messages.sharedActionOpen()}
          </MenuItem>
        }
      />
    </article>
  );
});

function assetItemMetricText(item: AssetItem) {
  if (item.kind === "text") return activeMessages().libraryTextExcerptKind();
  const dimensions = item.media ? formatDimensions(item.media.width, item.media.height) : "";
  const duration =
    item.kind === "video" && item.media?.duration_ms ? formatDuration(item.media.duration_ms) : "";
  return [mediaKindLabel(item.kind), dimensions, duration, formatAssetItemMetric(item)]
    .filter(Boolean)
    .join(" · ");
}

export interface LibraryAssetItemCardProps extends CommonCardProps {
  item: AssetItem;
  adding?: boolean;
  onPreview: () => void;
  onAddToCanvas: () => void;
  onCut: () => void;
}

export const LibraryAssetItemCard = memo(function LibraryAssetItemCard({
  item,
  selected = false,
  cut = false,
  renaming = false,
  deleting = false,
  adding = false,
  onSelect,
  onBeginDrag,
  onPreview,
  onAddToCanvas,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onCut,
  onMove,
  onDelete,
}: LibraryAssetItemCardProps): ReactElement {
  const { messages } = useLocale();
  const cardRef = useRef<HTMLElement>(null);
  const menu = useCardMenu(renaming, onSelect, cardRef);
  const previewLabel =
    item.kind === "text" ? messages.libraryActionViewText() : messages.libraryActionPreview();
  const metricText = assetItemMetricText(item);
  const isText = item.kind === "text";
  return (
    <article
      ref={cardRef}
      data-media-focus={isText ? undefined : "inset"}
      {...cardInteractions(
        cn(
          "group relative flex aspect-video min-h-[118px] min-w-0 cursor-grab touch-none flex-col overflow-hidden rounded-sm transition-[box-shadow,opacity] duration-150 ease-optical active:cursor-grabbing [contain-intrinsic-size:auto_118px] [content-visibility:auto]",
          isText ? "bg-elevated" : "bg-base",
          selected
            ? "shadow-card-sm ring-[1.5px] ring-inset ring-focus-ring"
            : "ring-1 ring-inset ring-rim-resting hover:ring-rim-focused",
        ),
        {
          cut,
          renaming,
          onSelect,
          onActivate: onPreview,
          onBeginDrag,
          onContextMenu: menu.openAtPoint,
          onContextMenuFromKeyboard: menu.openFromKeyboard,
        },
      )}
      data-testid={`library-item-${item.id}`}
      aria-label={messages.libraryItemCardAriaLabel(item.name)}
    >
      {isText ? (
        <>
          <div className="absolute inset-0 overflow-hidden bg-elevated px-2.5 pt-2.5 pb-7 text-[11.5px] leading-[1.5] text-ink-secondary [overflow-wrap:anywhere]">
            <p className="m-0">{excerpt(item.text_body ?? "")}</p>
          </div>
          <div
            className="library-text-card-blur pointer-events-none absolute inset-x-0 bottom-0 z-[1] h-[58%]"
            aria-hidden="true"
          />
        </>
      ) : (
        <MediaFrame
          radius="sm"
          rim={false}
          className="absolute inset-0 size-full rounded-none! bg-base [&>.media-asset-icon]:pb-6 [&_img]:block [&_img]:size-full [&_img]:object-cover [&_video]:block [&_video]:size-full [&_video]:object-cover"
        >
          <MediaAssetVisual kind={item.kind} media={item.media} name={item.name} />
        </MediaFrame>
      )}
      <div
        className={cn(
          "absolute inset-x-1.5 top-1.5 z-2 flex items-center justify-end gap-[5px] transition-opacity duration-150 ease-optical",
          selected
            ? "opacity-100"
            : "library-card-actions opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 has-[[aria-expanded=true]]:opacity-100",
        )}
      >
        <button
          type="button"
          data-media-focus="outer"
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-pill border-0 bg-media-overlay px-2 text-[11px] font-semibold text-ink-primary ring-1 ring-inset ring-border-strong transition-[background-color,color,transform] duration-150 ease-optical hover:not-disabled:bg-accent hover:not-disabled:text-ink-inverse active:scale-[0.97] disabled:cursor-wait disabled:opacity-60"
          data-testid={`library-item-add-${item.id}`}
          aria-label={messages.libraryAddItemToCanvasAriaLabel(item.name)}
          title={messages.libraryActionAddToCanvas()}
          disabled={adding}
          onClick={(event) => {
            event.stopPropagation();
            onAddToCanvas();
          }}
        >
          {adding ? <LoaderCircle className="spin" size={12} /> : <Plus size={12} />}
          <span>{messages.libraryActionAddToCanvas()}</span>
        </button>
        <CardActionMenu
          menu={menu}
          mediaOverlay
          triggerTestID={`library-item-menu-${item.id}`}
          triggerLabel={messages.libraryItemActionsAriaLabel(item.name)}
          menuTestID={`library-item-context-menu-${item.id}`}
          deleteLabel={messages.sharedActionDelete()}
          deleting={deleting}
          onStartRename={onStartRename}
          onCut={onCut}
          onMove={onMove}
          onDelete={onDelete}
          primaryItems={
            <>
              <MenuItem
                onClick={() => {
                  menu.handoffFocus();
                  onPreview();
                }}
              >
                <Eye size={14} />
                {previewLabel}
              </MenuItem>
              <MenuItem
                disabled={adding}
                onClick={() => {
                  menu.handoffFocus();
                  onAddToCanvas();
                }}
              >
                <Plus size={14} />
                {messages.libraryActionAddToCanvas()}
              </MenuItem>
            </>
          }
        />
      </div>
      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 z-[1] grid gap-px bg-linear-to-t px-2.5 pb-1.5 has-[input]:pointer-events-auto",
          isText
            ? "from-canvas/95 via-canvas/72 to-transparent pt-6"
            : "from-canvas/92 via-canvas/48 to-transparent pt-3.5",
        )}
      >
        {renaming ? (
          <InlineNameInput
            initialValue={item.name}
            testID={`library-item-rename-${item.id}`}
            ariaLabel={messages.libraryRenameItemAriaLabel(item.name)}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <strong className="truncate text-xs font-semibold text-ink-primary" title={item.name}>
            {item.name}
          </strong>
        )}
        <span
          className="truncate font-mono text-[11px] tracking-[-0.01em] tabular-nums text-ink-secondary"
          title={metricText}
        >
          {metricText}
        </span>
      </div>
    </article>
  );
});

export interface SavedPromptCardProps extends CommonCardProps {
  prompt: SavedPrompt;
  canApplyToSelected: boolean;
  applying?: boolean;
  onOpen: () => void;
  onApply: () => void;
  onCut: () => void;
}

export const SavedPromptCard = memo(function SavedPromptCard({
  prompt,
  canApplyToSelected,
  selected = false,
  cut = false,
  renaming = false,
  applying = false,
  deleting = false,
  onSelect,
  onBeginDrag,
  onOpen,
  onApply,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onCut,
  onMove,
  onDelete,
}: SavedPromptCardProps): ReactElement {
  const { messages } = useLocale();
  const cardRef = useRef<HTMLElement>(null);
  const menu = useCardMenu(renaming, onSelect, cardRef);
  const primaryLabel = canApplyToSelected
    ? messages.libraryActionApplyToSelected()
    : messages.libraryActionCreateKindNode(mediaKindLabel(prompt.node_kind));
  const visibleThumbs = prompt.attachments.slice(0, 3);
  const extraCount = prompt.attachments.length - visibleThumbs.length;

  return (
    <article
      ref={cardRef}
      {...cardInteractions(
        cn(
          "group relative flex aspect-video min-h-[118px] min-w-0 cursor-grab touch-none flex-col gap-1.5 overflow-hidden rounded-sm bg-elevated bg-linear-to-br from-interactive-subtle via-transparent to-transparent p-2.5 transition-[background-color,box-shadow,opacity] duration-150 ease-optical active:cursor-grabbing [contain-intrinsic-size:auto_118px] [content-visibility:auto]",
          selected
            ? "shadow-card-sm ring-[1.5px] ring-inset ring-focus-ring"
            : "ring-1 ring-inset ring-rim-resting hover:ring-rim-focused",
        ),
        {
          cut,
          renaming,
          onSelect,
          onActivate: onOpen,
          onBeginDrag,
          onContextMenu: menu.openAtPoint,
          onContextMenuFromKeyboard: menu.openFromKeyboard,
        },
      )}
      data-testid={`library-prompt-${prompt.id}`}
      aria-label={messages.librarySavedPromptCardAriaLabel(prompt.name)}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Chip variant="status" size="xs" className="flex-none px-1.5 ring-0 text-ink-secondary">
          {mediaKindLabel(prompt.node_kind)}
        </Chip>
        {renaming ? (
          <InlineNameInput
            className="min-w-0 flex-1"
            initialValue={prompt.name}
            testID={`library-prompt-rename-${prompt.id}`}
            ariaLabel={messages.libraryRenamePromptAriaLabel(prompt.name)}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <strong
            className="min-w-0 flex-1 truncate text-xs font-semibold text-ink-primary"
            title={prompt.name}
          >
            {prompt.name}
          </strong>
        )}
        <CardActionMenu
          menu={menu}
          triggerTestID={`library-prompt-menu-${prompt.id}`}
          triggerLabel={messages.libraryPromptActionsAriaLabel(prompt.name)}
          menuTestID={`library-prompt-context-menu-${prompt.id}`}
          deleteLabel={messages.sharedActionDelete()}
          deleting={deleting}
          deleteHandoffFocus
          onStartRename={onStartRename}
          onCut={onCut}
          onMove={onMove}
          onDelete={onDelete}
          primaryItems={
            <>
              <MenuItem
                onClick={() => {
                  menu.handoffFocus();
                  onOpen();
                }}
              >
                <Eye size={14} />
                {messages.libraryActionViewDetails()}
              </MenuItem>
              <MenuItem
                disabled={applying}
                onClick={() => {
                  menu.handoffFocus();
                  onApply();
                }}
              >
                <Plus size={14} />
                {primaryLabel}
              </MenuItem>
            </>
          }
        />
      </div>
      <p className="m-0 line-clamp-2 min-w-0 text-[11px] leading-[1.45] text-ink-secondary">
        {excerpt(archivedPromptTokensDisplayText(prompt.prompt, prompt.attachments))}
      </p>
      <div className="mt-auto flex min-w-0 items-center justify-between gap-2 pt-0.5">
        {visibleThumbs.length ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <div className="flex min-w-0 shrink items-center -space-x-1.5 overflow-hidden">
              {visibleThumbs.map((attachment) => (
                <MediaFrame
                  key={attachment.id}
                  radius="xs"
                  rim={false}
                  className="h-5 w-7 flex-none bg-base ring-1 ring-border-strong shadow-thumb [&_img]:block [&_img]:size-full [&_img]:object-cover [&_small]:hidden [&_video]:block [&_video]:size-full [&_video]:object-cover"
                >
                  <MediaAssetVisual
                    kind={attachment.kind}
                    media={attachment.media}
                    name={attachment.name}
                  />
                </MediaFrame>
              ))}
              {extraCount > 0 ? (
                <Chip
                  variant="status"
                  size="xs"
                  tabular
                  className="z-1 h-5 rounded-xs! bg-well px-1 text-[11px] ring-1 ring-border-strong"
                >
                  +{formatNumber(extraCount)}
                </Chip>
              ) : null}
            </div>
            <span className="flex-none font-mono text-[11px] tabular-nums text-ink-muted">
              {formatNumber(prompt.attachments.length)}
            </span>
          </div>
        ) : (
          <span className="min-w-0 flex-1" aria-hidden="true" />
        )}
        <Button
          variant="secondary"
          size="xs"
          className="flex-none whitespace-nowrap px-2 text-ink-primary"
          data-testid={`library-prompt-apply-${prompt.id}`}
          disabled={applying}
          onClick={(event) => {
            event.stopPropagation();
            onApply();
          }}
        >
          {applying ? <LoaderCircle className="spin" size={11} /> : null}
          {primaryLabel}
        </Button>
      </div>
    </article>
  );
});

export interface ProjectAssetCardProps {
  asset: Asset;
  selected?: boolean;
  busy?: boolean;
  adding?: boolean;
  deleting?: boolean;
  onSelect: () => void;
  onBeginDrag: (event: PointerEvent<HTMLElement>) => void;
  onPreview: () => void;
  onAddToCanvas: () => void;
  onSaveToLibrary: () => void;
  onDelete: () => void;
}

export const ProjectAssetCard = memo(function ProjectAssetCard({
  asset,
  selected = false,
  busy = false,
  adding = false,
  deleting = false,
  onSelect,
  onBeginDrag,
  onPreview,
  onAddToCanvas,
  onSaveToLibrary,
  onDelete,
}: ProjectAssetCardProps): ReactElement {
  const { messages } = useLocale();
  const cardRef = useRef<HTMLElement>(null);
  const menu = useCardMenu(false, onSelect, cardRef);
  const name = asset.name || asset.id;
  const notReady = Boolean(asset.status && asset.status !== "ready");
  let statusHint = "";
  if (asset.status === "pending") statusHint = messages.libraryAssetStatusUploading();
  else if (asset.status === "failed") statusHint = messages.libraryAssetStatusUploadFailed();
  else if (notReady) statusHint = messages.libraryAssetStatusNotReady();
  const metricText =
    asset.kind === "audio" ? formatDuration(asset.duration_ms) : formatByteSize(asset.size_bytes);
  const dimensions = formatDimensions(asset.width, asset.height);
  const metricSummary =
    statusHint || [mediaKindLabel(asset.kind), dimensions, metricText].filter(Boolean).join(" · ");

  const runMenuAction = (action: () => void) => {
    menu.handoffFocus();
    action();
  };

  return (
    <article
      ref={cardRef}
      data-media-focus="inset"
      {...cardInteractions(
        cn(
          "group relative flex aspect-video min-w-0 cursor-grab touch-none flex-col overflow-hidden rounded-sm bg-base transition-[box-shadow,opacity] duration-150 ease-optical active:cursor-grabbing [contain-intrinsic-size:auto_112px] [content-visibility:auto]",
          selected
            ? "shadow-card-sm ring-[1.5px] ring-inset ring-focus-ring"
            : "ring-1 ring-inset ring-rim-resting hover:ring-rim-focused",
        ),
        {
          onSelect,
          onActivate: onPreview,
          onBeginDrag: (event) => {
            if (notReady) return;
            onBeginDrag(event);
          },
          onContextMenu: menu.openAtPoint,
          onContextMenuFromKeyboard: menu.openFromKeyboard,
        },
      )}
      data-testid={`library-asset-${asset.id}`}
      data-asset-status={asset.status || "ready"}
      aria-label={messages.libraryProjectAssetCardAriaLabel(name)}
    >
      <MediaFrame
        radius="sm"
        rim={false}
        className="absolute inset-0 size-full rounded-none! bg-base [&>.media-asset-icon]:pb-6 [&_img]:block [&_img]:size-full [&_img]:object-cover [&_video]:block [&_video]:size-full [&_video]:object-cover"
      >
        <MediaAssetVisual kind={asset.kind} media={asset} name={asset.name} />
      </MediaFrame>
      <div
        className={cn(
          "absolute inset-x-1.5 top-1.5 z-2 flex items-center justify-end gap-[5px] transition-opacity duration-150 ease-optical",
          selected
            ? "opacity-100"
            : "library-card-actions opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 has-[[aria-expanded=true]]:opacity-100",
        )}
      >
        <button
          type="button"
          data-media-focus="outer"
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-pill border-0 bg-media-overlay px-2 text-[11px] font-semibold text-ink-primary ring-1 ring-inset ring-border-strong transition-[background-color,color,transform] duration-150 ease-optical hover:not-disabled:bg-accent hover:not-disabled:text-ink-inverse active:scale-[0.97] disabled:cursor-wait disabled:opacity-60"
          data-testid={`library-asset-add-${asset.id}`}
          aria-label={messages.libraryAddAssetToCanvasAriaLabel(name)}
          title={statusHint || messages.libraryActionAddToCanvas()}
          disabled={busy || notReady}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            if (!notReady) onAddToCanvas();
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {adding ? <LoaderCircle className="spin" size={12} /> : <Plus size={12} />}
          <span>{messages.libraryActionAddToCanvas()}</span>
        </button>
        <CardActionMenu
          menu={menu}
          mediaOverlay
          triggerTestID={`library-asset-menu-${asset.id}`}
          triggerLabel={messages.libraryAssetActionsAriaLabel(name)}
          triggerDisabled={busy}
          menuTestID={`library-asset-context-menu-${asset.id}`}
          deleteLabel={messages.libraryActionDeleteAsset()}
          deleteTestID={`library-asset-context-delete-${asset.id}`}
          deleting={deleting}
          deleteHandoffFocus
          onDelete={onDelete}
          primaryItems={
            <>
              <MenuItem
                disabled={busy}
                testID={`library-asset-context-preview-${asset.id}`}
                onClick={() => runMenuAction(onPreview)}
              >
                <Eye size={14} />
                {messages.libraryActionPreview()}
              </MenuItem>
              <MenuItem
                disabled={busy || notReady}
                testID={`library-asset-context-add-${asset.id}`}
                onClick={() => {
                  if (!notReady) runMenuAction(onAddToCanvas);
                }}
              >
                <Plus size={14} />
                {messages.libraryActionAddToCanvas()}
              </MenuItem>
              <MenuItem
                disabled={busy}
                testID={`library-asset-context-save-${asset.id}`}
                onClick={() => runMenuAction(onSaveToLibrary)}
              >
                <Save size={14} />
                {messages.libraryActionSaveToLibrary()}
              </MenuItem>
            </>
          }
        />
      </div>
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-1 grid gap-px bg-linear-to-t from-canvas/92 via-canvas/48 to-transparent px-2.5 pt-3.5 pb-1.5">
        <strong className="truncate text-xs font-semibold text-ink-primary" title={name}>
          {name}
        </strong>
        <span
          className="truncate font-mono text-[11px] tracking-[-0.01em] tabular-nums text-ink-secondary"
          title={metricSummary}
        >
          {metricSummary}
        </span>
      </div>
    </article>
  );
});

export interface DragGhostProps {
  payload: DragPayload;
}

export function DragGhost({ payload }: DragGhostProps): ReactElement {
  const textGhostClass =
    "flex size-full flex-col items-center justify-center gap-1 bg-elevated p-2 text-center text-[11px] text-ink-secondary";
  if (payload.kind === "project-asset") {
    return (
      <MediaAssetVisual kind={payload.asset.kind} media={payload.asset} name={payload.asset.name} />
    );
  }
  if (payload.kind === "library-item") {
    if (payload.item.kind === "text") {
      return (
        <div className={textGhostClass}>
          <FileText size={20} />
          <span className="line-clamp-2">{payload.item.name}</span>
        </div>
      );
    }
    return (
      <MediaAssetVisual
        kind={payload.item.kind}
        media={payload.item.media}
        name={payload.item.name}
      />
    );
  }
  if (payload.kind === "folder") {
    return (
      <div className={textGhostClass}>
        <FolderIcon size={20} />
        <span className="line-clamp-2">{payload.folder.name}</span>
      </div>
    );
  }
  if (payload.kind === "design-sheet") {
    const cover = designSheetCoverItems(payload.sheet.items)[0];
    if (cover) {
      return (
        <MediaAssetVisual
          kind={cover.kind}
          media={cover.media}
          name={payload.sheet.name}
          mode={cover.kind === "audio" ? "icon" : "thumbnail"}
        />
      );
    }
    return (
      <div className={textGhostClass}>
        <Layers3 size={20} />
        <span className="line-clamp-2">{payload.sheet.name}</span>
      </div>
    );
  }
  return (
    <div className={textGhostClass}>
      <FileText size={20} />
      <span className="line-clamp-2">{payload.prompt.name}</span>
    </div>
  );
}
