import { memo, useRef, type PointerEvent, type ReactElement, type ReactNode } from "react";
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
import type { AssetItem, Folder, SavedPrompt } from "@/mygo";
import { InlineNameInput } from "./InlineNameInput";
import { cardInteractions, useCardMenu, type CardMenu } from "./libraryCardMenu";
import { excerpt, formatAssetItemMetric, type DragPayload } from "./libraryTypes";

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

/** 3-column folder card supporting drag-drop, inline rename, and context menu */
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

/** 16:9 full-bleed asset item card with hover add-to-canvas and context menu */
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

/** Saved prompt card with up to 3 attachment thumbnails and smart apply button */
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
      {renderPromptCardHeading({
        prompt,
        menu,
        deleting,
        onStartRename,
        onCut,
        onMove,
        onDelete,
        onOpen,
        applying,
        onApply,
        primaryLabel,
      })}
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

interface RenderPromptCardHeadingProps {
  prompt: SavedPrompt;
  menu: CardMenu;
  deleting: boolean;
  onStartRename: () => void;
  onCut: () => void;
  onMove: () => void;
  onDelete: () => void;
  onOpen: () => void;
  applying: boolean;
  onApply: () => void;
  primaryLabel: string;
}

function renderPromptCardHeading({
  prompt,
  menu,
  deleting,
  onStartRename,
  onCut,
  onMove,
  onDelete,
  onOpen,
  applying,
  onApply,
  primaryLabel,
}: RenderPromptCardHeadingProps) {
  return (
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
  );
}
