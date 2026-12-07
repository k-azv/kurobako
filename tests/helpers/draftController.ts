import type { NodeDraft } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { makeDraft } from "./factories";

export interface DraftOperationGate {
  started: Promise<void>;
  release: (overrideDraft?: NodeDraft) => void;
  fail: (reason: unknown) => void;
}

interface QueuedStep {
  started: PromiseWithResolvers<void>;
  done: PromiseWithResolvers<NodeDraft | undefined>;
}

export interface DraftHarnessOptions {
  nodeID?: string;
  initialDraft?: Partial<NodeDraft>;
  initialize?: boolean;
  isLive?: () => boolean;
  load?: (nodeID: string, serverDraft: NodeDraft) => Promise<NodeDraft>;
  save?: (nodeID: string, request: NodeDraft, defaultSave: () => NodeDraft) => Promise<NodeDraft>;
  refreshView?: (nodeID: string, request: NodeDraft) => Promise<NodeDraft>;
  deleteAsset?: (assetID: string) => Promise<void>;
  onChange?: () => void;
}

export interface DraftHarness {
  controller: NodeDraftController;
  initial: NodeDraft;
  saves: NodeDraft[];
  refreshes: NodeDraft[];
  deletedAssets: string[];
  readonly changeCount: number;
  getServerDraft: () => NodeDraft;
  setServerDraft: (next: NodeDraft) => void;
  setLive: (next: boolean) => void;
  blockNextSave: () => DraftOperationGate;
  blockNextRefresh: () => DraftOperationGate;
  failNextSave: (reason: unknown) => void;
  failNextRefresh: (reason: unknown) => void;
  waitFor: (predicate: () => boolean) => Promise<void>;
}

function enqueueGate(queue: QueuedStep[]): DraftOperationGate {
  const step: QueuedStep = {
    started: Promise.withResolvers<void>(),
    done: Promise.withResolvers<NodeDraft | undefined>(),
  };
  queue.push(step);
  return {
    started: step.started.promise,
    release: (overrideDraft?: NodeDraft) => step.done.resolve(overrideDraft),
    fail: (reason: unknown) => step.done.reject(reason),
  };
}

function enqueueFailure(queue: QueuedStep[], reason: unknown): void {
  const step: QueuedStep = {
    started: Promise.withResolvers<void>(),
    done: Promise.withResolvers<NodeDraft | undefined>(),
  };
  // 预失败步骤先挂空 catch，防止未触发消费时报错为 unhandled rejection
  step.done.promise.catch(() => {});
  step.done.reject(reason);
  queue.push(step);
}

export function createDraftHarness(options: DraftHarnessOptions = {}): DraftHarness {
  const initial = makeDraft({ revision: 1, prompt: "初始提示词", ...options.initialDraft });
  let serverDraft = structuredClone(initial);
  let live = true;
  let changes = 0;

  const saves: NodeDraft[] = [];
  const refreshes: NodeDraft[] = [];
  const deletedAssets: string[] = [];
  const saveQueue: QueuedStep[] = [];
  const refreshQueue: QueuedStep[] = [];

  const controller = new NodeDraftController(options.nodeID ?? "node", {
    load: async (nodeID) =>
      options.load
        ? options.load(nodeID, structuredClone(serverDraft))
        : structuredClone(serverDraft),
    save: async (nodeID, request) => {
      saves.push(structuredClone(request));
      const defaultSave = (): NodeDraft => {
        const nextRevision = request.expected_revision + 1;
        serverDraft = {
          ...structuredClone(request),
          revision: nextRevision,
          expected_revision: nextRevision,
        };
        return structuredClone(serverDraft);
      };
      const queued = saveQueue.shift();
      if (queued) {
        queued.started.resolve();
        const override = await queued.done.promise;
        if (override) {
          serverDraft = structuredClone(override);
          return structuredClone(override);
        }
      }
      if (options.save) {
        serverDraft = structuredClone(await options.save(nodeID, request, defaultSave));
        return structuredClone(serverDraft);
      }
      return defaultSave();
    },
    refreshView: async (nodeID, request) => {
      refreshes.push(structuredClone(request));
      const queued = refreshQueue.shift();
      if (queued) {
        queued.started.resolve();
        const override = await queued.done.promise;
        if (override) return structuredClone(override);
      }
      return options.refreshView ? options.refreshView(nodeID, request) : structuredClone(request);
    },
    deleteAsset: async (assetID) => {
      deletedAssets.push(assetID);
      await options.deleteAsset?.(assetID);
    },
    onChange: () => {
      changes += 1;
      options.onChange?.();
    },
    isLive: () => (options.isLive ? options.isLive() : live),
  });

  if (options.initialize !== false) controller.initialize(initial);

  return {
    controller,
    initial,
    saves,
    refreshes,
    deletedAssets,
    get changeCount() {
      return changes;
    },
    getServerDraft: () => structuredClone(serverDraft),
    setServerDraft: (next) => {
      serverDraft = structuredClone(next);
    },
    setLive: (next) => {
      live = next;
    },
    blockNextSave: () => enqueueGate(saveQueue),
    blockNextRefresh: () => enqueueGate(refreshQueue),
    failNextSave: (reason) => enqueueFailure(saveQueue, reason),
    failNextRefresh: (reason) => enqueueFailure(refreshQueue, reason),
    waitFor: (predicate) =>
      new Promise<void>((resolve) => {
        let unsubscribe = () => {};
        const check = () => {
          if (!predicate()) return;
          unsubscribe();
          resolve();
        };
        unsubscribe = controller.subscribe(check);
        check();
      }),
  };
}
