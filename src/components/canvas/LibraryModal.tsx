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
  XIcon,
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
  roleLabel,
} from "../../mediaAssets";
import { MediaAssetVisual } from "./MediaAssetVisual";

type LibraryScope = "project-library" | "global-library" | "project-assets";
type AssetFilter = "all" | "image" | "video" | "audio";

type UsageReport = {
  asset: Asset;
  tier: 1 | 2;
  scopeExpanded: boolean;
  expectedAffectedOutputIDs: string[];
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
  const responseVersion = useRef(0);
  const loadVersion = useRef(0);
  const openRef = useRef(open);
  const dragRef = useRef<DragState | null>(null);
  const dropRef = useRef(onDropAsset);
  const closeRef = useRef(onOpenChange);

  const cancelDrag = useCallback(() => {
    dragRef.current = null;
    setDrag(null);
    document.body.classList.remove("library-dragging");
  }, []);

  openRef.current = open;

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
    const version = responseVersion.current;
    const load = ++loadVersion.current;
    setLoading(true);
    try {
      const values = await Assets.listProjectAssets(projectID);
      if (version !== responseVersion.current || load !== loadVersion.current) return;
      setAssets(values.filter((asset) => isMediaKind(asset.kind)));
      setError("");
    } catch (cause) {
      if (version !== responseVersion.current || load !== loadVersion.current) return;
      setError(message(cause));
    } finally {
      if (version === responseVersion.current && load === loadVersion.current) {
        setLoading(false);
      }
    }
  }, [projectID]);

  useEffect(() => {
    responseVersion.current += 1;
    loadVersion.current += 1;
    setUsage(null);
    setDeleting("");
  }, [open, projectID]);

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
    const version = responseVersion.current;
    setDeleting(asset.id);
    try {
      const result = await Assets.deleteProjectAsset(asset.id, [], false);
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        await refresh();
        return;
      }
      if (result.blocked_tier === 1 || result.blocked_tier === 2) {
        await showUsage(
          asset,
          result.usages,
          result.blocked_tier,
          result.scope_expanded,
          version,
        );
      }
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current) return;
      setError(message(cause));
    } finally {
      if (version === responseVersion.current) setDeleting("");
    }
  };

  const showUsage = async (
    asset: Asset,
    usages: AssetUsage[],
    tier: 1 | 2,
    scopeExpanded: boolean,
    version: number,
  ) => {
    const byID = new Map<string, CanvasNode>();
    if (tier === 1 && usages.some((entry) => entry.node_id)) {
      const canvas = await Projects.getCanvas(projectID);
      if (version !== responseVersion.current || !openRef.current) return;
      for (const record of canvas.nodes) byID.set(record.node.id, record);
    }
    if (version !== responseVersion.current || !openRef.current) return;
    setUsage({
      asset,
      tier,
      scopeExpanded,
      expectedAffectedOutputIDs: uniqueOutputIDs(usages),
      usages: usages.map((entry) => ({
        usage: entry,
        node: byID.get(entry.node_id),
      })),
    });
  };

  const confirmDetach = async () => {
    if (!usage || usage.tier !== 2) return;
    const version = responseVersion.current;
    const asset = usage.asset;
    setDeleting(asset.id);
    try {
      const result = await Assets.deleteProjectAsset(
        asset.id,
        usage.expectedAffectedOutputIDs,
        true,
      );
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        setUsage(null);
        await refresh();
        return;
      }
      if (result.blocked_tier === 1 || result.blocked_tier === 2) {
        await showUsage(
          asset,
          result.usages,
          result.blocked_tier,
          result.scope_expanded,
          version,
        );
        if (result.scope_expanded) await refresh();
      }
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current) return;
      setError(message(cause));
    } finally {
      if (version === responseVersion.current) setDeleting("");
    }
  };

  let projectAssetContent: React.ReactNode;
  if (loading) {
    projectAssetContent = (
      <div className="library-empty">
        <LoaderCircle className="spin" size={24} />
        <strong>正在读取本项目素材</strong>
      </div>
    );
  } else if (filtered.length) {
    projectAssetContent = (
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
    );
  } else {
    projectAssetContent = (
      <div className="library-empty">
        <Library size={24} />
        <strong>当前类型暂无本项目素材</strong>
        <span>从画布导入或拖入本地媒体后会显示在这里</span>
      </div>
    );
  }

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
              <XIcon size={17} />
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
            {projectAssetContent}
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
          data-tier={usage?.tier === 2 ? "2" : undefined}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setUsage(null);
            }
          }}
        >
          <DialogTitle>
            {usage?.tier === 2
              ? "删除将解除历史生成参考"
              : "无法删除正在使用的素材"}
          </DialogTitle>
          <DialogDescription>
            {usage?.tier === 2
              ? `${usage.asset.name || usage.asset.id} 仍被以下成果的历史生成记录引用。确认后仅解除历史参考关联并删除素材，成果与配方保留`
              : `${usage?.asset.name || usage?.asset.id} 仍被以下位置直接引用，必须先解除这些引用`}
          </DialogDescription>
          {usage?.tier === 2 && usage.scopeExpanded ? (
            <p className="asset-usage-expanded" role="status">
              删除影响范围已变化，请核对最新成果清单后再次确认
            </p>
          ) : null}
          <div className="asset-usage-list">
            {usage?.tier === 1
              ? usage.usages.map(({ usage: entry, node }) => (
                  <div
                    key={`${entry.node_id}-${entry.location}`}
                    className="asset-usage-item"
                    data-testid={`asset-usage-${entry.node_id || entry.kind}`}
                  >
                    <strong>{usageNodeLabel(entry, node)}</strong>
                    <span>{usageDetail(entry, node)}</span>
                  </div>
                ))
              : usageOutputGroups(
                  usage?.usages.map(({ usage: entry }) => entry) ?? [],
                ).map((group) => (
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
                ))}
          </div>
          <div className="asset-usage-actions">
            {usage?.tier === 2 ? (
              <button
                className="is-secondary"
                type="button"
                disabled={deleting === usage.asset.id}
                onClick={() => setUsage(null)}
              >
                取消
              </button>
            ) : null}
            <button
              type="button"
              data-testid={
                usage?.tier === 2 ? "confirm-detach-delete" : undefined
              }
              disabled={usage?.tier === 2 && deleting === usage.asset.id}
              onClick={() => {
                if (usage?.tier === 2) {
                  void confirmDetach();
                  return;
                }
                setUsage(null);
              }}
            >
              {usage?.tier === 2
                ? "解除历史参考关联并彻底删除"
                : "知道了"}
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

function uniqueOutputIDs(usages: AssetUsage[]) {
  return Array.from(
    new Set(
      usages
        .map((usage) => usage.output_asset_id)
        .filter((outputID) => Boolean(outputID)),
    ),
  ).sort();
}

function usageOutputGroups(usages: AssetUsage[]) {
  const groups = new Map<
    string,
    { outputAssetID: string; outputName: string; entries: AssetUsage[] }
  >();
  for (const usage of usages) {
    const outputAssetID = usage.output_asset_id;
    const existing = groups.get(outputAssetID);
    if (existing) {
      existing.entries.push(usage);
      continue;
    }
    groups.set(outputAssetID, {
      outputAssetID,
      outputName: usage.output_name,
      entries: [usage],
    });
  }
  return Array.from(groups.values()).sort((left, right) =>
    (left.outputName || left.outputAssetID).localeCompare(
      right.outputName || right.outputAssetID,
    ),
  );
}

function metadataSlotLabel(location: string) {
  const match = /^metadata_input:(\d+):(.*)$/.exec(location);
  if (!match) return "历史生成参考";
  const slot = Number(match[1]) + 1;
  const role = match[2] || "reference";
  return `槽位 ${slot} · ${roleLabel(role)}`;
}

function usageKindLabel(kind: string) {
  switch (kind) {
    case "node_content":
      return "当前节点内容";
    case "node_draft":
      return "节点草稿参考素材";
    case "task_input":
      return "生成任务输入";
    case "generation_version":
      return "生成版本成果";
    case "edit_clip":
      return "剪辑引用";
    default:
      return "素材引用";
  }
}

function usageNodeLabel(entry: AssetUsage, node?: CanvasNode) {
  if (node) return `${mediaKindLabel(node.node.type)}节点`;
  if (entry.node_id) return `节点 ${entry.node_id}`;
  return usageKindLabel(entry.kind);
}

function usageDetail(entry: AssetUsage, node?: CanvasNode) {
  const label = usageKindLabel(entry.kind);
  if (node) {
    return `${label} · 画布位置 ${Math.round(node.x)}, ${Math.round(node.y)}`;
  }
  if (entry.node_id) return `${label} · 画布位置不可用`;
  return label;
}
