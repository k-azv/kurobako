import { useEffect, useRef, useState, createContext, useContext } from "react";
import {
  ReactFlow,
  Background,
  Panel,
  applyNodeChanges,
  type Node as FlowNode,
  type NodeProps,
  type Viewport,
 type ReactFlowInstance,
} from "@xyflow/react";
import { FileText, Image, Film, AudioLines, Trash2 } from "lucide-react";
import { Projects, Nodes, events, type CanvasNode } from "./mygo";
const types = {
  text: { label: "文本", Icon: FileText },
  image: { label: "图片", Icon: Image },
  video: { label: "视频", Icon: Film },
  audio: { label: "音频", Icon: AudioLines },
};
const EditorContext = createContext<(id: string, body: string) => void>(
  () => {},
);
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
    </article>
  );
}
const nodeTypes = {
  text: Content,
  image: Content,
  video: Content,
  audio: Content,
};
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
  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [error, setError] = useState("");
  const flow = useRef<Pick<ReactFlowInstance, "getViewport"> | null>(null);
  const records = useRef<CanvasNode[]>([]);
  const history = useRef<Undo[]>([]);
  const queue = useRef(Promise.resolve());
  const dragBefore = useRef<CanvasNode[]>([]);
  const load = async (changedNodeID?: string) => {
    const canvas = await Projects.getCanvas(projectID);
    records.current = canvas.nodes;
    setNodes((currentNodes) =>
      canvas.nodes.map((value) => ({
        id: value.node.id,
        type: value.node.type,
        position: { x: value.x, y: value.y },
        data: { currentAssetID: value.node.current_asset_id, revision: (currentNodes.find((existing) => existing.id === value.node.id)?.data.revision as number ?? 0) + (changedNodeID === value.node.id ? 1 : 0) },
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
    if (!ids.length) return;
    run(async () => {
      const latest = await Projects.getCanvas(projectID);
      const saved = await Promise.all(latest.nodes.filter((value) => ids.includes(value.node.id)).map(async (layout) => ({ ...layout, node: await Nodes.getNode(layout.node.id) })));
      await Projects.deleteCanvasNodes(projectID, ids);
      history.current.push(async () => {
        await Projects.restoreCanvasNodes(projectID, saved);
        await load();
      });
      await load();
    });
  };
  return (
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
          edges={[]}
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
  );
}
