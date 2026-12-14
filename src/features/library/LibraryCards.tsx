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

function useCardMenu(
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

function cardInteractions(className: string, options: CardInteractionOptions) {
  return {
    "data-library-card": "true",
    className: cn(className, options.cut && "opacity-48"),
    role: "group" as const,
    tabIndex: 0,
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (!isInteractiveTarget(event.target)) options.onSelect();
    },
    onDoubleClick: (event: MouseEvent<HTMLElement>) => {
      if (!isInteractiveTarget(event.target)) options.onActivate();
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (!options.renaming && !isInteractiveTarget(event.target)) {
        options.onBeginDrag(event);
      }
    },
    onContextMenu: options.onContextMenu,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (options.onContextMenuFromKeyboard(event)) return;
      if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        options.onActivate();
      }
    },
  };
}

type CommonCardProps = {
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

function CardActionMenu({
  menu,
  triggerTestID,
  triggerLabel,
  triggerClassName,
  mediaOverlay = false,
  menuTestID,
  deleteLabel,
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
  mediaOverlay?: boolean;
  menuTestID: string;
  deleteLabel: string;
  deleting: boolean;
  deleteHandoffFocus?: boolean;
  primaryItems: ReactNode;
  onStartRename: () => void;
  onCut?: () => void;
  onMove: () => void;
  onDelete: () => void;
}) {
  const { messages } = useLocale();
  return (
    <Menu open={menu.menuOpen} onOpenChange={menu.onOpenChange}>
      <MenuTrigger
        type="button"
        data-media-focus={mediaOverlay ? "outer" : undefined}
        className={cn(
          "grid size-6 flex-none cursor-pointer place-items-center rounded-full border-0 p-0 transition-all duration-150 ease-optical",
          mediaOverlay
            ? "bg-media-overlay text-ink-secondary ring-1 ring-inset ring-border-strong hover:bg-interactive-strong hover:text-ink-primary aria-expanded:bg-interactive-strong aria-expanded:text-ink-primary"
            : "bg-transparent text-ink-secondary hover:bg-interactive-strong hover:text-ink-primary aria-expanded:bg-interactive-strong aria-expanded:text-ink-primary",
          triggerClassName,
        )}
        aria-label={triggerLabel}
        data-testid={triggerTestID}
        onPointerDown={menu.prepareTrigger}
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
        <MenuSeparator />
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
        {onCut ? (
          <MenuItem onClick={onCut}>
            <Scissors size={14} />
            {messages.libraryActionCut()}
          </MenuItem>
        ) : null}
        <MenuItem
          onClick={() => {
            menu.handoffFocus();
            onMove();
          }}
        >
          <FolderInput size={14} />
          {messages.libraryActionMoveTo()}
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          danger
          confirming={menu.confirmDelete}
          disabled={deleting}
          closeOnClick={menu.confirmDelete}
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
          "group relative flex min-w-0 cursor-grab touch-none items-center gap-[9px] rounded-md bg-elevated p-[9px_10px] transition-all duration-150 ease-optical active:cursor-grabbing [contain-intrinsic-size:auto_48px] [content-visibility:auto]",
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
          <strong className="truncate text-xs font-semibold text-ink-primary">{folder.name}</strong>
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
            : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100"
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
  return (
    <article
      ref={cardRef}
      data-media-focus="inset"
      {...cardInteractions(
        cn(
          "group relative flex aspect-video min-w-0 cursor-grab touch-none flex-col overflow-hidden rounded-sm bg-base transition-all duration-150 ease-optical active:cursor-grabbing [contain-intrinsic-size:auto_130px] [content-visibility:auto]",
          selected
            ? "border-[1.5px] border-focus-ring shadow-card-sm"
            : "ring-1 ring-inset ring-rim-resting",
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
      <MediaFrame
        radius="sm"
        rim={false}
        className="absolute inset-0 size-full rounded-none! bg-base [&>.media-asset-icon]:pb-6 [&_img]:block [&_img]:size-full [&_img]:object-cover [&_video]:block [&_video]:size-full [&_video]:object-cover"
      >
        {item.kind === "text" ? (
          <div className="flex h-full gap-2 bg-linear-to-b from-elevated to-base p-2.5 pb-10 text-ink-secondary">
            <span className="grid size-7 flex-none place-items-center rounded-xs bg-interactive-rest">
              <FileText size={18} />
            </span>
            <p className="m-0 line-clamp-3 text-[11.5px] leading-[1.45]">
              {excerpt(item.text_body ?? "")}
            </p>
          </div>
        ) : (
          <MediaAssetVisual kind={item.kind} media={item.media} name={item.name} />
        )}
      </MediaFrame>
      <div
        className={cn(
          "absolute inset-x-1.5 top-1.5 z-2 flex items-center justify-end gap-[5px] transition-opacity duration-150 ease-optical",
          selected
            ? "opacity-100"
            : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 has-[[aria-expanded=true]]:opacity-100",
        )}
      >
        <button
          type="button"
          data-media-focus="outer"
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-pill border-0 bg-media-overlay px-[9px] text-[11px] font-semibold text-ink-primary ring-1 ring-inset ring-border-strong transition-colors duration-150 ease-optical hover:not-disabled:bg-accent hover:not-disabled:text-ink-inverse disabled:cursor-wait disabled:opacity-60"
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
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-1 grid gap-[1px] bg-linear-to-t from-canvas/95 via-canvas/60 to-transparent px-2.5 pt-[22px] pb-2 has-[input]:pointer-events-auto">
        {renaming ? (
          <InlineNameInput
            initialValue={item.name}
            testID={`library-item-rename-${item.id}`}
            ariaLabel={messages.libraryRenameItemAriaLabel(item.name)}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <strong className="truncate text-xs font-semibold text-ink-primary">{item.name}</strong>
        )}
        <span className="truncate font-mono text-[11px] tabular-nums text-ink-secondary">
          {assetItemMetricText(item)}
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
          "relative flex min-h-[152px] min-w-0 cursor-grab touch-none flex-col gap-1.5 overflow-hidden rounded-sm bg-elevated bg-linear-to-br from-interactive-subtle via-transparent to-transparent p-2.5 transition-all duration-150 ease-optical active:cursor-grabbing [contain-intrinsic-size:auto_152px] [content-visibility:auto]",
          selected
            ? "shadow-card-sm ring-[1.5px] ring-inset ring-focus-ring"
            : "ring-1 ring-inset ring-rim-resting",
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
      <div className="flex items-center justify-between gap-2">
        <Chip variant="status" size="xs" className="px-2 ring-0 text-ink-secondary">
          {mediaKindLabel(prompt.node_kind)}
        </Chip>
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
      {renaming ? (
        <InlineNameInput
          initialValue={prompt.name}
          testID={`library-prompt-rename-${prompt.id}`}
          ariaLabel={messages.libraryRenamePromptAriaLabel(prompt.name)}
          onCommit={onCommitRename}
          onCancel={onCancelRename}
        />
      ) : (
        <strong className="truncate text-xs font-semibold text-ink-primary">{prompt.name}</strong>
      )}
      <p className="m-0 line-clamp-2 min-h-8 text-[11.5px] leading-[1.45] text-ink-secondary">
        {excerpt(archivedPromptTokensDisplayText(prompt.prompt, prompt.attachments))}
      </p>
      {visibleThumbs.length ? (
        <div className="flex items-center gap-[5px]">
          {visibleThumbs.map((attachment) => (
            <MediaFrame
              key={attachment.id}
              radius="xs"
              className="h-6 w-9 flex-none bg-base [&_img]:block [&_img]:size-full [&_img]:object-cover [&_small]:hidden [&_video]:block [&_video]:size-full [&_video]:object-cover"
            >
              <MediaAssetVisual
                kind={attachment.kind}
                media={attachment.media}
                name={attachment.name}
              />
            </MediaFrame>
          ))}
          {extraCount > 0 ? (
            <Chip variant="status" size="xs" tabular className="h-6 rounded-xs! px-1.5 ring-0">
              +{formatNumber(extraCount)}
            </Chip>
          ) : null}
        </div>
      ) : null}
      <div className="mt-auto flex min-w-0 items-center gap-1 pt-0.5">
        <Button
          variant="primary"
          size="sm"
          className="h-[26px]! w-full gap-[5px]! px-2.5! text-[11.5px]! hover:not-disabled:transform-none!"
          data-testid={`library-prompt-apply-${prompt.id}`}
          disabled={applying}
          onClick={(event) => {
            event.stopPropagation();
            onApply();
          }}
        >
          {applying ? <LoaderCircle className="spin" size={12} /> : null}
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
  selected: _selected = false,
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

  const runMenuAction = (action: () => void) => {
    menu.handoffFocus();
    action();
  };

  const overlayIconBtnClass =
    "grid size-6 cursor-pointer place-items-center rounded-full border-0 bg-media-overlay p-0 text-ink-secondary transition-colors duration-150 ease-optical hover:not-disabled:bg-media-overlay hover:not-disabled:text-ink-primary disabled:cursor-wait disabled:opacity-55";

  return (
    <article
      ref={cardRef}
      data-media-focus="inset"
      {...cardInteractions(
        "group relative flex h-[146px] cursor-grab touch-none flex-col overflow-hidden rounded-md bg-elevated shadow-card-sm active:cursor-grabbing [contain-intrinsic-size:auto_146px] [content-visibility:auto]",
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
        className="min-h-0 flex-1 rounded-none! bg-base [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
      >
        <MediaAssetVisual kind={asset.kind} media={asset} name={asset.name} />
      </MediaFrame>
      <div className="grid gap-[1px] bg-linear-to-t from-canvas/95 to-canvas/70 px-[9px] pt-2 pb-[9px]">
        <strong className="truncate text-[11.5px] font-semibold text-ink-primary">{name}</strong>
        <span className="truncate font-mono text-[11px] tabular-nums text-ink-muted">
          {mediaKindLabel(asset.kind)}
          {dimensions ? ` · ${dimensions}` : ""}
        </span>
        <small className="truncate font-mono text-[11px] tabular-nums text-ink-muted">
          {statusHint || metricText}
        </small>
      </div>
      <div className="absolute inset-x-1.5 top-1.5 z-2 flex items-center justify-between gap-[5px] opacity-0 transition-opacity duration-150 ease-optical group-hover:opacity-100 group-focus-within:opacity-100 has-[[aria-expanded=true]]:opacity-100">
        <button
          className={cn(overlayIconBtnClass, "text-ink-primary")}
          data-media-focus="outer"
          data-testid={`library-asset-preview-${asset.id}`}
          type="button"
          aria-label={messages.libraryPreviewAssetAriaLabel(name)}
          title={messages.libraryPreviewAssetTitle()}
          disabled={busy}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onPreview();
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <Eye size={13} />
        </button>
        <div className="flex items-center gap-1">
          <button
            className={cn(
              overlayIconBtnClass,
              "text-ink-primary hover:not-disabled:bg-accent hover:not-disabled:text-ink-inverse",
            )}
            data-media-focus="outer"
            type="button"
            aria-label={messages.libraryAddAssetToCanvasAriaLabel(name)}
            title={statusHint || messages.libraryActionAddToCanvas()}
            data-testid={`library-asset-add-${asset.id}`}
            disabled={busy || notReady}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              if (!notReady) onAddToCanvas();
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            {adding ? <LoaderCircle className="spin" size={13} /> : <Plus size={13} />}
          </button>
          <button
            className={overlayIconBtnClass}
            data-media-focus="outer"
            type="button"
            aria-label={messages.librarySaveAssetAriaLabel(name)}
            title={messages.libraryActionSaveToLibrary()}
            data-testid={`library-asset-save-${asset.id}`}
            disabled={busy}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onSaveToLibrary();
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <Save size={13} />
          </button>
          <Menu open={menu.menuOpen} onOpenChange={menu.onOpenChange}>
            <MenuTrigger
              type="button"
              data-media-focus="outer"
              className={cn(
                overlayIconBtnClass,
                "aria-expanded:bg-media-overlay aria-expanded:text-ink-primary",
              )}
              aria-label={messages.libraryAssetActionsAriaLabel(name)}
              data-testid={`library-asset-menu-${asset.id}`}
              disabled={busy}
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
              data-testid={`library-asset-context-menu-${asset.id}`}
            >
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
              <MenuSeparator />
              <MenuItem
                danger
                disabled={busy}
                testID={`library-asset-context-delete-${asset.id}`}
                onClick={() => runMenuAction(onDelete)}
              >
                <Trash2 size={14} />
                {messages.libraryActionDeleteAsset()}
              </MenuItem>
            </MenuContent>
          </Menu>
          <button
            className={cn(
              overlayIconBtnClass,
              "hover:not-disabled:bg-status-danger-strong hover:not-disabled:text-ink-on-strong",
            )}
            data-media-focus="outer"
            data-testid={`library-asset-delete-${asset.id}`}
            type="button"
            aria-label={messages.libraryDeleteAssetAriaLabel(name)}
            title={messages.libraryActionDeleteAsset()}
            disabled={busy}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            {deleting ? <LoaderCircle className="spin" size={13} /> : <Trash2 size={13} />}
          </button>
        </div>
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
  return (
    <div className={textGhostClass}>
      <FileText size={20} />
      <span className="line-clamp-2">{payload.prompt.name}</span>
    </div>
  );
}
