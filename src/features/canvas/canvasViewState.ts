import type { ConnectionLineComponentProps } from "@xyflow/react";
import type { CanvasPlaybackState } from "./useCanvasPlayback";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { type Edge, type ReactFlowInstance } from "@xyflow/react";
import { type FileDrop } from "mygo-runtime";
import { type ViewerMedia } from "@/features/media/MediaViewer";
import {
  type SelectedNodeAnchor,
  type TaskGenerationRetryRequest,
} from "@/features/configuration/NodeConfiguration";
import { normalizeCanvasShiftWheel } from "./canvasWheel";
import { type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { type CanvasMenu } from "./CanvasContextMenu";
import { type SaveToLibrarySource } from "@/features/library/SaveToLibraryDialog";
import { type TextEditorHandle, type TextEditorSourceRect } from "./TextEditor";
import { createCanvasConnectionLine } from "./CanvasConnectionLine";
import { type ConnectionDragState } from "./canvasConnection";
import { useCanvasPlayback } from "./useCanvasPlayback";
import type { NodeKind } from "@/components/nodeKinds";
import { type CanvasNode } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { type ProjectTaskView } from "@/lib/taskState";

export type FlowInstance = ReactFlowInstance<CanvasFlowNode, Edge>;
export type DragSession = {
  promoted: Map<string, number>;
};

interface UseCanvasWheelOptions {
  canvas: RefObject<HTMLDivElement | null>;
  menu: CanvasMenu | null;
  viewer: ViewerMedia | null;
  editing: {
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null;
  libraryOpen: boolean;
  saveLibrarySource: SaveToLibrarySource | null;
  savePromptSource: { nodeID: string; assetID: string; nodeKind: string } | null;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
}

function useCanvasWheel({
  canvas,
  menu,
  viewer,
  editing,
  libraryOpen,
  saveLibrarySource,
  savePromptSource,
  setMenu,
}: UseCanvasWheelOptions) {
  useEffect(() => {
    const element = canvas.current;
    element?.addEventListener("wheel", normalizeCanvasShiftWheel, {
      capture: true,
      passive: false,
    });
    return () => element?.removeEventListener("wheel", normalizeCanvasShiftWheel, true);
  }, []);

  useEffect(() => {
    if (menu && (viewer || editing || libraryOpen || saveLibrarySource || savePromptSource)) {
      setMenu(null);
    }
  }, [editing, libraryOpen, menu, saveLibrarySource, savePromptSource, viewer]);
}

interface CanvasViewStateResult {
  connectionDrag: RefObject<ConnectionDragState | null>;
  editing: {
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null;
  edgesRef: RefObject<Edge[]>;
  edges: Edge[];
  setError: Dispatch<SetStateAction<string>>;
  setNotice: Dispatch<SetStateAction<string>>;
  selectedNodeID: string | null;
  nodes: CanvasFlowNode[];
  setNodes: Dispatch<SetStateAction<CanvasFlowNode[]>>;
  nodesRef: RefObject<CanvasFlowNode[]>;
  setDraftVersion: Dispatch<SetStateAction<number>>;
  setTextRevisions: Dispatch<SetStateAction<Record<string, number>>>;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  setEditing: Dispatch<
    SetStateAction<{
      id: string;
      body: string;
      session: number;
      sourceRect: TextEditorSourceRect | null;
    } | null>
  >;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  setPositionError: Dispatch<SetStateAction<string>>;
  setEdges: Dispatch<SetStateAction<Edge[]>>;
  setConfigurationAnchorPending: Dispatch<SetStateAction<boolean>>;
  canvas: RefObject<HTMLDivElement | null>;
  setSelectedAnchor: Dispatch<SetStateAction<SelectedNodeAnchor | null>>;
  setSelectedNodeID: Dispatch<SetStateAction<string | null>>;
  configurationNode: string | null;
  generationRetryRequest: TaskGenerationRetryRequest | null;
  setGenerationRetryRequest: Dispatch<SetStateAction<TaskGenerationRetryRequest | null>>;
  expandedVersionNodeID: string | null;
  textRevisions: Record<string, number>;
  viewer: ViewerMedia | null;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  flow: RefObject<FlowInstance | null>;
  setSaveLibrarySource: Dispatch<SetStateAction<SaveToLibrarySource | null>>;
  setSavePromptSource: Dispatch<
    SetStateAction<{ nodeID: string; assetID: string; nodeKind: string } | null>
  >;
  menu: CanvasMenu | null;
  setDragging: Dispatch<SetStateAction<boolean>>;
  setLibraryOpen: Dispatch<SetStateAction<boolean>>;
  selectedAnchor: SelectedNodeAnchor | null;
  dragging: boolean;
  configurationAnchorPending: boolean;
  libraryOpen: boolean;
  saveLibrarySource: SaveToLibrarySource | null;
  savePromptSource: { nodeID: string; assetID: string; nodeKind: string } | null;
  notice: string;
  error: string;
  positionError: string;
  draftVersion: number;
}

export function useCanvasViewState(): CanvasViewStateResult {
  const canvas = useRef<HTMLDivElement>(null);
  const flow = useRef<FlowInstance | null>(null);
  const [nodes, setNodes] = useState<CanvasFlowNode[]>([]);
  const nodesRef = useRef<CanvasFlowNode[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const edgesRef = useRef<Edge[]>([]);
  const connectionDrag = useRef<ConnectionDragState | null>(null);
  const [menu, setMenu] = useState<CanvasMenu | null>(null);
  const [error, setError] = useState("");
  const [positionError, setPositionError] = useState("");
  const [notice, setNotice] = useState("");
  const [configurationNode, setConfigurationNode] = useState<string | null>(null);
  const [generationRetryRequest, setGenerationRetryRequest] =
    useState<TaskGenerationRetryRequest | null>(null);
  const [expandedVersionNodeID, setExpandedVersionNodeID] = useState<string | null>(null);
  const [viewer, setViewer] = useState<ViewerMedia | null>(null);
  const [selectedAnchor, setSelectedAnchor] = useState<SelectedNodeAnchor | null>(null);
  const [configurationAnchorPending, setConfigurationAnchorPending] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [saveLibrarySource, setSaveLibrarySource] = useState<SaveToLibrarySource | null>(null);
  const [savePromptSource, setSavePromptSource] = useState<{
    nodeID: string;
    assetID: string;
    nodeKind: string;
  } | null>(null);
  const [selectedNodeID, setSelectedNodeID] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState<{
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null>(null);
  const [textRevisions, setTextRevisions] = useState<Record<string, number>>({});
  const [draftVersion, setDraftVersion] = useState(0);

  useCanvasWheel({
    canvas,
    menu,
    viewer,
    editing,
    libraryOpen,
    saveLibrarySource,
    savePromptSource,
    setMenu,
  });
  return {
    connectionDrag,
    editing,
    edgesRef,
    edges,
    setError,
    setNotice,
    selectedNodeID,
    nodes,
    setNodes,
    nodesRef,
    setDraftVersion,
    setTextRevisions,
    setConfigurationNode,
    setExpandedVersionNodeID,
    setEditing,
    setViewer,
    setPositionError,
    setEdges,
    setConfigurationAnchorPending,
    canvas,
    setSelectedAnchor,
    setSelectedNodeID,
    configurationNode,
    generationRetryRequest,
    setGenerationRetryRequest,
    expandedVersionNodeID,
    textRevisions,
    viewer,
    setMenu,
    flow,
    setSaveLibrarySource,
    setSavePromptSource,
    menu,
    setDragging,
    setLibraryOpen,
    selectedAnchor,
    dragging,
    configurationAnchorPending,
    libraryOpen,
    saveLibrarySource,
    savePromptSource,
    notice,
    error,
    positionError,
    draftVersion,
  };
}

interface UseCanvasGraphStateInput {
  onSelectionAnchorChange: ((anchor: SelectedNodeAnchor | null) => void) | undefined;
  taskView: ProjectTaskView;
  connectionDrag: RefObject<ConnectionDragState | null>;
  editing: {
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null;
  edgesRef: RefObject<Edge[]>;
  edges: Edge[];
}

interface CanvasGraphStateResult {
  noticeTimer: RefObject<number | undefined>;
  taskViewRef: RefObject<ProjectTaskView>;
  draftControllers: RefObject<Map<string, NodeDraftController>>;
  records: RefObject<CanvasNode[]>;
  configurationClick: RefObject<number | undefined>;
  dragSessions: RefObject<Map<string, DragSession>>;
  audioDrawerBottoms: RefObject<Map<string, number>>;
  editingID: RefObject<string | null>;
  editorRequest: RefObject<number>;
  nextZIndex: RefObject<number>;
  textEditorRef: RefObject<TextEditorHandle | null>;
  anchorCallback: RefObject<((anchor: SelectedNodeAnchor | null) => void) | undefined>;
  anchorFrame: RefObject<number | null>;
  selectedID: RefObject<string | null>;
  selectedType: RefObject<"text" | "image" | "video" | "audio" | null>;
  playback: CanvasPlaybackState;
  editorSession: RefObject<number>;
  desktopDropRef: RefObject<(drop: FileDrop) => void>;
  connectionLineComponent: (
    props: ConnectionLineComponentProps<CanvasFlowNode>,
  ) => ReactElement | null;
}

export function useCanvasGraphState(context: UseCanvasGraphStateInput): CanvasGraphStateResult {
  const { onSelectionAnchorChange, taskView, connectionDrag, editing, edgesRef, edges } = context;

  const records = useRef<CanvasNode[]>([]);
  const draftControllers = useRef(new Map<string, NodeDraftController>());
  const configurationClick = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dragSessions = useRef(new Map<string, DragSession>());
  const nextZIndex = useRef(1);
  const selectedID = useRef<string | null>(null);
  const selectedType = useRef<NodeKind | null>(null);
  const anchorFrame = useRef<number | null>(null);
  const editorRequest = useRef(0);
  const editorSession = useRef(0);
  const editingID = useRef<string | null>(null);
  const textEditorRef = useRef<TextEditorHandle | null>(null);
  const anchorCallback = useRef(onSelectionAnchorChange);
  const noticeTimer = useRef<number | undefined>(undefined);
  const audioDrawerBottoms = useRef(new Map<string, number>());
  const desktopDropRef = useRef<(drop: FileDrop) => void>(() => {});
  const taskViewRef = useRef(taskView);
  const playback = useCanvasPlayback();
  const connectionLineComponent = useMemo(() => createCanvasConnectionLine(connectionDrag), []);
  taskViewRef.current = taskView;
  editingID.current = editing?.id ?? null;
  edgesRef.current = edges;
  anchorCallback.current = onSelectionAnchorChange;
  return {
    noticeTimer,
    taskViewRef,
    draftControllers,
    records,
    configurationClick,
    dragSessions,
    audioDrawerBottoms,
    editingID,
    editorRequest,
    nextZIndex,
    textEditorRef,
    anchorCallback,
    anchorFrame,
    selectedID,
    selectedType,
    playback,
    editorSession,
    desktopDropRef,
    connectionLineComponent,
  };
}
