import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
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
} from "../ui/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "../ui/menu";
import type { Asset, AssetItem, AssetUsage, CanvasNode, Folder, SavedPrompt } from "../../mygo";
import { formatDuration, mediaKindLabel, roleLabel } from "../../mediaAssets";
import { MediaAssetVisual } from "./MediaAssetVisual";
import { formatAssetItemMetric } from "./SaveLibraryDialogs";

export type LibraryScope = "project-library" | "global-library" | "project-assets";
export type AssetFilter = "all" | "image" | "video" | "audio";
export type ItemFilter = "all" | "assets" | "prompts";
export type FolderFilter = "all" | string;
export type UsageReport = {
  asset: Asset;
  tier: 1 | 2;
  scopeExpanded: boolean;
  expectedAffectedOutputIDs: string[];
  usages: { usage: AssetUsage; node?: CanvasNode }[];
};
export type DragPayload =
  | { kind: "project-asset"; asset: Asset }
  | { kind: "library-item"; item: AssetItem }
  | { kind: "prompt"; prompt: SavedPrompt }
  | { kind: "folder"; folder: Folder };
export type DragState = {
  payload: DragPayload;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
  mode?: "organize" | "canvas-drop";
};
export type ClipboardItem = {
  kind: "asset" | "prompt";
  id: string;
  name: string;
  scope: string;
  folderID: string;
};
export type ContextMenuState = {
  x: number;
  y: number;
  targetKind?: "folder" | "asset" | "prompt" | "blank";
  targetID?: string;
};
export type PendingDelete = { kind: "folder" | "asset" | "prompt"; id: string; name: string };
export type InlineEditState = {
  kind: "folder" | "asset" | "prompt";
  id: string;
  name: string;
  surface: "tree" | "grid";
};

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

/** Reusable inline input with IME guard and Escape/Blur race prevention */
export function InlineNameInput({
  initialValue,
  placeholder,
  className,
  testID,
  ariaLabel,
  onCommit,
  onCancel,
}: {
  initialValue: string;
  placeholder?: string;
  className?: string;
  testID?: string;
  ariaLabel?: string;
  onCommit: (nextName: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const closedRef = useRef(false);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const commit = () => {
    if (closedRef.current) return;
    closedRef.current = true;
    const trimmed = value.trim();
    if (!trimmed) {
      onCancel();
      return;
    }
    onCommit(trimmed);
  };
  const cancel = () => {
    if (!closedRef.current) {
      closedRef.current = true;
      onCancel();
    }
  };

  return (
    <input
      ref={inputRef}
      type="text"
      className={className}
      data-testid={testID}
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || composingRef.current) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        } else if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          commit();
        }
      }}
      onBlur={() => {
        if (closedRef.current) return;
        const trimmed = value.trim();
        if (trimmed && trimmed !== initialValue.trim()) {
          commit();
          return;
        }
        cancel();
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    />
  );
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
}: CommonCardProps & {
  folder: Folder;
  itemCount: number;
  dropActive?: boolean;
  onOpen: () => void;
}) {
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
}: CommonCardProps & {
  item: AssetItem;
  adding?: boolean;
  onPreview: () => void;
  onAddToCanvas: () => void;
  onCut: () => void;
}) {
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
}: CommonCardProps & {
  prompt: SavedPrompt;
  canApplyToSelected: boolean;
  applying?: boolean;
  onOpen: () => void;
  onApply: () => void;
  onCut: () => void;
}) {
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

/** Floating drag preview rendered in portal during pointer drag */
export function DragGhost({ payload }: { payload: DragPayload }) {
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

/** Two-tier asset usage warning / detach confirmation dialog */
export function AssetUsageDialog({
  usage,
  deleting,
  onClose,
  onConfirmDetach,
}: {
  usage: UsageReport | null;
  deleting: string;
  onClose: () => void;
  onConfirmDetach: () => void;
}) {
  const isTier2 = usage?.tier === 2;
  return (
    <Dialog open={Boolean(usage)} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="asset-usage-dialog"
        data-testid="asset-usage-dialog"
        data-tier={isTier2 ? "2" : undefined}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <DialogTitle>{isTier2 ? "删除将解除历史生成参考" : "无法删除正在使用的素材"}</DialogTitle>
        <DialogDescription>
          {isTier2
            ? `${usage.asset.name || usage.asset.id} 仍被以下成果的历史生成记录引用。确认后仅解除历史参考关联并删除素材，成果与配方保留`
            : `${usage?.asset.name || usage?.asset.id} 仍被以下位置直接引用，必须先解除这些引用`}
        </DialogDescription>
        {isTier2 && usage.scopeExpanded ? (
          <p className="asset-usage-expanded" role="status">
            删除影响范围已变化，请核对最新成果清单后再次确认
          </p>
        ) : null}
        <div className="asset-usage-list">
          {isTier2
            ? usageOutputGroups(usage.usages.map(({ usage: entry }) => entry)).map((group) => (
                <div
                  key={group.outputAssetID}
                  className="asset-usage-item"
                  data-testid={`asset-usage-output-${group.outputAssetID}`}
                >
                  <strong>{group.outputName || group.outputAssetID}</strong>
                  <span>
                    {group.entries.map((entry) => metadataSlotLabel(entry.location)).join(" · ")}
                  </span>
                </div>
              ))
            : (usage?.usages ?? []).map(({ usage: entry, node }) => (
                <div
                  key={`${entry.node_id}-${entry.location}`}
                  className="asset-usage-item"
                  data-testid={`asset-usage-${entry.node_id || entry.kind}`}
                >
                  <strong>{usageNodeLabel(entry, node)}</strong>
                  <span>{usageDetail(entry, node)}</span>
                </div>
              ))}
        </div>
        <div className="asset-usage-actions">
          {isTier2 ? (
            <button
              className="is-secondary"
              type="button"
              disabled={deleting === usage.asset.id}
              onClick={onClose}
            >
              取消
            </button>
          ) : null}
          <button
            type="button"
            data-testid={isTier2 ? "confirm-detach-delete" : undefined}
            disabled={isTier2 && deleting === usage.asset.id}
            onClick={() => (isTier2 ? onConfirmDetach() : onClose())}
          >
            {isTier2 ? "解除历史参考关联并彻底删除" : "知道了"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Returns a single-line excerpt truncated to 92 characters */
export function excerpt(value: string) {
  const compact = value.trim().replace(/\s+/g, " ");
  if (!compact) return "空内容";
  return compact.length > 92 ? `${compact.slice(0, 92)}…` : compact;
}

/** Returns sorted unique output asset IDs referenced in usages */
export function uniqueOutputIDs(usages: AssetUsage[]) {
  return Array.from(new Set(usages.map((usage) => usage.output_asset_id).filter(Boolean))).sort();
}

/** Groups tier-2 metadata usages by output asset ID */
export function usageOutputGroups(usages: AssetUsage[]) {
  const groups = new Map<
    string,
    { outputAssetID: string; outputName: string; entries: AssetUsage[] }
  >();
  for (const usage of usages) {
    const existing = groups.get(usage.output_asset_id);
    if (existing) {
      existing.entries.push(usage);
      continue;
    }
    groups.set(usage.output_asset_id, {
      outputAssetID: usage.output_asset_id,
      outputName: usage.output_name,
      entries: [usage],
    });
  }
  return Array.from(groups.values()).sort((left, right) =>
    (left.outputName || left.outputAssetID).localeCompare(right.outputName || right.outputAssetID),
  );
}

/** Formats a metadata slot location string into a human-readable slot label */
export function metadataSlotLabel(location: string) {
  const match = /^metadata_input:(\d+):(.*)$/.exec(location);
  if (!match) return "历史生成参考";
  return `槽位 ${Number(match[1]) + 1} · ${roleLabel(match[2] || "reference")}`;
}

/** Maps an asset usage kind code to its Chinese display label */
export function usageKindLabel(kind: string) {
  switch (kind) {
    case "node_content":
      return "当前节点内容";
    case "node_draft":
      return "节点草稿参考素材";
    case "generation_task_input":
      return "生成任务输入";
    case "generation_version_output":
      return "生成版本成果";
    default:
      return "素材引用";
  }
}

/** Formats the heading label for a tier-1 asset usage entry */
export function usageNodeLabel(entry: AssetUsage, node?: CanvasNode) {
  if (node) return `${mediaKindLabel(node.node.type)}节点`;
  if (entry.node_id) return `节点 ${entry.node_id}`;
  return usageKindLabel(entry.kind);
}

/** Formats the detail description for a tier-1 asset usage entry */
export function usageDetail(entry: AssetUsage, node?: CanvasNode) {
  const label = usageKindLabel(entry.kind);
  if (node) return `${label} · 画布位置 ${Math.round(node.x)}, ${Math.round(node.y)}`;
  if (entry.node_id) return `${label} · 画布位置不可用`;
  return label;
}
