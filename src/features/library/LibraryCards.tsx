import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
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
  Scissors,
  Trash2,
} from "@/components/ui/icons";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { formatDuration, mediaKindLabel } from "@/features/media/mediaAssets";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import { shouldPreserveNativeContextMenu } from "@/lib/desktopContextMenu";
import type { AssetItem, Folder, SavedPrompt } from "@/mygo";
import { InlineNameInput } from "./InlineNameInput";
import {
  excerpt,
  formatAssetItemMetric,
  type ContextMenuState,
  type DragPayload,
} from "./libraryTypes";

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

const INTERACTIVE_SELECTOR = "button,input,select,[role='menu'],[role='menuitem']";

function isInteractiveTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_SELECTOR));
}

function useCardMenu(renaming: boolean, onSelect: () => void) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState<ContextMenuState | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const inlineEditActiveRef = useRef(renaming);

  useEffect(() => {
    inlineEditActiveRef.current = renaming;
  }, [renaming]);

  const onOpenChange = (open: boolean) => {
    setMenuOpen(open);
    if (!open) {
      setConfirmDelete(false);
      setMenuPoint(null);
    }
  };

  const openAtPoint = (event: MouseEvent<HTMLElement>) => {
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect();
    setMenuPoint({ x: event.clientX, y: event.clientY });
    setConfirmDelete(false);
    setMenuOpen(true);
  };

  const anchor = menuPoint
    ? { getBoundingClientRect: () => new DOMRect(menuPoint.x, menuPoint.y, 0, 0) }
    : undefined;
  return {
    menuOpen,
    menuPoint,
    anchor,
    confirmDelete,
    setConfirmDelete,
    inlineEditActiveRef,
    onOpenChange,
    openAtPoint,
    clearPoint: () => setMenuPoint(null),
  };
}

function cardInteractions(
  baseClass: string,
  opts: {
    selected?: boolean;
    cut?: boolean;
    renaming?: boolean;
    onSelect: () => void;
    onActivate: () => void;
    onBeginDrag: (event: PointerEvent<HTMLElement>) => void;
    onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  },
) {
  return {
    className: [baseClass, opts.selected ? "is-selected" : "", opts.cut ? "is-cut" : ""]
      .filter(Boolean)
      .join(" "),
    role: "group" as const,
    tabIndex: 0,
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (!isInteractiveTarget(event.target)) opts.onSelect();
    },
    onDoubleClick: (event: MouseEvent<HTMLElement>) => {
      if (!isInteractiveTarget(event.target)) opts.onActivate();
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (!opts.renaming && !isInteractiveTarget(event.target)) opts.onBeginDrag(event);
    },
    onContextMenu: opts.onContextMenu,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        opts.onActivate();
      }
    },
  };
}

function CardActionMenu({
  menu,
  triggerTestID,
  triggerLabel,
  deleteLabel,
  deleting,
  primaryItems,
  onStartRename,
  onCut,
  onMove,
  onDelete,
}: {
  menu: ReturnType<typeof useCardMenu>;
  triggerTestID: string;
  triggerLabel: string;
  deleteLabel: string;
  deleting: boolean;
  primaryItems: ReactNode;
  onStartRename: () => void;
  onCut?: () => void;
  onMove: () => void;
  onDelete: () => void;
}) {
  return (
    <Menu open={menu.menuOpen} onOpenChange={menu.onOpenChange}>
      <MenuTrigger
        type="button"
        className="library-card-menu-trigger"
        aria-label={triggerLabel}
        data-testid={triggerTestID}
        onPointerDown={menu.clearPoint}
        onClick={(event) => {
          event.stopPropagation();
          menu.clearPoint();
        }}
      >
        <Ellipsis size={14} />
      </MenuTrigger>
      <MenuContent
        open={menu.menuOpen}
        anchor={menu.anchor}
        align={menu.menuPoint ? "start" : "end"}
        finalFocus={() => !menu.inlineEditActiveRef.current}
      >
        {primaryItems}
        <MenuSeparator />
        <MenuItem
          onClick={() => {
            menu.inlineEditActiveRef.current = true;
            onStartRename();
          }}
        >
          <Pencil size={14} />
          重命名
        </MenuItem>
        {onCut ? (
          <MenuItem onClick={onCut}>
            <Scissors size={14} />
            剪切
          </MenuItem>
        ) : null}
        <MenuItem onClick={onMove}>
          <FolderInput size={14} />
          移动到…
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
            onDelete();
          }}
        >
          <Trash2 size={14} />
          {menu.confirmDelete ? "确认删除" : deleteLabel}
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

/** 3-column folder card supporting drag-drop, inline rename, and context menu */
export function LibraryFolderCard({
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
  const menu = useCardMenu(renaming, onSelect);
  return (
    <article
      {...cardInteractions("library-folder-card", {
        selected,
        cut,
        renaming,
        onSelect,
        onActivate: onOpen,
        onBeginDrag,
        onContextMenu: menu.openAtPoint,
      })}
      data-testid={`library-folder-card-${folder.id}`}
      data-drop-folder-id={folder.id}
      data-drop-active={dropActive ? "true" : undefined}
      aria-label={`文件夹 ${folder.name}`}
    >
      <span className="library-folder-card-icon" aria-hidden="true">
        <FolderIcon size={16} />
      </span>
      <div className="library-folder-card-copy">
        {renaming ? (
          <InlineNameInput
            className="library-inline-input"
            initialValue={folder.name}
            testID={`library-folder-rename-${folder.id}`}
            ariaLabel={`重命名文件夹 ${folder.name}`}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <strong>{folder.name}</strong>
        )}
        <span>{itemCount} 项</span>
      </div>
      <CardActionMenu
        menu={menu}
        triggerTestID={`library-folder-card-menu-${folder.id}`}
        triggerLabel={`文件夹操作 ${folder.name}`}
        deleteLabel="删除空目录"
        deleting={deleting}
        onStartRename={onStartRename}
        onMove={onMove}
        onDelete={onDelete}
        primaryItems={
          <MenuItem onClick={onOpen}>
            <FolderOpen size={14} />
            打开
          </MenuItem>
        }
      />
    </article>
  );
}

function assetItemMetricText(item: AssetItem) {
  if (item.kind === "text") return "剧本片段";
  const dimensions =
    item.media && item.media.width > 0 && item.media.height > 0
      ? `${item.media.width}×${item.media.height}`
      : "";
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

/** 16:9 full-bleed asset item card with hover add-to-canvas and context menu */
export function LibraryAssetItemCard({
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
  const menu = useCardMenu(renaming, onSelect);
  const previewLabel = item.kind === "text" ? "查看文本" : "预览";
  return (
    <article
      {...cardInteractions("library-item-card", {
        selected,
        cut,
        renaming,
        onSelect,
        onActivate: onPreview,
        onBeginDrag,
        onContextMenu: menu.openAtPoint,
      })}
      data-testid={`library-item-${item.id}`}
      aria-label={`资源库条目 ${item.name}`}
    >
      <div className="library-item-visual">
        {item.kind === "text" ? (
          <div className="library-text-item-preview">
            <span>
              <FileText size={18} />
            </span>
            <p>{excerpt(item.text_body ?? "")}</p>
          </div>
        ) : (
          <MediaAssetVisual kind={item.kind} media={item.media} name={item.name} />
        )}
      </div>
      <div className="library-item-top-actions">
        <button
          type="button"
          className="library-item-add"
          data-testid={`library-item-add-${item.id}`}
          aria-label={`添加到画布 ${item.name}`}
          title="添加到画布"
          disabled={adding}
          onClick={(event) => {
            event.stopPropagation();
            onAddToCanvas();
          }}
        >
          {adding ? <LoaderCircle className="spin" size={12} /> : <Plus size={12} />}
          <span>添加到画布</span>
        </button>
        <CardActionMenu
          menu={menu}
          triggerTestID={`library-item-menu-${item.id}`}
          triggerLabel={`条目操作 ${item.name}`}
          deleteLabel="删除"
          deleting={deleting}
          onStartRename={onStartRename}
          onCut={onCut}
          onMove={onMove}
          onDelete={onDelete}
          primaryItems={
            <>
              <MenuItem onClick={onPreview}>
                <Eye size={14} />
                {previewLabel}
              </MenuItem>
              <MenuItem disabled={adding} onClick={onAddToCanvas}>
                <Plus size={14} />
                添加到画布
              </MenuItem>
            </>
          }
        />
      </div>
      <div className="library-item-overlay">
        {renaming ? (
          <InlineNameInput
            className="library-inline-input"
            initialValue={item.name}
            testID={`library-item-rename-${item.id}`}
            ariaLabel={`重命名条目 ${item.name}`}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <strong>{item.name}</strong>
        )}
        <span>{assetItemMetricText(item)}</span>
      </div>
    </article>
  );
}

export interface SavedPromptCardProps extends CommonCardProps {
  prompt: SavedPrompt;
  canApplyToSelected: boolean;
  applying?: boolean;
  onOpen: () => void;
  onApply: () => void;
  onCut: () => void;
}

/** Saved prompt card with up to 3 attachment thumbnails and smart apply button */
export function SavedPromptCard({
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
  const menu = useCardMenu(renaming, onSelect);
  const primaryLabel = canApplyToSelected
    ? "应用到选中节点"
    : `新建${mediaKindLabel(prompt.node_kind)}节点`;
  const visibleThumbs = prompt.attachments.slice(0, 3);
  const extraCount = prompt.attachments.length - visibleThumbs.length;

  return (
    <article
      {...cardInteractions("library-prompt-card", {
        selected,
        cut,
        renaming,
        onSelect,
        onActivate: onOpen,
        onBeginDrag,
        onContextMenu: menu.openAtPoint,
      })}
      data-testid={`library-prompt-${prompt.id}`}
      aria-label={`已保存提示词 ${prompt.name}`}
    >
      <div className="library-prompt-heading">
        <span className="library-prompt-kind">{mediaKindLabel(prompt.node_kind)}</span>
        <CardActionMenu
          menu={menu}
          triggerTestID={`library-prompt-menu-${prompt.id}`}
          triggerLabel={`提示词操作 ${prompt.name}`}
          deleteLabel="删除"
          deleting={deleting}
          onStartRename={onStartRename}
          onCut={onCut}
          onMove={onMove}
          onDelete={onDelete}
          primaryItems={
            <>
              <MenuItem onClick={onOpen}>
                <Eye size={14} />
                查看详情
              </MenuItem>
              <MenuItem disabled={applying} onClick={onApply}>
                <Plus size={14} />
                {primaryLabel}
              </MenuItem>
            </>
          }
        />
      </div>
      {renaming ? (
        <InlineNameInput
          className="library-inline-input"
          initialValue={prompt.name}
          testID={`library-prompt-rename-${prompt.id}`}
          ariaLabel={`重命名提示词 ${prompt.name}`}
          onCommit={onCommitRename}
          onCancel={onCancelRename}
        />
      ) : (
        <strong>{prompt.name}</strong>
      )}
      <p>{excerpt(prompt.prompt)}</p>
      {visibleThumbs.length ? (
        <div className="library-prompt-thumbs">
          {visibleThumbs.map((attachment) => (
            <div key={attachment.id} className="library-prompt-thumb">
              <MediaAssetVisual
                kind={attachment.kind}
                media={attachment.media}
                name={attachment.name}
              />
            </div>
          ))}
          {extraCount > 0 ? <span className="library-prompt-thumb-more">+{extraCount}</span> : null}
        </div>
      ) : null}
      <div className="library-prompt-actions">
        <button
          className="is-primary"
          type="button"
          data-testid={`library-prompt-apply-${prompt.id}`}
          disabled={applying}
          onClick={(event) => {
            event.stopPropagation();
            onApply();
          }}
        >
          {applying ? <LoaderCircle className="spin" size={12} /> : null}
          {primaryLabel}
        </button>
      </div>
    </article>
  );
}

export interface DragGhostProps {
  payload: DragPayload;
}

/** Floating drag preview rendered in portal during pointer drag */
export function DragGhost({ payload }: DragGhostProps): ReactElement {
  if (payload.kind === "project-asset") {
    return (
      <MediaAssetVisual kind={payload.asset.kind} media={payload.asset} name={payload.asset.name} />
    );
  }
  if (payload.kind === "library-item") {
    if (payload.item.kind === "text") {
      return (
        <div className="library-drag-text">
          <FileText size={20} />
          <span>{payload.item.name}</span>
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
      <div className="library-drag-text">
        <FolderIcon size={20} />
        <span>{payload.folder.name}</span>
      </div>
    );
  }
  return (
    <div className="library-drag-text">
      <FileText size={20} />
      <span>{payload.prompt.name}</span>
    </div>
  );
}
