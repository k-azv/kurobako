import { useCallback, useEffect, useRef, useState, createContext, useContext } from "react";
import {
  ReactFlow,
  Background,
  Handle, Position, applyEdgeChanges, type Edge,
  Panel,
  applyNodeChanges,
  useUpdateNodeInternals,
  type Node as FlowNode,
  type NodeProps,
  type Viewport,
 type ReactFlowInstance,
} from "@xyflow/react";
import { FileText, Image, Film, AudioLines, Trash2 } from "lucide-react";
import { Projects, Nodes, events, type CanvasNode, type NodeReference } from "./mygo";
const types = {
  text: { label: "文本", Icon: FileText },
  image: { label: "图片", Icon: Image },
  video: { label: "视频", Icon: Film },
  audio: { label: "音频", Icon: AudioLines },
};
const EditorContext = createContext<(id: string, body: string) => void>(
  () => {},
);
const ReferenceContext = createContext<(source: string, target: string) => void>(() => {});
const ReferenceSummaryContext = createContext<(sourceNodeID: string, sourceAssetID: string) => Promise<string>>(
  async () => "待设置内容",
);
const ReferenceSummaryRevisionContext = createContext(0);
function ReferenceInput({ reference, target }: { reference: NodeReference; target: string }) {
 const removeReference = useContext(ReferenceContext);
 const loadSummary = useContext(ReferenceSummaryContext);
 const summaryRevision = useContext(ReferenceSummaryRevisionContext);
 const element = useRef<HTMLLIElement>(null);
 const [summary, setSummary] = useState(reference.current_asset_id || "待设置内容");
 const sourceNodeID = reference.source_node_id;
 const sourceKind = reference.source_type;
 const sourceAssetID = reference.current_asset_id;
 useEffect(() => {
  if (sourceKind !== "text") {
   setSummary(sourceAssetID || "待设置内容");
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
 }, [sourceNodeID, sourceKind, sourceAssetID, loadSummary, summaryRevision]);
 return <li ref={element} data-reference-source={sourceNodeID}>
  <span>{types[reference.source_type as keyof typeof types].label} · {summary}</span>
  <button className="nodrag" aria-label="移除引用" onClick={() => removeReference(sourceNodeID, target)}><Trash2 size={14} /></button>
 </li>;
}
function Content({ id, type, data }: NodeProps) {
  const edit = useContext(EditorContext);
  const config = types[type as keyof typeof types];
  const [body, setBody] = useState(String(data.body ?? ""));
  const element = useRef<HTMLElement>(null);
  useEffect(() => {
    if (type !== "text") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        void Nodes.getNode(id).then((detail) => setBody(detail.text_body));
        observer.disconnect();
      }
    });
    if (element.current) observer.observe(element.current);
    return () => observer.disconnect();
  }, [id, type, data.currentAssetID, data.revision]);
  const textHistory = useRef<string[]>([]);

  return (
    <article ref={element} className="content-node">
      <Handle type="target" position={Position.Left} aria-label="输入连接" />
      <Handle type="source" position={Position.Right} aria-label="输出连接" />
      <header>
        <config.Icon size={17} />
        {config.label}
      </header>
      {type === "text" ? (
        <textarea
          className="nodrag nowheel"
          aria-label="剧本正文"
          value={body}
          onChange={(event) => {
            textHistory.current.push(body);
            setBody(event.target.value);
            edit(id, event.target.value);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
              event.preventDefault();
              const previous = textHistory.current.pop();
              if (previous !== undefined) {
                setBody(previous);
                edit(id, previous);
              }
            }
          }}
          placeholder="编写剧本正文"
        />
      ) : (
        <div className="media-placeholder">
          <config.Icon size={32} />
          <span>{config.label}内容</span>
        </div>
      )}
      <ul className="node-references" aria-label="当前输入参考">
       {((data.references ?? []) as NodeReference[]).map(reference => <ReferenceInput key={reference.source_node_id} reference={reference} target={id} />)}
      </ul>
    </article>
  );
}
const nodeTypes = {
  text: Content,
  image: Content,
  video: Content,
  audio: Content,
};
function NodeInternalsSync({ ids }: { ids: string[] }) {
  const updateNodeInternals = useUpdateNodeInternals();
  const key = ids.join(",");
  useEffect(() => {
    // 受控节点对象更新会丢失 handleBounds，节点集合变化后强制重新测量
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
  const flow = useRef<Pick<ReactFlowInstance, "getViewport"> | null>(null);
  const records = useRef<CanvasNode[]>([]);
  const history = useRef<Undo[]>([]);
  const queue = useRef(Promise.resolve());
  const dragBefore = useRef<CanvasNode[]>([]);
  const referenceSummaries = useRef(new Map<string, Promise<string>>());
  const [summaryRevision, setSummaryRevision] = useState(0);
  const loadReferenceSummary = useCallback((sourceNodeID: string, sourceAssetID: string) => {
    const key = JSON.stringify([sourceNodeID, sourceAssetID]);
    const cached = referenceSummaries.current.get(key);
    if (cached) return cached;
    const pending = Nodes.getNode(sourceNodeID)
      .then((source) => source.text_body || source.current_asset_id || "待设置内容")
      .catch((error) => {
        referenceSummaries.current.delete(key);
        throw error;
      });
    referenceSummaries.current.set(key, pending);
    return pending;
  }, []);
  const load = async (changedNodeID?: string) => {
    const canvas = await Projects.getCanvas(projectID);
    records.current = canvas.nodes;
    setEdges(current => canvas.nodes.flatMap(value => (value.node.node_references ?? []).map(reference => ({
     id: reference.source_node_id + "->" + value.node.id, source: reference.source_node_id, target: value.node.id,
     selected: current.find(edge => edge.source === reference.source_node_id && edge.target === value.node.id)?.selected ?? false,
    }))));
    setNodes((currentNodes) =>
      canvas.nodes.map((value) => ({
        ...currentNodes.find(existing => existing.id === value.node.id),
        id: value.node.id,
        type: value.node.type,
        position: { x: value.x, y: value.y },
        data: { references: value.node.node_references, currentAssetID: value.node.current_asset_id, revision: (currentNodes.find((existing) => existing.id === value.node.id)?.data.revision as number ?? 0) + (changedNodeID === value.node.id ? 1 : 0) },
        selected: currentNodes.find((existing) => existing.id === value.node.id)?.selected ?? false,
      })),
    );
  };
  const run = (fn: () => Promise<void>) => {
    const next = queue.current.then(fn);
    queue.current = next.catch(() => {});
    void next.catch((event) => {
      setError(String(event));
    });
    return next;
  };
  useEffect(() => {
    void load().catch((event) => setError(String(event)));
    registerFlush(() => queue.current);
    return events.resourceChanged.on((change) => {
      if (change.resource === "node" || change.resource === "asset") {
        referenceSummaries.current.clear();
        setSummaryRevision((revision) => revision + 1);
      }
      if ((change.resource === "project" && change.id === projectID && change.kind !== "viewport-updated") || (change.resource === "node" && records.current.some((record) => record.node.id === change.id))) {
        void queue.current.then(() => load(change.resource === "node" ? change.id : undefined)).catch((error) => setError(String(error)));
      }
    });
  }, [projectID]);
  const edit = (id: string, body: string) =>
    run(async () => {
      const nodeRecord = await Nodes.updateTextNodeBody(id, body);
      records.current = records.current.map((value) =>
        value.node.id === id ? { ...value, node: nodeRecord } : value,
      );
    });
  const add = (kind: string) => {
    const location = menu;
    setMenu(null);
    run(async () => {
      const positionX = location?.x ?? 100 + (records.current.length % 3) * 320;
      const positionY =
        location?.y ?? 100 + Math.floor(records.current.length / 3) * 240;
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
    <button key={kind} data-testid={`${prefix}-${kind}`} onClick={() => add(kind)}><Icon size={16} />{label}</button>
  ));
  const remove = () => {
    const ids = nodes.filter((nodeRecord) => nodeRecord.selected).map((nodeRecord) => nodeRecord.id);
    const selectedEdges = edges.filter(edge => edge.selected);
    if (!ids.length && !selectedEdges.length) return;
    run(async () => {
      const latest = await Projects.getCanvas(projectID);
      const saved = await Promise.all(latest.nodes.filter((value) => ids.includes(value.node.id)).map(async (layout) => ({ ...layout, node: await Nodes.getNode(layout.node.id) })));
      const deletedNodeIDs = new Set(ids);
      const selectedReferences = new Set(selectedEdges.map(edge => `${edge.source}->${edge.target}`));
      const referencesToRestore = latest.nodes.flatMap(({ node }) =>
        (node.node_references ?? [])
          .filter(reference =>
            deletedNodeIDs.has(node.id) ||
            deletedNodeIDs.has(reference.source_node_id) ||
            selectedReferences.has(`${reference.source_node_id}->${node.id}`)
          )
          .map(reference => ({ source: reference.source_node_id, target: node.id }))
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
  const changeReference = (source: string, target: string, connect: boolean) => run(async () => {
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
    <EditorContext value={edit}>
      <div
        className="ticket-canvas"
        tabIndex={0}
        onKeyDown={(event) => {
          if ((event.target as HTMLElement).matches("textarea,input")) return;
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
            event.preventDefault();
            run(async () => {
              await history.current.pop()?.();
            });
          } else if (event.key === "Delete" || event.key === "Backspace") {
            event.preventDefault();
            remove();
          }
        }}
      >
        <ReactFlow
          onInit={(instance) => { flow.current = instance; }}
          nodes={nodes}
          edges={edges}
          onEdgesChange={changes => setEdges(current => applyEdgeChanges(changes, current))}
          onConnect={connection => { void changeReference(connection.source, connection.target, true); }}
          nodeTypes={nodeTypes}
          defaultViewport={viewport}
          onMove={onMove}
          onNodesChange={(changes) =>
            setNodes((ns) => applyNodeChanges(changes, ns))
          }
          onNodeDragStart={() => {
            dragBefore.current = records.current.map((value) => ({ ...value }));
          }}
          onNodeDragStop={(_e, _n, moved) => {
            const positions = moved.map((value) => ({ id: value.id, ...value.position }));
            run(async () => {
              const before = dragBefore.current.filter((value) =>
                positions.some((position) => position.id === value.node.id),
              );
              await Projects.updateNodePositions(projectID, positions);
              history.current.push(async () => {
                await Projects.updateNodePositions(
                  projectID,
                  before.map((value) => ({ id: value.node.id, x: value.x, y: value.y })),
                );
                await load();
              });
              records.current = records.current.map((value) => {
                const pos = positions.find((position) => position.id === value.node.id);
                return pos ? { ...value, x: pos.x, y: pos.y } : value;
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
          <NodeInternalsSync ids={nodes.map((node) => node.id)} />
          <Background gap={24} />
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
        {menu && (
          <div className="node-menu" style={{ left: menu.x, top: menu.y }}>
            {creationButtons("context-add")}
          </div>
        )}
        {error && <div role="alert">{error}</div>}
      </div>
    </EditorContext>
    </ReferenceSummaryRevisionContext>
    </ReferenceSummaryContext>
    </ReferenceContext>
  );
}
