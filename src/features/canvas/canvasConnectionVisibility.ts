import type { Edge, EdgeChange } from "@xyflow/react";

export type ConnectionVisibilityMode = "all" | "focused" | "hidden";
export type RecentlyCreatedEdgeStage = "holding" | "fading";

export interface RecentlyCreatedEdgeEntry {
  readonly stage: RecentlyCreatedEdgeStage;
}

export interface ConnectionVisibilityStoreState {
  readonly mode: ConnectionVisibilityMode;
  readonly hoveredNodeID: string | null;
  readonly focusedNodeID: string | null;
  readonly activeDrag: ReadonlySet<string> | null;
  readonly recentlyCreatedEdges: ReadonlyMap<string, RecentlyCreatedEdgeEntry>;
}

export function createIdleConnectionVisibilityState(): ConnectionVisibilityStoreState {
  return {
    mode: "all",
    hoveredNodeID: null,
    focusedNodeID: null,
    activeDrag: null,
    recentlyCreatedEdges: new Map(),
  };
}

export interface FocusedNodeSources {
  readonly selectedNodeIDs?: Iterable<string> | undefined;
  readonly configurationNodeID?: string | null | undefined;
  readonly expandedVersionNodeID?: string | null | undefined;
  readonly focusedNodeID?: string | null | undefined;
  readonly hoveredNodeID?: string | null | undefined;
  readonly hoverEnabled?: boolean | undefined;
}

export function collectFocusedNodeIDs(sources: FocusedNodeSources): ReadonlySet<string> {
  const focused = new Set<string>();
  if (sources.selectedNodeIDs) {
    for (const nodeID of sources.selectedNodeIDs) focused.add(nodeID);
  }
  if (sources.configurationNodeID) focused.add(sources.configurationNodeID);
  if (sources.expandedVersionNodeID) focused.add(sources.expandedVersionNodeID);
  if (sources.focusedNodeID) focused.add(sources.focusedNodeID);
  if (sources.hoverEnabled && sources.hoveredNodeID) focused.add(sources.hoveredNodeID);
  return focused;
}

export interface HoverSuppressionState {
  readonly dragging: boolean;
  readonly panning: boolean;
  readonly wheelPanning: boolean;
  readonly minimapPanning: boolean;
  readonly activeDrag: ReadonlySet<string> | null;
}

export function isHoverEnabled(state: HoverSuppressionState): boolean {
  return (
    !state.dragging &&
    !state.panning &&
    !state.wheelPanning &&
    !state.minimapPanning &&
    (!state.activeDrag || state.activeDrag.size === 0)
  );
}

export interface FocusedNodeContext extends HoverSuppressionState, FocusedNodeSources {}

export function resolveFocusedNodeIDs(context: FocusedNodeContext): ReadonlySet<string> {
  return collectFocusedNodeIDs({
    selectedNodeIDs: context.selectedNodeIDs,
    configurationNodeID: context.configurationNodeID,
    expandedVersionNodeID: context.expandedVersionNodeID,
    focusedNodeID: context.focusedNodeID,
    hoveredNodeID: context.hoveredNodeID,
    hoverEnabled: isHoverEnabled(context),
  });
}

export type VisibilityEdge = Pick<Edge, "source" | "target"> & { readonly selected?: boolean };

export function isEdgeNormallyVisible(
  edge: VisibilityEdge,
  mode: ConnectionVisibilityMode,
  focusedNodeIDs: ReadonlySet<string>,
): boolean {
  if (mode === "all") return true;
  if (mode === "hidden") return false;
  return (
    Boolean(edge.selected) || focusedNodeIDs.has(edge.source) || focusedNodeIDs.has(edge.target)
  );
}

export interface ProjectCanvasEdgesOptions {
  readonly mode: ConnectionVisibilityMode;
  readonly focusedNodeIDs: ReadonlySet<string>;
  readonly highlightedReferenceEdge?: {
    readonly sourceNodeID: string;
    readonly targetNodeID: string;
  } | null;
  readonly activeDrag?: ReadonlySet<string> | null;
  readonly dimmedEdgeIDs?: ReadonlySet<string> | null;
  readonly recentlyCreatedEdges?: ReadonlyMap<string, RecentlyCreatedEdgeEntry> | null;
  readonly previousProjectedEdges?: readonly Edge[] | null;
}

const HIGHLIGHT_CLASS = "is-ref-highlighted";
const FEEDBACK_CLASS = "is-connection-feedback";
const REWIRE_DIMMED_CLASS = "is-rewire-source-dimmed";
const RECENT_HOLDING_CLASS = "is-recently-created";
const RECENT_FADING_CLASS = "is-recently-created-fading";

function appendClassName(className: string | undefined, ...tokens: string[]): string {
  const base = className?.trim() ?? "";
  return base ? `${base} ${tokens.join(" ")}` : tokens.join(" ");
}

function hasEntries(
  collection: ReadonlySet<string> | ReadonlyMap<string, unknown> | null | undefined,
): boolean {
  return Boolean(collection && collection.size > 0);
}

function withProjection(
  edge: Edge,
  hidden: boolean | undefined,
  selectable: boolean | undefined,
  focusable: boolean | undefined,
  className: string | undefined,
): Edge {
  const projected: Edge = { ...edge, hidden, selectable, focusable };
  if (className === undefined) delete projected.className;
  else projected.className = className;
  return projected;
}

interface ProjectedEdgeFields {
  readonly hidden: boolean | undefined;
  readonly selectable: boolean | undefined;
  readonly focusable: boolean | undefined;
  readonly className: string | undefined;
}

function matchesProjection(candidate: Edge, edge: Edge, fields: ProjectedEdgeFields): boolean {
  return (
    candidate.id === edge.id &&
    candidate.source === edge.source &&
    candidate.target === edge.target &&
    candidate.selected === edge.selected &&
    candidate.hidden === fields.hidden &&
    candidate.selectable === fields.selectable &&
    candidate.focusable === fields.focusable &&
    candidate.className === fields.className
  );
}

export function projectCanvasEdges(
  edges: readonly Edge[],
  options: ProjectCanvasEdgesOptions,
): Edge[] {
  const {
    mode,
    focusedNodeIDs,
    highlightedReferenceEdge = null,
    activeDrag = null,
    dimmedEdgeIDs = null,
    recentlyCreatedEdges = null,
    previousProjectedEdges = null,
  } = options;
  const hasActiveDrag = hasEntries(activeDrag);
  const hasDimmed = hasEntries(dimmedEdgeIDs);
  const hasRecentlyCreated = hasEntries(recentlyCreatedEdges);
  if (
    mode === "all" &&
    !highlightedReferenceEdge &&
    !hasActiveDrag &&
    !hasDimmed &&
    !hasRecentlyCreated
  ) {
    return edges as Edge[];
  }

  const previousByID = previousProjectedEdges
    ? new Map(previousProjectedEdges.map((edge) => [edge.id, edge]))
    : null;
  const next: Edge[] = [];
  for (const edge of edges) {
    const normal = isEdgeNormallyVisible(edge, mode, focusedNodeIDs);
    const dimmed = hasDimmed && Boolean(dimmedEdgeIDs?.has(edge.id));
    let hidden = edge.hidden;
    let selectable = edge.selectable;
    let focusable = edge.focusable;
    let className = edge.className;
    if (normal) {
      if (
        highlightedReferenceEdge &&
        edge.source === highlightedReferenceEdge.sourceNodeID &&
        edge.target === highlightedReferenceEdge.targetNodeID
      ) {
        className = appendClassName(className, HIGHLIGHT_CLASS);
      }
      if (dimmed) className = appendClassName(className, REWIRE_DIMMED_CLASS);
    } else if (
      hasActiveDrag &&
      activeDrag &&
      (activeDrag.has(edge.source) || activeDrag.has(edge.target))
    ) {
      hidden = false;
      selectable = false;
      focusable = false;
      className = dimmed
        ? appendClassName(className, FEEDBACK_CLASS, REWIRE_DIMMED_CLASS)
        : appendClassName(className, FEEDBACK_CLASS);
    } else if (hasRecentlyCreated && recentlyCreatedEdges) {
      const recent = recentlyCreatedEdges.get(edge.id);
      if (recent) {
        hidden = false;
        selectable = false;
        focusable = false;
        className = appendClassName(
          className,
          FEEDBACK_CLASS,
          recent.stage === "fading" ? RECENT_FADING_CLASS : RECENT_HOLDING_CLASS,
        );
      } else {
        hidden = true;
        selectable = false;
        focusable = false;
      }
    } else {
      hidden = true;
      selectable = false;
      focusable = false;
    }

    const previous = previousByID?.get(edge.id);
    const fields: ProjectedEdgeFields = { hidden, selectable, focusable, className };
    let projected: Edge;
    if (previous && matchesProjection(previous, edge, fields)) {
      projected = previous;
    } else if (matchesProjection(edge, edge, fields)) {
      projected = edge;
    } else {
      projected = withProjection(edge, hidden, selectable, focusable, className);
    }
    next.push(projected);
  }

  if (previousProjectedEdges) {
    if (
      previousProjectedEdges.length === next.length &&
      next.every((edge, index) => edge === previousProjectedEdges[index])
    ) {
      return previousProjectedEdges as Edge[];
    }
    return next;
  }
  return next.every((edge, index) => edge === edges[index]) ? (edges as Edge[]) : next;
}

export function filterInteractiveEdgeChanges(
  changes: EdgeChange[],
  edges: readonly Edge[],
  mode: ConnectionVisibilityMode,
  focusedNodeIDs: ReadonlySet<string>,
): EdgeChange[] {
  const edgesByID = new Map(edges.map((edge) => [edge.id, edge]));
  let filtered = false;
  const next: EdgeChange[] = [];
  for (const change of changes) {
    if (change.type === "select" && change.selected === true) {
      const edge = edgesByID.get(change.id);
      if (edge && !isEdgeNormallyVisible(edge, mode, focusedNodeIDs)) {
        filtered = true;
        continue;
      }
    }
    next.push(change);
  }
  return filtered ? next : changes;
}

export function filterInteractiveSelectedEdges<EdgeType extends VisibilityEdge>(
  edges: readonly EdgeType[],
  isEdgeInteractive: (edge: EdgeType) => boolean,
): EdgeType[];
export function filterInteractiveSelectedEdges<EdgeType extends VisibilityEdge>(
  edges: readonly EdgeType[],
  mode: ConnectionVisibilityMode,
  focusedNodeIDs: ReadonlySet<string>,
): EdgeType[];
export function filterInteractiveSelectedEdges<EdgeType extends VisibilityEdge>(
  edges: readonly EdgeType[],
  filter: ConnectionVisibilityMode | ((edge: EdgeType) => boolean),
  focusedNodeIDs?: ReadonlySet<string>,
): EdgeType[] {
  const isInteractive =
    typeof filter === "function"
      ? filter
      : (edge: EdgeType) => isEdgeNormallyVisible(edge, filter, focusedNodeIDs!);
  return edges.filter((edge) => Boolean(edge.selected) && isInteractive(edge));
}
