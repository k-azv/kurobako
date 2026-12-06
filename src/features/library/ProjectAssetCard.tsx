import type { CardMenu } from "@/features/library/libraryCardMenu";
import { memo, useRef, type PointerEvent, type ReactElement } from "react";
import { Ellipsis, Eye, LoaderCircle, Plus, Save, Trash2 } from "@/components/ui/icons";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { formatBytes, formatDuration, mediaKindLabel } from "@/features/media/mediaAssets";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import type { Asset } from "@/mygo";
import { cardInteractions, useCardMenu } from "./libraryCardMenu";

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

/** Project media asset card with drag, preview, add-to-canvas, save, and deletion actions */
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
        onBeginDrag,
        onContextMenu: menu.openAtPoint,
        onContextMenuFromKeyboard: menu.openFromKeyboard,
      })}
      data-testid={`library-asset-${asset.id}`}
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
        <small>
          {asset.kind === "audio"
            ? formatDuration(asset.duration_ms)
            : formatBytes(asset.size_bytes)}
        </small>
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
            title="添加到画布"
            data-testid={`library-asset-add-${asset.id}`}
            disabled={busy}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onAddToCanvas();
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
          {renderProjectAssetMenu({
            menu,
            name,
            asset,
            busy,
            runMenuAction,
            onPreview,
            onAddToCanvas,
            onSaveToLibrary,
            onDelete,
          })}
          {renderProjectAssetDelete({ name, busy, onDelete, deleting })}
        </div>
      </div>
    </article>
  );
});

interface RenderProjectAssetMenuProps {
  menu: CardMenu;
  name: string;
  asset: Asset;
  busy: boolean;
  runMenuAction: (action: () => void) => void;
  onPreview: () => void;
  onAddToCanvas: () => void;
  onSaveToLibrary: () => void;
  onDelete: () => void;
}

function renderProjectAssetMenu({
  menu,
  name,
  asset,
  busy,
  runMenuAction,
  onPreview,
  onAddToCanvas,
  onSaveToLibrary,
  onDelete,
}: RenderProjectAssetMenuProps) {
  return (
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
          disabled={busy}
          testID={`library-asset-context-add-${asset.id}`}
          onClick={() => runMenuAction(onAddToCanvas)}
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
  );
}

interface RenderProjectAssetDeleteProps {
  name: string;
  busy: boolean;
  onDelete: () => void;
  deleting: boolean;
}

function renderProjectAssetDelete({
  name,
  busy,
  onDelete,
  deleting,
}: RenderProjectAssetDeleteProps) {
  return (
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
  );
}
