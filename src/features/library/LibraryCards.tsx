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
import { formatBytes, formatDuration, mediaKindLabel } from "@/lib/mediaAssets";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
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
  if (!prompt) return "应用";
  if (canApplyPromptToSelected(prompt, selectedNode)) return "应用到选中节点";
  return `新建${mediaKindLabel(prompt.node_kind)}节点`;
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
  selected?: boolean;
  cut?: boolean;
  renaming?: boolean;
  onSelect: () => void;
  onActivate: () => void;
  onBeginDrag: (event: PointerEvent<HTMLElement>) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  onContextMenuFromKeyboard: (event: KeyboardEvent<HTMLElement>) => boolean;
};

function cardInteractions(baseClass: string, options: CardInteractionOptions) {
  return {
    className: [baseClass, options.selected ? "is-selected" : "", options.cut ? "is-cut" : ""]
      .filter(Boolean)
      .join(" "),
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
  return (
    <Menu open={menu.menuOpen} onOpenChange={menu.onOpenChange}>
      <MenuTrigger
        type="button"
        className="library-card-menu-trigger"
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
          重命名
        </MenuItem>
        {onCut ? (
          <MenuItem onClick={onCut}>
            <Scissors size={14} />
            剪切
          </MenuItem>
        ) : null}
        <MenuItem
          onClick={() => {
            menu.handoffFocus();
            onMove();
          }}
        >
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
            if (deleteHandoffFocus) menu.handoffFocus();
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
  const cardRef = useRef<HTMLElement>(null);
  const menu = useCardMenu(renaming, onSelect, cardRef);
  return (
    <article
      ref={cardRef}
      {...cardInteractions("library-folder-card", {
        selected,
        cut,
        renaming,
        onSelect,
        onActivate: onOpen,
        onBeginDrag,
        onContextMenu: menu.openAtPoint,
        onContextMenuFromKeyboard: menu.openFromKeyboard,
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
        menuTestID={`library-folder-context-menu-${folder.id}`}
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
});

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
  const cardRef = useRef<HTMLElement>(null);
  const menu = useCardMenu(renaming, onSelect, cardRef);
  const previewLabel = item.kind === "text" ? "查看文本" : "预览";
  return (
    <article
      ref={cardRef}
      {...cardInteractions("library-item-card", {
        selected,
        cut,
        renaming,
        onSelect,
        onActivate: onPreview,
        onBeginDrag,
        onContextMenu: menu.openAtPoint,
        onContextMenuFromKeyboard: menu.openFromKeyboard,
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
          menuTestID={`library-item-context-menu-${item.id}`}
          deleteLabel="删除"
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
  const cardRef = useRef<HTMLElement>(null);
  const menu = useCardMenu(renaming, onSelect, cardRef);
  const primaryLabel = canApplyToSelected
    ? "应用到选中节点"
    : `新建${mediaKindLabel(prompt.node_kind)}节点`;
  const visibleThumbs = prompt.attachments.slice(0, 3);
  const extraCount = prompt.attachments.length - visibleThumbs.length;

  return (
    <article
      ref={cardRef}
      {...cardInteractions("library-prompt-card", {
        selected,
        cut,
        renaming,
        onSelect,
        onActivate: onOpen,
        onBeginDrag,
        onContextMenu: menu.openAtPoint,
        onContextMenuFromKeyboard: menu.openFromKeyboard,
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
          menuTestID={`library-prompt-context-menu-${prompt.id}`}
          deleteLabel="删除"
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
                查看详情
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
  const cardRef = useRef<HTMLElement>(null);
  const menu = useCardMenu(false, onSelect, cardRef);
  const name = asset.name || asset.id;
  const notReady = Boolean(asset.status && asset.status !== "ready");
  let statusHint = "";
  if (asset.status === "pending") statusHint = "上传中，暂不可添加到画布";
  else if (asset.status === "failed") statusHint = "上传失败，暂不可添加到画布";
  else if (notReady) statusHint = "素材尚未就绪，暂不可添加到画布";
  const metricText =
    asset.kind === "audio" ? formatDuration(asset.duration_ms) : formatBytes(asset.size_bytes);

  const runMenuAction = (action: () => void) => {
    menu.handoffFocus();
    action();
  };

  return (
    <article
      ref={cardRef}
      {...cardInteractions("library-asset-card", {
        selected,
        onSelect,
        onActivate: onPreview,
        onBeginDrag: (event) => {
          if (notReady) return;
          onBeginDrag(event);
        },
        onContextMenu: menu.openAtPoint,
        onContextMenuFromKeyboard: menu.openFromKeyboard,
      })}
      data-testid={`library-asset-${asset.id}`}
      data-asset-status={asset.status || "ready"}
      aria-label={`素材 ${name}`}
    >
      <div className="library-asset-visual">
        <MediaAssetVisual kind={asset.kind} media={asset} name={asset.name} />
      </div>
      <div className="library-asset-copy">
        <strong>{name}</strong>
        <span>
          {mediaKindLabel(asset.kind)}
          {asset.width > 0 && asset.height > 0 ? ` · ${asset.width}×${asset.height}` : ""}
        </span>
        <small>{statusHint || metricText}</small>
      </div>
      <div className="library-asset-actions">
        <button
          className="library-asset-preview"
          type="button"
          aria-label={`预览素材 ${name}`}
          title="预览素材"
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
        <div className="library-asset-action-group">
          <button
            className="library-asset-add"
            type="button"
            aria-label={`将 ${name} 添加到画布`}
            title={statusHint || "添加到画布"}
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
            className="library-asset-save"
            type="button"
            aria-label={`将 ${name} 保存到资源库`}
            title="保存到资源库"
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
              className="library-asset-menu-trigger"
              aria-label={`素材操作 ${name}`}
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
                预览
              </MenuItem>
              <MenuItem
                disabled={busy || notReady}
                testID={`library-asset-context-add-${asset.id}`}
                onClick={() => {
                  if (!notReady) runMenuAction(onAddToCanvas);
                }}
              >
                <Plus size={14} />
                添加到画布
              </MenuItem>
              <MenuItem
                disabled={busy}
                testID={`library-asset-context-save-${asset.id}`}
                onClick={() => runMenuAction(onSaveToLibrary)}
              >
                <Save size={14} />
                保存到资源库
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                danger
                disabled={busy}
                testID={`library-asset-context-delete-${asset.id}`}
                onClick={() => runMenuAction(onDelete)}
              >
                <Trash2 size={14} />
                删除素材
              </MenuItem>
            </MenuContent>
          </Menu>
          <button
            className="library-asset-delete"
            type="button"
            aria-label={`删除素材 ${name}`}
            title="删除素材"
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
