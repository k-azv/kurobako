import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../ui/dialog";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../ui/tabs";
import {
  FileText,
  FolderOpen,
  Eye,
  Library,
  LoaderCircle,
  Trash2,
  X,
} from "../ui/icons";
import {
  Assets,
  Projects,
  events,
  type Asset,
  type AssetUsage,
  type CanvasNode,
} from "../../mygo";
import {
  formatBytes,
  formatDuration,
  isMediaKind,
  mediaKindLabel,
} from "../../mediaAssets";
import { MediaAssetVisual } from "./MediaAssetVisual";

type LibraryScope = "project-library" | "global-library" | "project-assets";
type AssetFilter = "all" | "image" | "video" | "audio";

type UsageReport = {
  asset: Asset;
  usages: { usage: AssetUsage; node?: CanvasNode }[];
};

type DragState = {
  asset: Asset;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
};

export function LibraryModal({
  open,
  projectID,
  onOpenChange,
  onDropAsset,
  onPreview,
}: {
  open: boolean;
  projectID: string;
  onOpenChange: (open: boolean) => void;
  onDropAsset: (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  onPreview: (asset: Asset) => void;
}) {
  const [scope, setScope] = useState<LibraryScope>("project-library");
  const [filter, setFilter] = useState<AssetFilter>("all");
  const [assets, setAssets] = useState<Asset[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState("");
  const [usage, setUsage] = useState<UsageReport | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const dropRef = useRef(onDropAsset);
  const closeRef = useRef(onOpenChange);

  const cancelDrag = useCallback(() => {
    dragRef.current = null;
    setDrag(null);
    document.body.classList.remove("library-dragging");
  }, []);

  const requestOpenChange = useCallback(
    (next: boolean) => {
      if (!next) cancelDrag();
      onOpenChange(next);
    },
    [cancelDrag, onOpenChange],
  );

  dropRef.current = onDropAsset;
  closeRef.current = requestOpenChange;

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const values = await Assets.listProjectAssets(projectID);
      setAssets(values.filter((asset) => isMediaKind(asset.kind)));
      setError("");
    } catch (cause) {
      setError(message(cause));
    } finally {
      setLoading(false);
    }
  }, [projectID]);

  useEffect(() => {
    if (!open) return;
    setScope("project-library");
    setFilter("all");
    setError("");
    void refresh();
  }, [open, refresh]);

  useEffect(() => {
    if (!open) cancelDrag();
  }, [cancelDrag, open]);

  useEffect(() => {
    if (!open) return;
    return events.resourceChanged.on((change) => {
      if (change.resource !== "asset" && change.resource !== "project") return;
      void refresh();
    });
  }, [open, refresh]);

  useEffect(() => {
    if (!open) return;
    const move = (event: PointerEvent) => {
      const current = dragRef.current;
      if (!current) return;
      const distance = Math.hypot(
        event.clientX - current.startX,
        event.clientY - current.startY,
      );
      const next = {
        ...current,
        x: event.clientX,
        y: event.clientY,
        active: current.active || distance > 5,
      };
      dragRef.current = next;
      if (!next.active) return;
      document.body.classList.add("library-dragging");
      setDrag(next);
    };
    const up = (event: PointerEvent) => {
      const current = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (!current?.active) {
        document.body.classList.remove("library-dragging");
        return;
      }
      const pane = document
        .querySelector<HTMLElement>(".react-flow__pane")
        ?.getBoundingClientRect();
      if (
        !pane ||
        event.clientX < pane.left ||
        event.clientX > pane.right ||
        event.clientY < pane.top ||
        event.clientY > pane.bottom
      ) {
        document.body.classList.remove("library-dragging");
        setError("请将素材拖到画布内");
        return;
      }
      const target = document
        .elementsFromPoint(event.clientX, event.clientY)
        .map((element) => element.closest<HTMLElement>(".react-flow__node"))
        .find((element): element is HTMLElement => Boolean(element));
      document.body.classList.remove("library-dragging");
      void dropRef
        .current(
          current.asset,
          target?.dataset.id,
          { x: event.clientX, y: event.clientY },
        )
        .then(() => {
          setError("");
          closeRef.current(false);
        })
        .catch((cause) => setError(message(cause)));
    };
    const cancel = () => cancelDrag();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      cancelDrag();
    };
  }, [cancelDrag, open]);

  const filtered = useMemo(
    () =>
      filter === "all"
        ? assets
        : assets.filter((asset) => asset.kind === filter),
    [assets, filter],
  );

  const beginDrag = (asset: Asset, event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    const value = {
      asset,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      active: false,
    };
    dragRef.current = value;
    setDrag(value);
  };

  const requestDelete = async (asset: Asset) => {
    setDeleting(asset.id);
    try {
      const usages = await Assets.assetUsages(asset.id);
      if (usages.length) {
        await showUsage(asset, usages);
        return;
      }
      try {
        await Assets.deleteAsset(asset.id);
        await refresh();
      } catch (cause) {
        const latest = await Assets.assetUsages(asset.id);
        if (latest.length) {
          await showUsage(asset, latest);
          return;
        }
        throw cause;
      }
    } catch (cause) {
      setError(message(cause));
    } finally {
      setDeleting("");
    }
  };

  const showUsage = async (asset: Asset, usages: AssetUsage[]) => {
    const canvas = await Projects.getCanvas(projectID);
    const byID = new Map(canvas.nodes.map((record) => [record.node.id, record]));
    setUsage({
      asset,
      usages: usages.map((entry) => ({
        usage: entry,
        node: byID.get(entry.node_id),
      })),
    });
  };

  return (
    <Dialog open={open} onOpenChange={requestOpenChange}>
      <DialogContent
        className="library-modal"
        backdropClassName={drag?.active ? "is-dragging-out" : undefined}
        data-testid="library-modal"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            requestOpenChange(false);
          }
        }}
      >
        <Tabs
          value={scope}
          onValueChange={(value) => setScope(value as LibraryScope)}
          className="library-scope-tabs"
        >
          <header className="library-modal-header">
            <TabsList aria-label="资源库范围">
              <TabsTab value="project-library" data-testid="library-tab-project">
                项目资源库
              </TabsTab>
              <TabsTab value="global-library" data-testid="library-tab-global">
                全局资源库
              </TabsTab>
              <TabsTab value="project-assets" data-testid="library-tab-assets">
                本项目素材
              </TabsTab>
            </TabsList>
            <DialogTitle className="sr-only">资源库</DialogTitle>
            <button
              type="button"
              aria-label="关闭资源库"
              title="关闭资源库"
              onClick={() => requestOpenChange(false)}
            >
              <X size={17} />
            </button>
          </header>

          <TabsPanel value="project-library" className="library-panel">
            <LibraryTreeShell title="项目资源库" />
          </TabsPanel>
          <TabsPanel value="global-library" className="library-panel">
            <LibraryTreeShell title="全局资源库" />
          </TabsPanel>
          <TabsPanel value="project-assets" className="library-panel">
            <div className="library-assets-toolbar">
              <div className="library-kind-filters" role="group" aria-label="素材类型">
                {(
                  [
                    ["all", "全部"],
                    ["video", "视频"],
                    ["image", "图片"],
                    ["audio", "音频"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className={filter === value ? "is-active" : ""}
                    aria-pressed={filter === value}
                    data-testid={`library-filter-${value}`}
                    onClick={() => setFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span>{filtered.length} 项</span>
            </div>
            {loading ? (
              <div className="library-empty">
                <LoaderCircle className="spin" size={24} />
                <strong>正在读取本项目素材</strong>
              </div>
            ) : filtered.length ? (
              <div className="library-assets-grid">
                {filtered.map((asset) => (
                  <article
                    key={asset.id}
                    className="library-asset-card"
                    data-testid={`library-asset-${asset.id}`}
                    role="group"
                    tabIndex={0}
                    aria-label={`素材 ${asset.name || asset.id}`}
                    onPointerDown={(event) => beginDrag(asset, event)}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      onPreview(asset);
                    }}
                    onDoubleClick={(event) => {
                      if ((event.target as Element).closest("button")) return;
                      onPreview(asset);
                    }}
                  >
                    <div className="library-asset-visual">
                      <MediaAssetVisual
                        kind={asset.kind}
                        media={asset}
                        name={asset.name}
                      />
                    </div>
                    <div className="library-asset-copy">
                      <strong>{asset.name || asset.id}</strong>
                      <span>
                        {mediaKindLabel(asset.kind)}
                        {asset.width > 0 && asset.height > 0
                          ? ` · ${asset.width}×${asset.height}`
                          : ""}
                      </span>
                      <small>
                        {asset.kind === "audio"
                          ? formatDuration(asset.duration_ms)
                          : formatBytes(asset.size_bytes)}
                      </small>
                    </div>
                    <button
                      className="library-asset-preview"
                      type="button"
                      aria-label={`预览素材 ${asset.name || asset.id}`}
                      title="预览素材"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        onPreview(asset);
                      }}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      <Eye size={13} />
                    </button>
                    <button
                      className="library-asset-delete"
                      type="button"
                      aria-label={`删除素材 ${asset.name || asset.id}`}
                      title="删除素材"
                      disabled={deleting === asset.id}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={() => void requestDelete(asset)}
                    >
                      {deleting === asset.id ? (
                        <LoaderCircle className="spin" size={13} />
                      ) : (
                        <Trash2 size={13} />
                      )}
                    </button>
                  </article>
                ))}
              </div>
            ) : (
              <div className="library-empty">
                <Library size={24} />
                <strong>当前类型暂无本项目素材</strong>
                <span>从画布导入或拖入本地媒体后会显示在这里</span>
              </div>
            )}
          </TabsPanel>
        </Tabs>
        {error ? (
          <p className="library-error" role="alert">
            {error}
          </p>
        ) : null}
      </DialogContent>

      <Dialog open={Boolean(usage)} onOpenChange={(next) => !next && setUsage(null)}>
        <DialogContent
          className="asset-usage-dialog"
          data-testid="asset-usage-dialog"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setUsage(null);
            }
          }}
        >
          <DialogTitle>无法删除正在使用的素材</DialogTitle>
          <DialogDescription>
            {usage?.asset.name || usage?.asset.id} 仍被以下位置引用
          </DialogDescription>
          <div className="asset-usage-list">
            {usage?.usages.map(({ usage: entry, node }) => (
              <div
                key={`${entry.node_id}-${entry.location}`}
                className="asset-usage-item"
                data-testid={`asset-usage-${entry.node_id}`}
              >
                <strong>
                  {node
                    ? `${mediaKindLabel(node.node.type)}节点`
                    : `节点 ${entry.node_id}`}
                </strong>
                <span>
                  {entry.location.startsWith("draft:")
                    ? "草稿参考素材"
                    : "当前节点内容"}
                  {node
                    ? ` · 画布位置 ${Math.round(node.x)}, ${Math.round(node.y)}`
                    : " · 画布位置不可用"}
                </span>
              </div>
            ))}
          </div>
          <div className="asset-usage-actions">
            <button type="button" onClick={() => setUsage(null)}>
              知道了
            </button>
          </div>
        </DialogContent>
      </Dialog>

      {drag?.active
        ? createPortal(
            <div
              className="library-drag-ghost"
              style={{ left: drag.x + 12, top: drag.y + 12 }}
            >
              <MediaAssetVisual
                kind={drag.asset.kind}
                media={drag.asset}
                name={drag.asset.name}
              />
            </div>,
            document.body,
          )
        : null}
    </Dialog>
  );
}

function LibraryTreeShell({ title }: { title: string }) {
  return (
    <div className="library-tree-layout">
      <aside className="library-tree" aria-label={`${title}文件树`}>
        <div className="library-tree-item is-active">
          <FolderOpen size={14} />
          <span>全部</span>
        </div>
        <div className="library-tree-item">
          <FolderOpen size={14} />
          <span>素材</span>
        </div>
        <div className="library-tree-item">
          <FileText size={14} />
          <span>提示词</span>
        </div>
      </aside>
      <div className="library-empty">
        <Library size={26} />
        <strong>{title}暂无内容</strong>
      </div>
    </div>
  );
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "素材操作失败";
}
