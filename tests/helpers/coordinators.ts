import { createElement } from "react";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasUndoHistory } from "@/features/canvas/canvasUndoHistory";
import {
  CanvasVersionCoordinator,
  type VersionDraftController,
} from "@/features/canvas/canvasVersionCoordinator";
import { DraftPreviewChangedError } from "@/features/configuration/draftControllerTypes";
import type {
  DraftOverwritePreview,
  DraftPreviewPlan,
} from "@/features/configuration/draftOverwrite";
import type { DraftApplicationReceipt } from "@/features/configuration/DraftApplyNotice";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import { Workspace } from "@/features/workspace/Workspace";
import type {
  ApplyVersionConfigResult,
  CanvasNode,
  Node,
  NodeDraft,
  NodeVersion,
  Project,
  TaskSummary,
  Viewport,
} from "@/mygo";
import { registerCleanup } from "../setup";
import { render, type RenderedView } from "./dom";
import { makeApplyVersionResult, makeDraft, makeNode, makeProject, makeVersion } from "./factories";

export interface FakeMygoRuntime {
  call: (method: string, ...args: unknown[]) => Promise<unknown>;
  on: (event: string, listener: (payload: unknown) => void) => () => void;
}

export interface WorkspaceBackendOptions {
  project?: Project;
  nodes?: CanvasNode[];
  tasks?: TaskSummary[];
  drafts?: Record<string, NodeDraft>;
  handle?: (method: string, args: unknown[]) => unknown | Promise<unknown>;
}

export function createWorkspaceBackend(options: WorkspaceBackendOptions = {}) {
  const project = options.project ?? makeProject();
  const nodes = options.nodes ?? [];
  const tasks = options.tasks ?? [];
  const drafts = options.drafts ?? {};
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const mygo: FakeMygoRuntime = {
    call: async (method: string, ...args: unknown[]) => {
      calls.push({ method, args });
      if (options.handle) {
        const handled = await options.handle(method, args);
        if (handled !== undefined) return handled;
      }
      switch (method) {
        case "Projects.GetCanvas":
          return { project: structuredClone(project), nodes: structuredClone(nodes) };
        case "Projects.GetCanvasPositions":
          return [];
        case "Projects.UpdateViewport":
          return { viewport: structuredClone(args[1] as Viewport) };
        case "Generation.ListProjectTasks":
          return structuredClone(tasks);
        case "Generation.ListModels":
          return [];
        case "Assets.RegisterMediaOrigin":
          return undefined;
        case "Nodes.GetNode": {
          const found = nodes.find((entry) => entry.node.id === args[0])?.node;
          if (!found) throw new Error(`node not found: ${String(args[0])}`);
          return structuredClone(found);
        }
        case "Nodes.GetNodeDraft":
          return structuredClone(drafts[String(args[0])] ?? makeDraft());
        case "Nodes.ValidateNodeDraft":
          return { valid: true, errors: [], warnings: [] };
        default:
          throw new Error(`unexpected call ${method}`);
      }
    },
    on: (event: string, listener: (payload: unknown) => void) => {
      const bucket = listeners.get(event) ?? new Set<(payload: unknown) => void>();
      bucket.add(listener);
      listeners.set(event, bucket);
      return () => {
        bucket.delete(listener);
      };
    },
  };

  return {
    project,
    mygo,
    calls,
    emit: (event: string, payload: unknown) => {
      for (const listener of Array.from(listeners.get(event) ?? [])) listener(payload);
    },
  };
}

export async function mountWorkspace(options: {
  mygo: FakeMygoRuntime;
  project?: Project;
  onBack?: () => void;
}): Promise<RenderedView> {
  const project = options.project ?? makeProject();
  const onBack = options.onBack ?? (() => {});
  const globals = Object.assign(globalThis, { mygo: options.mygo });
  const restoreMygo = () => {
    if ((globals as { mygo?: unknown }).mygo === options.mygo) {
      Reflect.deleteProperty(globals, "mygo");
    }
  };
  const unregisterMygo = registerCleanup(restoreMygo);
  let view: RenderedView;
  try {
    view = await render(
      createElement(ProviderManagerProvider, null, createElement(Workspace, { project, onBack })),
    );
  } catch (cause) {
    unregisterMygo();
    restoreMygo();
    throw cause;
  }
  const originalUnmount = view.unmount;
  return {
    ...view,
    unmount: async () => {
      try {
        await originalUnmount();
      } finally {
        unregisterMygo();
        restoreMygo();
      }
    },
  };
}

export class StubVersionDraftController implements VersionDraftController {
  snapshot: { failedUndoError?: string } = {};
  applyCalls: Array<{
    expectedRevision: number;
    notice: string;
    options?: { coupledToken?: string; expectedRevision?: number };
  }> = [];
  undoTokens: string[] = [];
  executeRevision = 9;
  applyFailure: unknown;
  undoFailure: unknown;
  trackCoupled = true;
  respectExpectedRevision = false;
  undoResult: { reverted: boolean; skippedDueToIndependentEdit: boolean; error?: string } = {
    reverted: true,
    skippedDueToIndependentEdit: false,
  };

  async applyVersionConfig(
    execute: (expectedRevision: number) => Promise<{ draft: NodeDraft; notice: string }>,
    options?: { coupledToken?: string; expectedRevision?: number },
  ) {
    if (
      this.respectExpectedRevision &&
      options?.expectedRevision !== undefined &&
      options.expectedRevision !== this.executeRevision
    ) {
      throw new DraftPreviewChangedError();
    }
    if (this.applyFailure) throw this.applyFailure;
    const applied = await execute(this.executeRevision);
    this.applyCalls.push({
      expectedRevision: this.executeRevision,
      notice: applied.notice,
      options,
    });
    return {
      draft: applied.draft,
      appliedRevision: applied.draft.revision,
      notice: applied.notice,
      coupledTracked: this.trackCoupled && Boolean(options?.coupledToken),
    };
  }

  async tryUndoCoupledApply(coupledToken: string) {
    this.undoTokens.push(coupledToken);
    if (this.undoFailure) throw this.undoFailure;
    return this.undoResult;
  }
}

export interface VersionCoordinatorHarnessOptions {
  node?: Partial<Node>;
  controller?: VersionDraftController;
  initialApplyResult?: ApplyVersionConfigResult;
  initialVersions?: NodeVersion[];
  initialDeleteVersions?: NodeVersion[];
  previewVersionConfig?: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
  confirmDraftOverwrite?: (preview: DraftOverwritePreview) => Promise<boolean>;
  getNodeDraftRevision?: () => number;
  getNodeDraft?: () => NodeDraft;
  onDraftApplied?: (receipt: DraftApplicationReceipt) => void;
}

export function createVersionCoordinatorHarness(options: VersionCoordinatorHarnessOptions = {}) {
  const controller = options.controller ?? new StubVersionDraftController();
  const lockedNodes = new Set<string>();
  const calls = {
    events: [] as string[],
    notices: [] as string[],
    undoNotices: [] as string[],
    errors: [] as string[],
    queueErrors: [] as unknown[],
    controllerRequests: [] as string[],
    selects: [] as Array<{ nodeID: string; versionID: string }>,
    contentSets: [] as Array<{ nodeID: string; assetID: string }>,
    deletes: [] as Array<{ nodeID: string; versionID: string }>,
    versionLists: [] as string[],
    reloads: [] as string[],
    expectedRevisions: [] as number[],
    collapsed: [] as string[],
    previews: [] as string[],
    confirmations: [] as DraftOverwritePreview[],
    appliedReceipts: [] as DraftApplicationReceipt[],
    getNodeCalls: 0,
  };
  const state = {
    node: makeNode({ next_version_number: 3, version_count: 2, ...options.node }),
    nodeDraftRevision: 9,
    nodeVersions: options.initialVersions ?? [
      makeVersion({ id: "version" }),
      makeVersion({ id: "other" }),
    ],
    applyResult: options.initialApplyResult ?? makeApplyVersionResult(),
    deleteRemaining: options.initialDeleteVersions ?? [],
    selectErrors: new Map<string, unknown>(),
    contentErrors: new Map<string, unknown>(),
    deleteError: undefined as unknown,
    listVersionsError: undefined as unknown,
    getNodeError: undefined as unknown,
    selectBarrier: undefined as ((versionID: string) => Promise<void>) | undefined,
    reloadBarrier: undefined as ((changedNodeID?: string) => Promise<void>) | undefined,
    reloadError: undefined as unknown,
  };
  const formatError = (cause: unknown) => (cause instanceof Error ? cause.message : "未知错误");
  const queue = new CanvasSerialQueue((cause) => calls.queueErrors.push(cause));
  const undoHistory = new CanvasUndoHistory({
    queue,
    formatError,
    onNotice: (message) => calls.undoNotices.push(message),
  });
  const coordinator = new CanvasVersionCoordinator({
    undoHistory,
    getDraftController: (nodeID) => {
      calls.controllerRequests.push(nodeID);
      return controller;
    },
    isTaskLocked: (nodeID) => lockedNodes.has(nodeID),
    getNode: async () => {
      calls.getNodeCalls += 1;
      if (state.getNodeError) throw state.getNodeError;
      return { ...state.node };
    },
    selectNodeVersion: async (nodeID, versionID) => {
      calls.selects.push({ nodeID, versionID });
      if (state.selectBarrier) await state.selectBarrier(versionID);
      const failure = state.selectErrors.get(versionID);
      if (failure) throw failure;
      state.node = { ...state.node, selected_version_id: versionID };
      return { ...state.node };
    },
    setNodeContent: async (nodeID, assetID) => {
      calls.contentSets.push({ nodeID, assetID });
      const failure = state.contentErrors.get(assetID);
      if (failure) throw failure;
      state.node = { ...state.node, current_asset_id: assetID };
      return { ...state.node };
    },
    applyVersionConfigToDraft: async (_nodeID, _versionID, expectedRevision) => {
      calls.expectedRevisions.push(expectedRevision);
      return state.applyResult;
    },
    getNodeDraft: async () =>
      options.getNodeDraft?.() ??
      makeDraft({
        revision: options.getNodeDraftRevision?.() ?? state.nodeDraftRevision,
        prompt: "initial",
      }),
    deleteGenerationVersion: async (nodeID, versionID) => {
      calls.deletes.push({ nodeID, versionID });
      if (state.deleteError) throw state.deleteError;
      return state.deleteRemaining;
    },
    listNodeVersions: async (nodeID) => {
      calls.versionLists.push(nodeID);
      if (state.listVersionsError) throw state.listVersionsError;
      return state.nodeVersions;
    },
    reloadCanvas: async (changedNodeID) => {
      calls.reloads.push(changedNodeID ?? "");
      calls.events.push(`reload:${changedNodeID ?? "all"}`);
      if (state.reloadBarrier) await state.reloadBarrier(changedNodeID);
      if (state.reloadError) throw state.reloadError;
    },
    onCollapseVersionUI: (nodeID) => calls.collapsed.push(nodeID),
    onNotice: (message) => {
      calls.notices.push(message);
      calls.events.push(`notice:${message}`);
    },
    onError: (message) => {
      calls.errors.push(message);
      calls.events.push(`error:${message}`);
    },
    formatError,
    previewVersionConfig: async (nodeID, versionID) => {
      calls.previews.push(`${nodeID}:${versionID}`);
      return options.previewVersionConfig
        ? options.previewVersionConfig(nodeID, versionID)
        : { basis: { revision: state.nodeDraftRevision, wires: [] }, preview: null };
    },
    confirmDraftOverwrite: async (preview) => {
      calls.confirmations.push(preview);
      return options.confirmDraftOverwrite ? options.confirmDraftOverwrite(preview) : true;
    },
    onDraftApplied: (receipt) => {
      calls.appliedReceipts.push(receipt);
      options.onDraftApplied?.(receipt);
    },
    now: () => 123,
  });

  return {
    coordinator,
    controller,
    queue,
    undoHistory,
    calls,
    state,
    lockedNodes,
    setNode: (next: Partial<Node>) => {
      state.node = { ...state.node, ...next };
    },
  };
}
