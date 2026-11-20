import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../ui/dialog";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../ui/tabs";
import {
  Check,
  FileText,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Eye,
  Library,
  LoaderCircle,
  Pencil,
  Save,
  Trash2,
  Upload,
  XIcon,
} from "../ui/icons";
import {
  Assets,
  Library as LibraryService,
  MediaFiles,
  Projects,
  events,
  type Asset,
  type AssetItem,
  type AssetUsage,
  type CanvasNode,
  type Folder,
  type LibrarySnapshot,
  type SavedPrompt,
} from "../../mygo";
import {
  formatBytes,
  formatDuration,
  isMediaKind,
  mediaKindLabel,
  roleLabel,
} from "../../mediaAssets";
import { MediaAssetVisual } from "./MediaAssetVisual";
import {
  LibraryTextPreviewDialog,
  SavedPromptDetailDialog,
  flattenFolders,
  formatAssetItemMetric,
} from "./SaveLibraryDialogs";

type LibraryScope =
  | "project-library"
  | "global-library"
  | "project-assets";
type AssetFilter = "all" | "image" | "video" | "audio";
type ItemFilter = "all" | "assets" | "prompts";
type FolderFilter = "all" | string;

type UsageReport = {
  asset: Asset;
  tier: 1 | 2;
  scopeExpanded: boolean;
  expectedAffectedOutputIDs: string[];
  usages: { usage: AssetUsage; node?: CanvasNode }[];
};

type DragPayload =
  | { kind: "project-asset"; asset: Asset }
  | { kind: "library-item"; item: AssetItem }
  | { kind: "prompt"; prompt: SavedPrompt };

type DragState = {
  payload: DragPayload;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
};

type ItemEdit = {
  kind: "asset" | "prompt";
  id: string;
  name: string;
};

export function LibraryModal({
  open,
  projectID,
  selectedNode,
  onOpenChange,
  onDropAsset,
  onDropLibraryItem,
  onDropPrompt,
  onApplyPrompt,
  onPreview,
  onPreviewLibraryItem,
  onSaveAsset,
}: {
  open: boolean;
  projectID: string;
  selectedNode?: { nodeID: string; type: string };
  onOpenChange: (open: boolean) => void;
  onDropAsset: (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  onDropLibraryItem: (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  onDropPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  onApplyPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
  ) => Promise<void>;
  onPreview: (asset: Asset) => void;
  onPreviewLibraryItem: (item: AssetItem) => void;
  onSaveAsset: (asset: Asset) => void;
}) {
  const [scope, setScope] = useState<LibraryScope>("project-library");
  const [assetFilter, setAssetFilter] = useState<AssetFilter>("all");
  const [itemFilter, setItemFilter] = useState<ItemFilter>("all");
  const [folderFilter, setFolderFilter] = useState<FolderFilter>("all");
  const [assets, setAssets] = useState<Asset[]>([]);
  const [snapshot, setSnapshot] = useState<LibrarySnapshot>({
    folders: [],
    asset_items: [],
    prompts: [],
  });
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [choosingMedia, setChoosingMedia] = useState(false);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState("");
  const [usage, setUsage] = useState<UsageReport | null>(null);
  const [editingFolder, setEditingFolder] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [creatingFolder, setCreatingFolder] = useState<string | null>(null);
  const [editingItem, setEditingItem] = useState<ItemEdit | null>(null);
  const [applyingPrompt, setApplyingPrompt] = useState("");
  const [textPreview, setTextPreview] = useState<AssetItem | null>(null);
  const [promptDetail, setPromptDetail] = useState<SavedPrompt | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const responseVersion = useRef(0);
  const assetsRequest = useRef(0);
  const libraryRequest = useRef(0);
  const openRef = useRef(open);
  const dragRef = useRef<DragState | null>(null);
  const dropRef = useRef({
    asset: onDropAsset,
    libraryItem: onDropLibraryItem,
    prompt: onDropPrompt,
  });
  const closeRef = useRef(onOpenChange);

  openRef.current = open;
  dropRef.current = {
    asset: onDropAsset,
    libraryItem: onDropLibraryItem,
    prompt: onDropPrompt,
  };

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
  closeRef.current = requestOpenChange;

  const refreshAssets = useCallback(async () => {
    const version = responseVersion.current;
    const request = ++assetsRequest.current;
    setAssetsLoading(true);
    try {
      const values = await Assets.listProjectAssets(projectID);
      if (
        version !== responseVersion.current ||
        request !== assetsRequest.current
      ) {
        return;
      }
      setAssets(values.filter((asset) => isMediaKind(asset.kind)));
      setError("");
    } catch (cause) {
      if (
        version !== responseVersion.current ||
        request !== assetsRequest.current
      ) {
        return;
      }
      setError(message(cause));
    } finally {
      if (
        version === responseVersion.current &&
        request === assetsRequest.current
      ) {
        setAssetsLoading(false);
      }
    }
  }, [projectID]);

  const refreshLibrary = useCallback(async () => {
    const version = responseVersion.current;
    const request = ++libraryRequest.current;
    setLibraryLoading(true);
    try {
      const value = await LibraryService.listLibrary(
        scope === "global-library" ? "global" : "project",
        scope === "global-library" ? "" : projectID,
      );
      if (
        version !== responseVersion.current ||
        request !== libraryRequest.current
      ) {
        return;
      }
      setSnapshot(value);
      setError("");
    } catch (cause) {
      if (
        version !== responseVersion.current ||
        request !== libraryRequest.current
      ) {
        return;
      }
      setError(message(cause));
    } finally {
      if (
        version === responseVersion.current &&
        request === libraryRequest.current
      ) {
        setLibraryLoading(false);
      }
    }
  }, [projectID, scope]);

  useEffect(() => {
    responseVersion.current += 1;
    assetsRequest.current += 1;
    libraryRequest.current += 1;
    setUsage(null);
    setDeleting("");
    setEditingFolder(null);
    setEditingItem(null);
    setTextPreview(null);
    setPromptDetail(null);
    setCreatingFolder(null);
  }, [open, projectID]);

  useEffect(() => {
    if (!open) return;
    setScope("project-library");
    setAssetFilter("all");
    setItemFilter("all");
    setFolderFilter("all");
    setError("");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setFolderFilter("all");
    setEditingFolder(null);
    setEditingItem(null);
    setCreatingFolder(null);
    if (scope === "project-assets") {
      void refreshAssets();
    } else {
      void refreshLibrary();
    }
  }, [open, refreshAssets, refreshLibrary, scope]);

  useEffect(() => {
    if (!open) cancelDrag();
  }, [cancelDrag, open]);

  useEffect(() => {
    if (!open) return;
    return events.resourceChanged.on((change) => {
      if (change.resource === "project") {
        if (scope === "project-assets") void refreshAssets();
        else void refreshLibrary();
        return;
      }
      if (scope === "project-assets") {
        if (change.resource === "asset") void refreshAssets();
        return;
      }
      if (
        change.resource === "library" ||
        change.resource === "asset"
      ) {
        void refreshLibrary();
      }
    });
  }, [open, refreshAssets, refreshLibrary, scope]);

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
        setError("请将条目拖到画布内");
        return;
      }
      const target = document
        .elementsFromPoint(event.clientX, event.clientY)
        .map((element) => element.closest<HTMLElement>(".react-flow__node"))
        .find((element): element is HTMLElement => Boolean(element));
      document.body.classList.remove("library-dragging");
      const point = { x: event.clientX, y: event.clientY };
      const nodeID = target?.dataset.id;
      let operation: Promise<void>;
      if (current.payload.kind === "project-asset") {
        operation = dropRef.current.asset(
          current.payload.asset,
          nodeID,
          point,
        );
      } else if (current.payload.kind === "library-item") {
        operation = dropRef.current.libraryItem(
          current.payload.item,
          nodeID,
          point,
        );
      } else {
        operation = dropRef.current.prompt(
          current.payload.prompt,
          nodeID,
          point,
        );
      }
      void operation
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

  const beginDrag = (
    payload: DragPayload,
    event: React.PointerEvent<HTMLElement>,
  ) => {
    if (
      event.button !== 0 ||
      (event.target as Element).closest(
        "button,input,select,textarea,a",
      )
    ) {
      return;
    }
    const value = {
      payload,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      active: false,
    };
    dragRef.current = value;
    setDrag(value);
  };

  const filteredAssets = useMemo(
    () =>
      assetFilter === "all"
        ? assets
        : assets.filter((asset) => asset.kind === assetFilter),
    [assetFilter, assets],
  );

  const flatFolders = useMemo(
    () => flattenFolders(snapshot.folders),
    [snapshot.folders],
  );
  const folderByID = useMemo(
    () => new Map(snapshot.folders.map((folder) => [folder.id, folder])),
    [snapshot.folders],
  );
  const selectedFolderID = folderByID.has(folderFilter)
    ? folderFilter
    : "";
  const inCurrentFolder = (value: { folder_id?: string }) =>
    folderFilter === "all" || (value.folder_id ?? "") === folderFilter;
  const visibleAssetItems = snapshot.asset_items.filter(inCurrentFolder);
  const visiblePrompts = snapshot.prompts.filter(inCurrentFolder);
  const itemCount =
    (itemFilter === "prompts" ? 0 : visibleAssetItems.length) +
    (itemFilter === "assets" ? 0 : visiblePrompts.length);

  const folderMoveOptions = (folderID: string) => {
    const excluded = descendantFolderIDs(snapshot.folders, folderID);
    excluded.add(folderID);
    return flattenFolders(
      snapshot.folders.filter((folder) => !excluded.has(folder.id)),
    );
  };

  const createFolder = async () => {
    const name = (creatingFolder ?? "").trim();
    if (!name) return;
    try {
      const folder = await LibraryService.createFolder({
        scope: scope === "global-library" ? "global" : "project",
        project_id: scope === "project-library" ? projectID : "",
        parent_id: selectedFolderID,
        name,
      });
      setCreatingFolder(null);
      setFolderFilter(folder.id);
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(message(cause));
    }
  };

  const renameFolder = async (folder: Folder) => {
    const name = editingFolder?.name.trim();
    if (!name || name === folder.name) {
      setEditingFolder(null);
      return;
    }
    try {
      await LibraryService.renameFolder(folder.id, name);
      setEditingFolder(null);
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(message(cause));
    }
  };

  const moveFolder = async (folder: Folder, parentID: string) => {
    try {
      await LibraryService.moveFolder(folder.id, parentID);
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(message(cause));
    }
  };

  const deleteFolder = async (folder: Folder) => {
    setDeleting(folder.id);
    try {
      await LibraryService.deleteFolder(folder.id);
      if (folderFilter === folder.id) setFolderFilter("");
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setDeleting("");
    }
  };

  const importMedia = async () => {
    setChoosingMedia(true);
    try {
      const path = await MediaFiles.chooseMedia();
      if (!path) return;
      await LibraryService.importMediaFile({
        scope: scope === "global-library" ? "global" : "project",
        project_id: scope === "project-library" ? projectID : "",
        folder_id: selectedFolderID,
        name: path.split(/[\\/]/).pop() ?? "",
        source_path: path,
      });
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setChoosingMedia(false);
    }
  };

  const itemActions = {
    asset: {
      rename: (id: string, name: string) =>
        LibraryService.renameAssetItem(id, name),
      move: (id: string, folderID: string) =>
        LibraryService.moveAssetItem(id, folderID),
      remove: (id: string) => LibraryService.deleteAssetItem(id),
    },
    prompt: {
      rename: (id: string, name: string) =>
        LibraryService.renameSavedPrompt(id, name),
      move: (id: string, folderID: string) =>
        LibraryService.moveSavedPrompt(id, folderID),
      remove: (id: string) => LibraryService.deleteSavedPrompt(id),
    },
  } as const;

  const saveItemRename = async (edit: ItemEdit) => {
    const name = edit.name.trim();
    if (!name) return;
    try {
      await itemActions[edit.kind].rename(edit.id, name);
      setEditingItem(null);
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(message(cause));
    }
  };

  const moveItem = async (
    kind: "asset" | "prompt",
    id: string,
    folderID: string,
  ) => {
    try {
      await itemActions[kind].move(id, folderID);
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(message(cause));
    }
  };

  const deleteItem = async (
    kind: "asset" | "prompt",
    id: string,
  ) => {
    setDeleting(id);
    try {
      await itemActions[kind].remove(id);
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setDeleting("");
    }
  };

  const applyPrompt = async (
    prompt: SavedPrompt,
    nodeID?: string,
  ) => {
    const targetID =
      nodeID ??
      (selectedNode?.type === prompt.node_kind
        ? selectedNode.nodeID
        : undefined);
    if (!targetID) {
      setError(
        selectedNode
          ? "当前选中节点类型与该提示词不兼容，无法应用"
          : "请先选中兼容节点，或直接将提示词拖入画布",
      );
      return;
    }
    setApplyingPrompt(prompt.id);
    try {
      await onApplyPrompt(prompt, targetID);
      setError("");
      requestOpenChange(false);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setApplyingPrompt("");
    }
  };

  const requestDeleteAsset = async (asset: Asset) => {
    const version = responseVersion.current;
    setDeleting(asset.id);
    try {
      const result = await Assets.deleteProjectAsset(asset.id, [], false);
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        await refreshAssets();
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
        await refreshAssets();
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
        if (result.scope_expanded) await refreshAssets();
      }
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current) return;
      setError(message(cause));
    } finally {
      if (version === responseVersion.current) setDeleting("");
    }
  };

  let projectAssetContent: React.ReactNode;
  if (assetsLoading) {
    projectAssetContent = (
      <div className="library-empty">
        <LoaderCircle className="spin" size={24} />
        <strong>正在读取本项目素材</strong>
      </div>
    );
  } else if (filteredAssets.length) {
    projectAssetContent = (
      <div className="library-assets-grid">
        {filteredAssets.map((asset) => (
          <article
            key={asset.id}
            className="library-asset-card"
            data-testid={`library-asset-${asset.id}`}
            role="group"
            tabIndex={0}
            aria-label={`素材 ${asset.name || asset.id}`}
            onPointerDown={(event) =>
              beginDrag({ kind: "project-asset", asset }, event)
            }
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
              className="library-asset-save"
              type="button"
              aria-label={`将 ${asset.name || asset.id} 保存到资源库`}
              title="保存到资源库"
              data-testid={`library-asset-save-${asset.id}`}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onSaveAsset(asset);
              }}
            >
              <Save size={13} />
            </button>
            <button
              className="library-asset-delete"
              type="button"
              aria-label={`删除素材 ${asset.name || asset.id}`}
              title="删除素材"
              disabled={deleting === asset.id}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => void requestDeleteAsset(asset)}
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

  let libraryContent: React.ReactNode;
  if (libraryLoading) {
    libraryContent = (
      <div className="library-empty">
        <LoaderCircle className="spin" size={24} />
        <strong>正在读取资源库</strong>
      </div>
    );
  } else if (itemCount) {
    libraryContent = (
      <div className="library-items-grid">
        {itemFilter !== "prompts"
          ? visibleAssetItems.map((item) => (
              <LibraryAssetItemCard
                key={item.id}
                item={item}
                movingFolders={folderMoveOptionsForItem(snapshot.folders)}
                editing={editingItem}
                deleting={deleting === item.id}
                onBeginDrag={(event) =>
                  beginDrag({ kind: "library-item", item }, event)
                }
                onPreview={() =>
                  item.kind === "text"
                    ? setTextPreview(item)
                    : onPreviewLibraryItem(item)
                }
                onStartRename={() =>
                  setEditingItem({
                    kind: "asset",
                    id: item.id,
                    name: item.name,
                  })
                }
                onRenameChange={(name) =>
                  setEditingItem((current) =>
                    current ? { ...current, name } : current,
                  )
                }
                onCommitRename={() => {
                  if (editingItem) void saveItemRename(editingItem);
                }}
                onCancelRename={() => setEditingItem(null)}
                onMove={(folderID) =>
                  void moveItem("asset", item.id, folderID)
                }
                onDelete={() => void deleteItem("asset", item.id)}
              />
            ))
          : null}
        {itemFilter !== "assets"
          ? visiblePrompts.map((prompt) => (
              <SavedPromptCard
                key={prompt.id}
                prompt={prompt}
                movingFolders={folderMoveOptionsForItem(snapshot.folders)}
                editing={editingItem}
                applying={applyingPrompt === prompt.id}
                deleting={deleting === prompt.id}
                onBeginDrag={(event) =>
                  beginDrag({ kind: "prompt", prompt }, event)
                }
                onOpen={() => setPromptDetail(prompt)}
                onApply={() => void applyPrompt(prompt)}
                onStartRename={() =>
                  setEditingItem({
                    kind: "prompt",
                    id: prompt.id,
                    name: prompt.name,
                  })
                }
                onRenameChange={(name) =>
                  setEditingItem((current) =>
                    current ? { ...current, name } : current,
                  )
                }
                onCommitRename={() => {
                  if (editingItem) void saveItemRename(editingItem);
                }}
                onCancelRename={() => setEditingItem(null)}
                onMove={(folderID) =>
                  void moveItem("prompt", prompt.id, folderID)
                }
                onDelete={() => void deleteItem("prompt", prompt.id)}
              />
            ))
          : null}
      </div>
    );
  } else {
    let emptyLabel = "当前目录暂无内容";
    if (itemFilter === "prompts") {
      emptyLabel = "当前目录暂无已保存提示词";
    } else if (itemFilter === "assets") {
      emptyLabel = "当前目录暂无素材条目";
    }
    libraryContent = (
      <div className="library-empty">
        <Library size={26} />
        <strong>{emptyLabel}</strong>
        <span>可新建目录、导入媒体或从画布保存内容</span>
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
          if (
            event.key !== "Escape" ||
            event.defaultPrevented ||
            editingFolder ||
            editingItem ||
            creatingFolder !== null
          ) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          requestOpenChange(false);
        }}
      >
        <Tabs
          value={scope}
          onValueChange={(value) => {
            setScope(value as LibraryScope);
            setItemFilter("all");
          }}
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
            {scope === "project-library" ? libraryPanel() : null}
          </TabsPanel>
          <TabsPanel value="global-library" className="library-panel">
            {scope === "global-library" ? libraryPanel() : null}
          </TabsPanel>
          <TabsPanel value="project-assets" className="library-panel">
            <div className="library-assets-toolbar">
              <div
                className="library-kind-filters"
                role="group"
                aria-label="素材类型"
              >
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
                    className={assetFilter === value ? "is-active" : ""}
                    aria-pressed={assetFilter === value}
                    data-testid={`library-filter-${value}`}
                    onClick={() => setAssetFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span>{filteredAssets.length} 项</span>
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
                      {group.entries
                        .map((entry) => metadataSlotLabel(entry.location))
                        .join(" · ")}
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

      <LibraryTextPreviewDialog
        item={textPreview}
        onOpenChange={(next) => !next && setTextPreview(null)}
      />
      <SavedPromptDetailDialog
        prompt={promptDetail}
        onOpenChange={(next) => !next && setPromptDetail(null)}
        onApply={(prompt) => {
          setPromptDetail(null);
          void applyPrompt(prompt);
        }}
      />

      {drag?.active
        ? createPortal(
            <div
              className="library-drag-ghost"
              style={{ left: drag.x + 12, top: drag.y + 12 }}
            >
              <DragGhost payload={drag.payload} />
            </div>,
            document.body,
          )
        : null}
    </Dialog>
  );

  function libraryPanel() {
    return (
      <div className="library-tree-layout">
        <aside
          className="library-tree"
          aria-label={
            scope === "global-library"
              ? "全局资源库文件树"
              : "项目资源库文件树"
          }
        >
          <div className="library-tree-scroll">
            <button
              type="button"
              className={`library-tree-item${
                folderFilter === "all" ? " is-active" : ""
              }`}
              data-testid="library-folder-all"
              onClick={() => setFolderFilter("all")}
            >
              <Library size={14} />
              <span>全部</span>
            </button>
            <button
              type="button"
              className={`library-tree-item${
                folderFilter === "" ? " is-active" : ""
              }`}
              data-testid="library-folder-root"
              onClick={() => setFolderFilter("")}
            >
              <FolderOpen size={14} />
              <span>根目录</span>
            </button>
            {flatFolders.map(({ folder, depth }) => (
              <div key={folder.id}>
                <div
                  className="library-tree-row"
                  style={{ paddingLeft: `${depth * 12}px` }}
                >
                  {editingFolder?.id === folder.id ? (
                    <input
                      autoFocus
                      className="library-tree-rename"
                      data-testid={`library-folder-rename-${folder.id}`}
                      value={editingFolder.name}
                      onChange={(event) =>
                        setEditingFolder({
                          ...editingFolder,
                          name: event.target.value,
                        })
                      }
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          setEditingFolder(null);
                          return;
                        }
                        if (event.key === "Enter") {
                          event.preventDefault();
                          event.stopPropagation();
                          void renameFolder(folder);
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className={`library-tree-item${
                        folderFilter === folder.id ? " is-active" : ""
                      }`}
                      data-testid={`library-folder-${folder.id}`}
                      onClick={() => setFolderFilter(folder.id)}
                      onDoubleClick={() =>
                        setEditingFolder({
                          id: folder.id,
                          name: folder.name,
                        })
                      }
                    >
                      <FolderOpen size={14} />
                      <span>{folder.name}</span>
                    </button>
                  )}
                  {folderFilter === folder.id &&
                  editingFolder?.id !== folder.id ? (
                    <button
                      className="library-tree-action"
                      type="button"
                      aria-label={`重命名目录 ${folder.name}`}
                      title="重命名目录"
                      data-testid={`library-folder-edit-${folder.id}`}
                      onClick={() =>
                        setEditingFolder({
                          id: folder.id,
                          name: folder.name,
                        })
                      }
                    >
                      <Pencil size={12} />
                    </button>
                  ) : null}
                </div>
                {folderFilter === folder.id ? (
                  <div
                    className="library-folder-actions"
                    style={{ marginLeft: `${depth * 12 + 6}px` }}
                  >
                    <label title="移动到目录">
                      <FolderInput size={12} />
                      <select
                        aria-label={`移动目录 ${folder.name}`}
                        data-testid={`library-folder-move-${folder.id}`}
                        value={folder.parent_id ?? ""}
                        onChange={(event) =>
                          void moveFolder(folder, event.target.value)
                        }
                      >
                        <option value="">根目录</option>
                        {folderMoveOptions(folder.id).map((option) => (
                          <option
                            key={option.folder.id}
                            value={option.folder.id}
                          >
                            {`${"— ".repeat(option.depth)}${option.folder.name}`}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      aria-label={`删除目录 ${folder.name}`}
                      title="删除空目录"
                      data-testid={`library-folder-delete-${folder.id}`}
                      disabled={deleting === folder.id}
                      onClick={() => void deleteFolder(folder)}
                    >
                      {deleting === folder.id ? (
                        <LoaderCircle className="spin" size={12} />
                      ) : (
                        <Trash2 size={12} />
                      )}
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
          <div className="library-folder-create">
            {creatingFolder !== null ? (
              <div>
                <input
                  autoFocus
                  data-testid="library-create-folder-input"
                  placeholder="目录名称"
                  value={creatingFolder}
                  onChange={(event) => setCreatingFolder(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setCreatingFolder(null);
                      return;
                    }
                    if (event.key === "Enter") {
                      event.preventDefault();
                      event.stopPropagation();
                      void createFolder();
                    }
                  }}
                />
                <button
                  type="button"
                  aria-label="确认新建目录"
                  data-testid="library-create-folder-submit"
                  onClick={() => void createFolder()}
                >
                  <Check size={12} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="library-create-folder"
                onClick={() => setCreatingFolder("")}
              >
                <FolderPlus size={13} />
                新建文件夹
              </button>
            )}
          </div>
        </aside>
        <section className="library-library-content">
          <div className="library-library-toolbar">
            <div
              className="library-kind-filters"
              role="group"
              aria-label="资源库条目类型"
            >
              {(
                [
                  ["all", "全部", "library-item-filter-all"],
                  ["assets", "素材", "library-item-filter-assets"],
                  ["prompts", "提示词", "library-item-filter-prompts"],
                ] as const
              ).map(([value, label, testID]) => (
                <button
                  key={value}
                  type="button"
                  className={itemFilter === value ? "is-active" : ""}
                  aria-pressed={itemFilter === value}
                  data-testid={testID}
                  onClick={() => setItemFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              className="library-import-media"
              type="button"
              data-testid="library-import-media"
              disabled={choosingMedia}
              onClick={() => void importMedia()}
            >
              {choosingMedia ? (
                <LoaderCircle className="spin" size={13} />
              ) : (
                <Upload size={13} />
              )}
              导入媒体
            </button>
          </div>
          <div className="library-item-count">{itemCount} 项</div>
          {libraryContent}
        </section>
      </div>
    );
  }
}

function LibraryAssetItemCard({
  item,
  movingFolders,
  editing,
  deleting,
  onBeginDrag,
  onPreview,
  onStartRename,
  onRenameChange,
  onCommitRename,
  onCancelRename,
  onMove,
  onDelete,
}: {
  item: AssetItem;
  movingFolders: { folder: Folder; depth: number }[];
  editing: ItemEdit | null;
  deleting: boolean;
  onBeginDrag: (event: React.PointerEvent<HTMLElement>) => void;
  onPreview: () => void;
  onStartRename: () => void;
  onRenameChange: (name: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onMove: (folderID: string) => void;
  onDelete: () => void;
}) {
  const renaming = editing?.kind === "asset" && editing.id === item.id;
  return (
    <article
      className="library-item-card"
      data-testid={`library-item-${item.id}`}
      role="group"
      tabIndex={0}
      aria-label={`资源库条目 ${item.name}`}
      onPointerDown={onBeginDrag}
      onDoubleClick={(event) => {
        if ((event.target as Element).closest("button,input,select")) return;
        onPreview();
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onPreview();
      }}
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
          <MediaAssetVisual
            kind={item.kind}
            media={item.media}
            name={item.name}
          />
        )}
        <span className="library-item-scope">
          {item.scope === "global" ? "全局" : "项目"}
        </span>
      </div>
      <div className="library-item-copy">
        {renaming && editing ? (
          <input
            autoFocus
            data-testid={`library-item-rename-${item.id}`}
            value={editing.name}
            onChange={(event) => onRenameChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onCancelRename();
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                onCommitRename();
              }
            }}
          />
        ) : (
          <strong>{item.name}</strong>
        )}
        <span>
          {item.kind === "text"
            ? "剧本片段"
            : [
                mediaKindLabel(item.kind),
                item.media && item.media.width > 0 && item.media.height > 0
                  ? `${item.media.width}×${item.media.height}`
                  : "",
                item.kind === "video" && item.media?.duration_ms
                  ? formatDuration(item.media.duration_ms)
                  : "",
                formatAssetItemMetric(item),
              ]
                .filter(Boolean)
                .join(" · ")}
        </span>
      </div>
      <div className="library-item-actions">
        <button
          type="button"
          aria-label={`预览 ${item.name}`}
          title="预览"
          data-testid={`library-item-preview-${item.id}`}
          onClick={onPreview}
        >
          <Eye size={12} />
        </button>
        <button
          type="button"
          aria-label={`重命名 ${item.name}`}
          title="重命名"
          onClick={onStartRename}
        >
          <Pencil size={12} />
        </button>
        <select
          aria-label={`移动 ${item.name}`}
          title="移动到目录"
          data-testid={`library-item-move-${item.id}`}
          value={item.folder_id ?? ""}
          onChange={(event) => onMove(event.target.value)}
        >
          <option value="">根目录</option>
          {movingFolders.map(({ folder, depth }) => (
            <option key={folder.id} value={folder.id}>
              {`${"— ".repeat(depth)}${folder.name}`}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="is-danger"
          aria-label={`删除 ${item.name}`}
          title="删除"
          data-testid={`library-item-delete-${item.id}`}
          disabled={deleting}
          onClick={onDelete}
        >
          {deleting ? (
            <LoaderCircle className="spin" size={12} />
          ) : (
            <Trash2 size={12} />
          )}
        </button>
      </div>
    </article>
  );
}

function SavedPromptCard({
  prompt,
  movingFolders,
  editing,
  applying,
  deleting,
  onBeginDrag,
  onOpen,
  onApply,
  onStartRename,
  onRenameChange,
  onCommitRename,
  onCancelRename,
  onMove,
  onDelete,
}: {
  prompt: SavedPrompt;
  movingFolders: { folder: Folder; depth: number }[];
  editing: ItemEdit | null;
  applying: boolean;
  deleting: boolean;
  onBeginDrag: (event: React.PointerEvent<HTMLElement>) => void;
  onOpen: () => void;
  onApply: () => void;
  onStartRename: () => void;
  onRenameChange: (name: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onMove: (folderID: string) => void;
  onDelete: () => void;
}) {
  const renaming = editing?.kind === "prompt" && editing.id === prompt.id;
  let paramsCount = 0;
  try {
    paramsCount = Object.keys(JSON.parse(prompt.params_json)).length;
  } catch {
    paramsCount = 0;
  }
  return (
    <article
      className="library-prompt-card"
      data-testid={`library-prompt-${prompt.id}`}
      role="group"
      tabIndex={0}
      aria-label={`已保存提示词 ${prompt.name}`}
      onPointerDown={onBeginDrag}
      onDoubleClick={(event) => {
        if ((event.target as Element).closest("button,input,select")) return;
        onOpen();
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onOpen();
      }}
    >
      <div className="library-prompt-heading">
        <span>{mediaKindLabel(prompt.node_kind)}</span>
        <span className="library-item-scope">
          {prompt.scope === "global" ? "全局" : "项目"}
        </span>
      </div>
      {renaming && editing ? (
        <input
          autoFocus
          data-testid={`library-prompt-rename-${prompt.id}`}
          value={editing.name}
          onChange={(event) => onRenameChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onCancelRename();
              return;
            }
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              onCommitRename();
            }
          }}
        />
      ) : (
        <strong>{prompt.name}</strong>
      )}
      <p>{excerpt(prompt.prompt)}</p>
      <div className="library-prompt-meta">
        <span>{prompt.model_id || "模型未记录"}</span>
        <span>{prompt.attachments.length} 张参考图</span>
        <span>{paramsCount} 项参数</span>
      </div>
      <div className="library-prompt-actions">
        <button
          className="is-primary"
          type="button"
          data-testid={`library-prompt-apply-${prompt.id}`}
          disabled={applying}
          onClick={onApply}
        >
          {applying ? <LoaderCircle className="spin" size={12} /> : null}
          应用
        </button>
        <button type="button" aria-label="重命名提示词" title="重命名" onClick={onStartRename}>
          <Pencil size={12} />
        </button>
        <select
          aria-label={`移动提示词 ${prompt.name}`}
          title="移动到目录"
          data-testid={`library-prompt-move-${prompt.id}`}
          value={prompt.folder_id ?? ""}
          onChange={(event) => onMove(event.target.value)}
        >
          <option value="">根目录</option>
          {movingFolders.map(({ folder, depth }) => (
            <option key={folder.id} value={folder.id}>
              {`${"— ".repeat(depth)}${folder.name}`}
            </option>
          ))}
        </select>
        <button
          className="is-danger"
          type="button"
          aria-label="删除提示词"
          title="删除"
          data-testid={`library-prompt-delete-${prompt.id}`}
          disabled={deleting}
          onClick={onDelete}
        >
          {deleting ? (
            <LoaderCircle className="spin" size={12} />
          ) : (
            <Trash2 size={12} />
          )}
        </button>
      </div>
    </article>
  );
}

function DragGhost({ payload }: { payload: DragPayload }) {
  if (payload.kind === "project-asset") {
    return (
      <MediaAssetVisual
        kind={payload.asset.kind}
        media={payload.asset}
        name={payload.asset.name}
      />
    );
  }
  if (payload.kind === "library-item") {
    return payload.item.kind === "text" ? (
      <div className="library-drag-text">
        <FileText size={20} />
        <span>{payload.item.name}</span>
      </div>
    ) : (
      <MediaAssetVisual
        kind={payload.item.kind}
        media={payload.item.media}
        name={payload.item.name}
      />
    );
  }
  return (
    <div className="library-drag-text">
      <FileText size={20} />
      <span>{payload.prompt.name}</span>
    </div>
  );
}

function folderMoveOptionsForItem(folders: Folder[]) {
  return flattenFolders(folders);
}

function descendantFolderIDs(folders: Folder[], folderID: string) {
  const descendants = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const folder of folders) {
      if (
        descendants.has(folder.id) ||
        (folder.parent_id === folderID ||
          descendants.has(folder.parent_id ?? ""))
      ) {
        if (!descendants.has(folder.id)) {
          descendants.add(folder.id);
          changed = true;
        }
      }
    }
  }
  return descendants;
}

function excerpt(value: string) {
  const compact = value.trim().replace(/\s+/g, " ");
  if (!compact) return "空内容";
  return compact.length > 92 ? `${compact.slice(0, 92)}…` : compact;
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
