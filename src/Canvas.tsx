import { useManagedMediaElement } from "./useManagedMediaElement";
import { MediaViewer, type ViewerMedia } from "./MediaViewer";
import { NodeConfiguration } from "./NodeConfiguration";
import { useMediaConsumers } from "./mediaConsumers";
import { useCallback, useEffect, useRef, useState, createContext, useContext } from "react";
import {
  ReactFlow,
  Background,
  Handle,
  Position,
  applyEdgeChanges,
  type Edge,
  Panel,
  applyNodeChanges,
  useUpdateNodeInternals,
  type Node as FlowNode,
  type NodeProps,
  type Viewport,
  type ReactFlowInstance,
} from "@xyflow/react";
import {
  AudioLines,
  Download,
  FileText,
  Film,
  ImageIcon,
  ImagePlus,
  Pause,
  Play,
  Trash2,
} from "./components/ui/icons";
import {
  Assets,
  MediaFiles,
  Nodes,
  Projects,
  events,
  type Asset,
  type CanvasNode,
  type MediaPreview,
  type NodeReference,
} from "./mygo";

const types = {
  text: { label: "文本", Icon: FileText },
  image: { label: "图片", Icon: ImageIcon },
  video: { label: "视频", Icon: Film },
  audio: { label: "音频", Icon: AudioLines },
};

const PendingTextContext = createContext<(id: string) => boolean>(() => false);
const EditorContext = createContext<(id: string, body: string) => void>(() => {});
const ReferenceContext = createContext<(source: string, target: string) => void>(() => {});
const ReferenceSummaryContext = createContext<(sourceNodeID: string, sourceAssetID: string) => Promise<string>>(
  async () => "待设置内容",
);
const ReferenceSummaryRevisionContext = createContext(0);
const MediaActionsContext = createContext<{
  chooseMedia: (id: string) => void;
  exportMedia: (id: string) => void;
}>({
  chooseMedia: () => {},
  exportMedia: () => {},
});

function ReferenceInput({ reference, target }: { reference: NodeReference; target: string }) {
  const removeReference = useContext(ReferenceContext);
  const loadSummary = useContext(ReferenceSummaryContext);
  const summaryRevision = useContext(ReferenceSummaryRevisionContext);
  const element = useRef<HTMLLIElement>(null);
  const [summary, setSummary] = useState(reference.current_asset_id || "待设置内容");
  const sourceNodeID = reference.source_node_id;
  const sourceKind = reference.source_type;
  const sourceAssetID = reference.current_asset_id;
  const preview = reference.media;

  useEffect(() => {
    if (sourceKind !== "text") {
      setSummary(preview?.name || sourceAssetID || "待设置内容");
      return;
    }
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void loadSummary(sourceNodeID, sourceAssetID)
        .then((value) => { if (active) setSummary(value); })
        .catch(() => { if (active) setSummary(sourceAssetID || "待设置内容"); });
    });
    if (element.current) observer.observe(element.current);
    return () => { active = false; observer.disconnect(); };
  }, [sourceNodeID, sourceKind, sourceAssetID, loadSummary, summaryRevision, preview?.name]);

  const sourceLabel = types[sourceKind as keyof typeof types]?.label ?? sourceKind;
  return (
    <li ref={element} data-reference-source={sourceNodeID}>
      {preview?.mime_type.startsWith("image/") ? (
        <img
          className="reference-thumbnail"
          src={preview.media_url}
          alt=""
          loading="lazy"
          data-reference-media
        />
      ) : null}
      <span>{sourceLabel} · {preview?.name || summary}</span>
      <button className="nodrag" aria-label="移除引用" onClick={() => removeReference(sourceNodeID, target)}>
        <Trash2 size={14} />
      </button>
    </li>
  );
}

function LazyImagePreview({ media }: { media: MediaPreview }) {
  const holder = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry) setVisible(entry.isIntersecting);
    });
    if (holder.current) observer.observe(holder.current);
    return () => observer.disconnect();
  }, []);

  const ratio = media.width > 0 && media.height > 0 ? media.width / media.height : 1;
  return (
    <div
      ref={holder}
      className="image-preview"
      style={{ aspectRatio: ratio }}
      data-media-width={media.width}
      data-media-height={media.height}
      data-media-ratio={ratio}
    >
      {visible ? (
        <img src={media.media_url} alt={media.name || "图片内容"} draggable={false} />
      ) : (
        <span className="image-preview-placeholder">图片预览</span>
      )}
    </div>
  );
}

function StreamingPreview({ media, kind, nodeID }: { media: MediaPreview; kind: "video" | "audio"; nodeID: string }) {
  const holder = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState(true);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState("");
  const [visible, setVisible] = useState(false);
  const activeConsumer = useMediaConsumers(media.media_url);
  const keepLoaded = visible || activeConsumer;
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry?.isIntersecting ?? false));
    if (holder.current) observer.observe(holder.current);
    return () => observer.disconnect();
  }, []);
  const player = useManagedMediaElement(media.media_url, keepLoaded);
  return <div ref={holder} className="streaming-preview nodrag nowheel"
    onClick={(event) => event.stopPropagation()}
    onDoubleClick={(event) => event.stopPropagation()}>
    {kind === "video" ? <video ref={(element) => { player.current = element; }} preload="metadata" onPlay={() => setPaused(false)} onPause={() => setPaused(true)} onTimeUpdate={() => setPosition(player.current?.currentTime ?? 0)} onLoadedMetadata={() => setDuration(player.current?.duration ?? 0)} onEmptied={() => { setPosition(0); setDuration(0); }} style={{ width: "100%", display: "block", aspectRatio: `${media.width} / ${media.height}` }} />
      : <audio ref={(element) => { player.current = element; }} preload="metadata" onPlay={() => setPaused(false)} onPause={() => setPaused(true)} onTimeUpdate={() => setPosition(player.current?.currentTime ?? 0)} onLoadedMetadata={() => setDuration(player.current?.duration ?? 0)} onEmptied={() => { setPosition(0); setDuration(0); }} style={{ width: "100%" }} />}
    <div className="media-playback-controls" data-testid={`media-playback-controls-${nodeID}`} onPointerDown={event => event.stopPropagation()}>
      <button aria-label={paused ? "播放" : "暂停"} disabled={!duration} onClick={() => {
        const element = player.current;
        if (!element) return;
        if (element.paused) void element.play().then(() => setError("")).catch(cause => setError(errorMessage(cause)));
        else element.pause();
      }}>{paused ? <Play size={16} /> : <Pause size={16} />}</button>
      <input aria-label="播放进度" type="range" min={0} max={Number.isFinite(duration) ? duration : 0} step={0.01} value={position} disabled={!duration} onChange={event => {
        if (player.current) player.current.currentTime = Number(event.target.value);
        setPosition(Number(event.target.value));
      }} />
    </div>
    {error && <span role="alert">{error}</span>}
  </div>;
}

function isInteractiveNodeControl(target: EventTarget | null) {
  return target instanceof Element && !!target.closest("button,audio,video,input,textarea,.react-flow__handle,.streaming-preview");
}

function Content({ id, type, data }: NodeProps) {
  const edit = useContext(EditorContext);
  const mediaActions = useContext(MediaActionsContext);
  const hasPendingText = useContext(PendingTextContext);
  const config = types[type as keyof typeof types];
  const [body, setBody] = useState(String(data.body ?? ""));
  const [readError, setReadError] = useState("");
  const element = useRef<HTMLElement>(null);
  const editRevision = useRef(0);
  const readGeneration = useRef(0);
  const preview = data.media as MediaPreview | undefined;
  useEffect(() => {
    if (type !== "text") return;
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        if (hasPendingText(id)) return;
        const generation = ++readGeneration.current;
        const revision = editRevision.current;
        void Nodes.getNode(id)
          .then((detail) => {
            if (!active || generation !== readGeneration.current || editRevision.current !== revision || hasPendingText(id)) return;
            setBody(detail.text_body);
            setReadError("");
          })
          .catch((cause) => {
            if (!active || generation !== readGeneration.current) return;
            setReadError(errorMessage(cause));
          });
      }
    });
    if (element.current) observer.observe(element.current);
    return () => {
      active = false;
      readGeneration.current += 1;
      observer.disconnect();
    };
  }, [id, type, data.currentAssetID, data.revision]);
  const textHistory = useRef<string[]>([]);

  return (
    <article ref={element} className={`content-node ${type}-node`}>
      <Handle type="target" position={Position.Left} aria-label="输入连接" />
      <Handle type="source" position={Position.Right} aria-label="输出连接" />
      <header>
        <config.Icon size={17} />
        <span>{config.label}</span>
        {type !== "text" ? (
          <div className="image-node-actions">
            <button
              className="nodrag"
              type="button"
              data-testid={`import-${type}-${id}`}
              aria-label="选择媒体"
              title="选择媒体"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => mediaActions.chooseMedia(id)}
            >
              <ImagePlus size={15} />
            </button>
            {preview ? (
              <button
                className="nodrag"
                type="button"
                data-testid={`export-${type}-${id}`}
                aria-label="另存为"
                title="另存为"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => mediaActions.exportMedia(id)}
              >
                <Download size={15} />
              </button>
            ) : null}
          </div>
        ) : null}
      </header>
      {type === "text" ? (
        <textarea
          className="nodrag nowheel"
          aria-label="剧本正文"
          value={body}
          onChange={(event) => {
            textHistory.current.push(body);
            editRevision.current += 1;
            setBody(event.target.value);
            edit(id, event.target.value);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
              event.preventDefault();
              const previous = textHistory.current.pop();
              if (previous !== undefined) {
                editRevision.current += 1;
                setBody(previous);
                edit(id, previous);
              }
            }
          }}
          placeholder="编写剧本正文"
        />
      ) : type !== "text" ? (
        preview ? (
          type === "image" ? <LazyImagePreview media={preview} /> : <StreamingPreview nodeID={id} media={preview} kind={type === "video" ? "video" : "audio"} />
        ) : (
          <button
            className="image-empty nodrag"
            type="button"
            onClick={() => mediaActions.chooseMedia(id)}
          >
            <ImagePlus size={28} />
            <span>选择{config.label}</span>
          </button>
        )
      ) : (
        <div className="media-placeholder">
          <config.Icon size={32} />
          <span>{config.label}内容</span>
        </div>
      )}
      <ul className="node-references" aria-label="当前输入参考">
        {((data.references ?? []) as NodeReference[]).map((reference) => (
          <ReferenceInput key={reference.source_node_id} reference={reference} target={id} />
        ))}
      </ul>
      {readError ? <p className="node-error" role="alert">{readError}</p> : null}
    </article>
  );
}

const nodeTypes = {
  text: Content,
  image: Content,
  video: Content,
  audio: Content,
};

function NodeInternalsSync({ nodes }: { nodes: FlowNode[] }) {
  const updateNodeInternals = useUpdateNodeInternals();
  const ids = nodes.map((node) => node.id);
  const key = nodes
    .map((node) => {
      const media = node.data.media as MediaPreview | undefined;
      return `${node.id}:${media?.width ?? 0}x${media?.height ?? 0}`;
    })
    .join(",");
  useEffect(() => {
    // 受控节点对象更新会丢失 handleBounds，内容尺寸变化后必须重新测量
    if (ids.length) updateNodeInternals(ids);
  }, [key, updateNodeInternals]);
  return null;
}

type Undo = () => Promise<void>;

export function Canvas({
  projectID,
  viewport,
  onMove,
  registerFlush,
  children,
}: {
  projectID: string;
  viewport: Viewport;
  onMove: (_event: MouseEvent | TouchEvent | null, value: Viewport) => void;
  registerFlush: (fn: () => Promise<void>) => void;
  children: React.ReactNode;
}) {
  const [edges, setEdges] = useState<Edge[]>([]);
  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [error, setError] = useState("");
  const flow = useRef<Pick<ReactFlowInstance, "getViewport" | "screenToFlowPosition"> | null>(null);
  const records = useRef<CanvasNode[]>([]);
  const history = useRef<Undo[]>([]);
  const queue = useRef(Promise.resolve());
  const dirtyText = useRef(new Map<string, string>());
  const loadGeneration = useRef(0);
  const dragBefore = useRef<CanvasNode[]>([]);
  const referenceSummaries = useRef(new Map<string, Promise<string>>());
  const [summaryRevision, setSummaryRevision] = useState(0);

  const loadReferenceSummary = useCallback((sourceNodeID: string, sourceAssetID: string) => {
    const key = JSON.stringify([sourceNodeID, sourceAssetID]);
    const cached = referenceSummaries.current.get(key);
    if (cached) return cached;
    const pending = Nodes.getNode(sourceNodeID)
      .then((source) => source.text_body || source.current_asset_id || "待设置内容")
      .catch((cause) => {
        referenceSummaries.current.delete(key);
        throw cause;
      });
    referenceSummaries.current.set(key, pending);
    return pending;
  }, []);

  const load = async (changedNodeID?: string) => {
    const generation = ++loadGeneration.current;
    try {
      const canvas = await Projects.getCanvas(projectID);
      if (generation !== loadGeneration.current) return;
      records.current = canvas.nodes;
      setEdges((current) => canvas.nodes.flatMap((value) => (value.node.node_references ?? []).map((reference) => ({
        id: reference.source_node_id + "->" + value.node.id,
        source: reference.source_node_id,
        target: value.node.id,
        selected: current.find((edge) => edge.source === reference.source_node_id && edge.target === value.node.id)?.selected ?? false,
      }))));
      setNodes((currentNodes) =>
        canvas.nodes.map((value) => {
          const existing = currentNodes.find((candidate) => candidate.id === value.node.id);
          return {
            ...existing,
            id: value.node.id,
            type: value.node.type,
            position: { x: value.x, y: value.y },
            data: {
              references: value.node.node_references,
              currentAssetID: value.node.current_asset_id,
              media: value.node.media ?? null,
              revision: (existing?.data.revision as number ?? 0) + (changedNodeID === value.node.id ? 1 : 0),
            },
            selected: existing?.selected ?? false,
          };
        }),
      );
    } catch (cause) {
      if (generation === loadGeneration.current) throw cause;
    }
  };

  const configurationClick = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(configurationClick.current), []);
  const [viewer, setViewer] = useState<ViewerMedia | null>(null);
  const [configurationNode, setConfigurationNode] = useState<string | null>(null);
  const openViewer = (nodeID: string) => {
    clearTimeout(configurationClick.current);
    const record = records.current.find(value => value.node.id === nodeID)?.node;
    if (!record?.media || (record.type !== "image" && record.type !== "video" && record.type !== "audio")) return;
    setConfigurationNode(null);
    setViewer({ nodeID, assetID: record.current_asset_id, kind: record.type, media: record.media });
  };
  const run = (fn: () => Promise<void>) => {
    const next = queue.current.then(fn);
    queue.current = next.catch(() => {});
    void next.catch((cause) => {
      setError(errorMessage(cause));
    });
    return next;
  };

  const saveText = async (id: string, body: string) => {
    const nodeRecord = await Nodes.updateTextNodeBody(id, body);
    records.current = records.current.map((value) =>
      value.node.id === id ? { ...value, node: nodeRecord } : value,
    );
    if (dirtyText.current.get(id) === body) {
      dirtyText.current.delete(id);
    }
  };

  const flushPending = async () => {
    while (true) {
      await queue.current;
      const pending = [...dirtyText.current.entries()];
      if (!pending.length) return;
      let failed = false;
      let failure: unknown;
      const retry = queue.current.then(async () => {
        for (const [id, body] of pending) {
          try {
            await saveText(id, body);
          } catch (cause) {
            failed = true;
            failure ??= cause;
          }
        }
      });
      queue.current = retry.catch(() => {});
      await retry;
      if (failed) {
        const cause = failure ?? new Error("文本内容仍有未保存的变更");
        setError(errorMessage(cause));
        throw cause;
      }
    }
  };

  useEffect(() => {
    let active = true;
    void run(async () => {
      if (active) await load();
    });
    registerFlush(flushPending);
    const unsubscribe = events.resourceChanged.on((change) => {
      if (!active) return;
      if (change.resource === "node" || change.resource === "asset") {
        referenceSummaries.current.clear();
        setSummaryRevision((revision) => revision + 1);
      }
      if (
        (change.resource === "project" && change.id === projectID && change.kind !== "viewport-updated") ||
        (change.resource === "node" && records.current.some((record) => record.node.id === change.id))
      ) {
        void run(async () => {
          if (active) await load(change.resource === "node" ? change.id : undefined);
        });
      }
    });
    return () => {
      active = false;
      loadGeneration.current += 1;
      unsubscribe();
    };
  }, [projectID]);

  const edit = (id: string, body: string) => {
    dirtyText.current.set(id, body);
    void run(() => saveText(id, body));
  };

  const add = (kind: string) => {
    const location = menu;
    setMenu(null);
    void run(async () => {
      const positionX = location?.x ?? 100 + (records.current.length % 3) * 320;
      const positionY = location?.y ?? 100 + Math.floor(records.current.length / 3) * 240;
      const currentViewport = flow.current!.getViewport();
      const value = await Projects.createCanvasNode(
        projectID,
        kind,
        (positionX - currentViewport.x) / currentViewport.zoom,
        (positionY - currentViewport.y) / currentViewport.zoom,
      );
      history.current.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [value.node.id]);
        await load();
      });
      await load();
    });
  };

  const creationButtons = (prefix: string) => Object.entries(types).map(([kind, { label, Icon }]) => (
    <button key={kind} data-testid={`${prefix}-${kind}`} onClick={() => add(kind)}>
      <Icon size={16} />{label}
    </button>
  ));

  const importMediaAndBind = async (
    importSource: () => Promise<Asset>,
    bind: (assetID: string) => Promise<void>,
    rollback?: () => Promise<void>,
  ) => {
    let imported: Asset | undefined;
    try {
      imported = await importSource();
      await bind(imported.id);
    } catch (cause) {
      if (rollback) await rollback().catch(() => {});
      if (imported) await Assets.deleteAsset(imported.id).catch(() => {});
      throw cause;
    }
  };

  const replaceMedia = async (nodeID: string, importSource: () => Promise<Asset>) => {
    const before = await Nodes.getNode(nodeID);
    if (before.type === "text") {
      throw new Error("请选择对应类型的媒体");
    }
    await importMediaAndBind(importSource, async (assetID) => {
      await Nodes.setNodeContent(nodeID, assetID);
    });
    if (before.current_asset_id) {
      history.current.push(async () => {
        await Nodes.setNodeContent(nodeID, before.current_asset_id);
        await load();
      });
    } else {
      history.current = [];
    }
    await load(nodeID);
  };

  const createMedia = async (position: { x: number; y: number }, importSource: () => Promise<Asset>, kind = "image") => {
    let createdID = "";
    await importMediaAndBind(
      importSource,
      async (assetID) => {
        const canvasNode = await Projects.createCanvasNode(projectID, kind, position.x, position.y);
        createdID = canvasNode.node.id;
        await Nodes.setNodeContent(createdID, assetID);
      },
      async () => {
        if (createdID) await Projects.deleteCanvasNodes(projectID, [createdID]);
      },
    );
    history.current.push(async () => {
      await Projects.deleteCanvasNodes(projectID, [createdID]);
      await load();
    });
    await load(createdID);
  };

  const importBrowserFile = async (file: File) => {
    const url = new URL(await Assets.imageUploadURL(window.location.origin));
    url.searchParams.set("project_id", projectID);
    url.searchParams.set("name", file.name || "clipboard.png");
    const response = await fetch(url, { method: "POST", body: file });
    if (!response.ok) throw new Error(await response.text());
    return await response.json() as Asset;
  };

  const chooseMedia = (nodeID: string) => {
    void run(async () => {
      const record = records.current.find((value) => value.node.id === nodeID);
      const path = record?.node.type === "image" ? await MediaFiles.chooseImage() : await MediaFiles.chooseMedia();
      if (!path) return;
      await replaceMedia(nodeID, () => Assets.importMediaFile(projectID, path));
    });
  };

  const exportMedia = (nodeID: string) => {
    void run(async () => {
      const record = records.current.find((value) => value.node.id === nodeID);
      const preview = record?.node.media;
      if (!record || !preview || !record.node.current_asset_id) {
        throw new Error("媒体内容尚未就绪");
      }
      const target = await MediaFiles.chooseExportPath(preview.name || "image.png");
      if (!target) return;
      await Assets.exportAssetToFile(record.node.current_asset_id, target);
    });
  };

  const positionForDrop = (event: React.DragEvent) => {
    const point = flow.current!.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    return { x: point.x - 140, y: point.y - 80 };
  };

  const drop = (event: React.DragEvent<HTMLDivElement>) => {
    const file = mediaFileFrom(event.dataTransfer);
    if (!file) return;
    event.preventDefault();
    const nodeElement = (event.target as Element).closest<HTMLElement>(".react-flow__node");
    const targetID = nodeElement?.dataset.id;
    if (targetID) {
      const targetRecord = records.current.find((value) => value.node.id === targetID);
      if (!targetRecord || targetRecord.node.type !== mediaKind(file)) {
        setError("请拖入对应类型的节点");
        return;
      }
      void run(() => replaceMedia(targetID, () => importBrowserFile(file)));
      return;
    }
    const position = positionForDrop(event);
    void run(() => createMedia(position, () => importBrowserFile(file), mediaKind(file)));
  };

  const paste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).matches("textarea,input")) return;
    const file = mediaFileFrom(event.clipboardData);
    if (!file) return;
    event.preventDefault();
    const selectedMedia = records.current.find((record) =>
      record.node.type === mediaKind(file) && nodes.some((node) => node.id === record.node.id && node.selected),
    );
    if (selectedMedia) {
      void run(() => replaceMedia(selectedMedia.node.id, () => importBrowserFile(file)));
      return;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    const center = flow.current!.screenToFlowPosition({
      x: bounds.left + bounds.width / 2,
      y: bounds.top + bounds.height / 2,
    });
    void run(() => createMedia({ x: center.x - 140, y: center.y - 80 }, () => importBrowserFile(file), mediaKind(file)));
  };

  const remove = () => {
    const ids = nodes.filter((nodeRecord) => nodeRecord.selected).map((nodeRecord) => nodeRecord.id);
    const selectedEdges = edges.filter((edge) => edge.selected);
    if (!ids.length && !selectedEdges.length) return;
    void run(async () => {
      const latest = await Projects.getCanvas(projectID);
      const saved = await Promise.all(
        latest.nodes
          .filter((value) => ids.includes(value.node.id))
          .map(async (layout) => ({ ...layout, node: await Nodes.getNode(layout.node.id) })),
      );
      const deletedNodeIDs = new Set(ids);
      const selectedReferences = new Set(selectedEdges.map((edge) => `${edge.source}->${edge.target}`));
      const referencesToRestore = latest.nodes.flatMap(({ node }) =>
        (node.node_references ?? [])
          .filter((reference) =>
            deletedNodeIDs.has(node.id) ||
            deletedNodeIDs.has(reference.source_node_id) ||
            selectedReferences.has(`${reference.source_node_id}->${node.id}`)
          )
          .map((reference) => ({ source: reference.source_node_id, target: node.id }))
      );
      await Projects.deleteCanvasNodes(projectID, ids);
      for (const edge of selectedEdges) await Nodes.removeNodeReference(edge.source, edge.target);
      history.current.push(async () => {
        await Projects.restoreCanvasNodes(projectID, saved);
        for (const reference of referencesToRestore) await Nodes.addNodeReference(reference.source, reference.target);
        await load();
      });
      await load();
    });
  };

  const changeReference = (source: string, target: string, connect: boolean) =>
    run(async () => {
      const applyChange = connect ? Nodes.addNodeReference : Nodes.removeNodeReference;
      const revertChange = connect ? Nodes.removeNodeReference : Nodes.addNodeReference;
      await applyChange(source, target);
      history.current.push(async () => {
        await revertChange(source, target);
        await load();
      });
      await load();
    });

  return (
    <ReferenceContext value={(source, target) => { void changeReference(source, target, false); }}>
      <ReferenceSummaryContext value={loadReferenceSummary}>
        <ReferenceSummaryRevisionContext value={summaryRevision}>
          <PendingTextContext value={(id) => dirtyText.current.has(id)}>
            <EditorContext value={edit}>
              <MediaActionsContext value={{ chooseMedia, exportMedia }}>
                <div
                  className={`ticket-canvas${configurationNode ? " with-configuration" : ""}`}
                  tabIndex={0}
                  onKeyDown={(event) => {
                    if ((event.target as HTMLElement).matches("textarea,input")) return;
                    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
                      event.preventDefault();
                      void run(async () => {
                        await history.current.pop()?.();
                      });
                    } else if (event.key === "Delete" || event.key === "Backspace") {
                      event.preventDefault();
                      remove();
                    }
                  }}
                  onPaste={paste}
                  onDragOver={(event) => {
                    if (Array.from(event.dataTransfer.types).includes("Files")) {
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "copy";
                    }
                  }}
                  onDrop={drop}
                >
                  <ReactFlow
                    onNodeClick={(event, node) => {
                      clearTimeout(configurationClick.current);
                      if (node.type === "text" || isInteractiveNodeControl(event.target)) return;
                      if (event.detail >= 2) { openViewer(node.id); return; }
                      configurationClick.current = setTimeout(() => setConfigurationNode(node.id), 300);
                    }}
                    onNodeDoubleClick={(event, node) => {
                      clearTimeout(configurationClick.current);
                      if (isInteractiveNodeControl(event.target)) return;
                      openViewer(node.id);
                    }}
                    onInit={(instance) => { flow.current = instance; }}
                    nodes={nodes}
                    edges={edges}
                    onEdgesChange={(changes) => setEdges((current) => applyEdgeChanges(changes, current))}
                    onConnect={(connection) => { void changeReference(connection.source, connection.target, true); }}
                    nodeTypes={nodeTypes}
                    defaultViewport={viewport}
                    onMove={onMove}
                    onNodesChange={(changes) => setNodes((current) => applyNodeChanges(changes, current))}
                    onNodeDragStart={() => {
                      dragBefore.current = records.current.map((value) => ({ ...value }));
                    }}
                    onNodeDragStop={(_event, _node, moved) => {
                      const positions = moved.map((value) => ({
                        id: value.id,
                        ...value.position,
                        z_index: records.current.find((record) => record.node.id === value.id)?.z_index ?? 0,
                      }));
                      void run(async () => {
                        const before = dragBefore.current.filter((value) =>
                          positions.some((position) => position.id === value.node.id),
                        );
                        await Projects.updateNodePositions(projectID, positions);
                        history.current.push(async () => {
                          await Projects.updateNodePositions(
                            projectID,
                            before.map((value) => ({ id: value.node.id, x: value.x, y: value.y, z_index: value.z_index })),
                          );
                          await load();
                        });
                        records.current = records.current.map((value) => {
                          const position = positions.find((candidate) => candidate.id === value.node.id);
                          return position
                            ? { ...value, x: position.x, y: position.y, z_index: position.z_index }
                            : value;
                        });
                      });
                    }}
                    onPaneContextMenu={(event) => {
                      event.preventDefault();
                      const bounds = (event.target as HTMLElement)
                        .closest(".ticket-canvas")!
                        .getBoundingClientRect();
                      setMenu({ x: event.clientX - bounds.left, y: event.clientY - bounds.top });
                    }}
                    onPaneClick={() => setMenu(null)}
                    selectionOnDrag
                    panOnDrag={[0, 1]}
                    multiSelectionKeyCode={["Shift", "Control", "Meta"]}
                    deleteKeyCode={null}
                    minZoom={0.15}
                    maxZoom={2.5}
                    panOnScroll
                    zoomOnScroll
                    zoomOnDoubleClick={false}
                    proOptions={{ hideAttribution: true }}
                    className="flow-canvas"
                    data-testid="flow-canvas"
                  >
                    <NodeInternalsSync nodes={nodes} />
                    <Background
                      gap={24}
                      color="rgba(255, 255, 255, 0.06)"
                      bgColor="#08090C"
                    />
                    <Panel position="top-left">
                      <div className="node-toolbar">
                        {creationButtons("add")}
                        <button aria-label="删除选中节点" onClick={remove}>
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </Panel>
                    {children}
                  </ReactFlow>
                  {viewer && <MediaViewer value={viewer} close={() => setViewer(null)} exportMedia={() => {
                    void run(async () => {
                      const target = await MediaFiles.chooseExportPath(viewer.media.name);
                      if (target) await Assets.exportAssetToFile(viewer.assetID, target);
                    });
                  }} />}
                  {configurationNode && <NodeConfiguration key={configurationNode} nodeID={configurationNode} projectID={projectID} enqueue={run} close={() => setConfigurationNode(null)} />}
                  {menu && (
                    <div className="node-menu" style={{ left: menu.x, top: menu.y }}>
                      {creationButtons("context-add")}
                    </div>
                  )}
                  {error && <div role="alert">{error}</div>}
                </div>
              </MediaActionsContext>
            </EditorContext>
          </PendingTextContext>
        </ReferenceSummaryRevisionContext>
      </ReferenceSummaryContext>
    </ReferenceContext>
  );
}

function mediaFileFrom(data: DataTransfer | null): File | undefined {
  if (!data) return undefined;
  const files = Array.from(data.files);
  if (!files.length && data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return files.find((file) =>
    /^(image|video|audio)\//.test(file.type) || /\.(png|jpe?g|gif|mp4|webm|wav|mp3|ogg)$/i.test(file.name)
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "媒体操作失败，请重试";
}

function mediaKind(file: File) {
 if (file.type.startsWith("video/") || /\.(mp4|webm)$/i.test(file.name)) return "video";
 if (file.type.startsWith("audio/") || /\.(wav|mp3|ogg)$/i.test(file.name)) return "audio";
 return "image";
}
