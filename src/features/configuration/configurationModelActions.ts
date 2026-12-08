import type { KeyedReferenceSlot } from "@/features/configuration/draftReferenceSlots";
import type {
  DraftControllerSnapshot,
  DraftEditOptions,
  NodeDraftController,
} from "./nodeDraftController";
import {
  useCallback,
  useMemo,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { formatConfigurationError } from "./ConfigurationControls";
import { type PromptEditorHandle } from "./PromptEditor";
import {
  Nodes,
  type DraftSourceFact,
  type ModelCapabilities,
  type Node,
  type NodeDraft,
  type ReferenceSlot,
  type TaskSummary,
} from "@/mygo";
import { translateSubmitError } from "@/lib/errorMessages";
import { taskAllowedActions, type TaskAction } from "@/lib/taskState";
import { matchesDraftModel } from "./draftHelpers";
import { loadModelsCached } from "./configurationOptions";
import {
  EMPTY_VALIDATION_ISSUES,
  validationDraftKey,
  type ValidationIssues,
} from "./configurationPanelState";

export interface UseDraftPanelActionsInput {
  readOnlyRef: RefObject<boolean>;
  node: Node | undefined;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  controller: NodeDraftController;
  nodeID: string;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
  setNode: Dispatch<SetStateAction<Node | undefined>>;
  setModels: Dispatch<SetStateAction<ModelCapabilities[]>>;
  setDraftReady: (ready: boolean) => void;
  setError: Dispatch<SetStateAction<string>>;
  closeIfMissingNode: (cause: unknown) => boolean;
  models: ModelCapabilities[];
  sourceTypes: Record<string, string>;
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  reportDraftEditError: (cause: unknown, expectedSession?: number) => void;
  submittingRef: RefObject<boolean>;
  activeTask: TaskSummary | undefined;
  promptEditorRef: RefObject<PromptEditorHandle | null>;
  setSubmitting: Dispatch<SetStateAction<boolean>>;
  setValidationIssues: Dispatch<SetStateAction<ValidationIssues>>;
  sources: Record<string, Node>;
  readOnly: boolean;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
  reorder: (fromID: string, toID: string) => void;
  activeSlot: string | null;
  keyedDraftReferences: KeyedReferenceSlot[];
  notice: string;
  controllerState: DraftControllerSnapshot;
}

export interface DraftPanelActionsResult {
  taskActions: TaskAction[];
  changeInputMode: (nextModeID: string) => void;
  dragStart: (event: DragStartEvent) => void;
  dragEnd: (event: DragEndEvent) => void;
  activeSlotValue: ReferenceSlot | undefined;
  noticeText: string;
  changeNodeType: (kind: string) => void;
  changeModel: (providerID: string, modelID: string) => void;
  changeParameter: (key: string, value: string) => void;
  generate: () => Promise<void>;
}

const EMPTY_TASK_ACTIONS: TaskAction[] = [];

async function executeGenerateSubmission(
  latest: RefObject<UseDraftPanelActionsInput>,
): Promise<void> {
  const current = latest.current;
  if (current.submittingRef.current || current.activeTask) return;
  if (current.controller.snapshot.hasFailure) return;
  const session = current.sessionID.current;
  current.promptEditorRef.current?.flushPendingComposition();
  current.submittingRef.current = true;
  current.readOnlyRef.current = true;
  current.setSubmitting(true);
  current.setError("");
  current.setValidationIssues(EMPTY_VALIDATION_ISSUES);
  try {
    try {
      await current.controller.flush();
    } catch (cause) {
      if (!current.isCurrentSession(session)) return;
      if (!current.controller.snapshot.hasFailure) {
        current.setError(formatConfigurationError(cause));
      }
      return;
    }
    if (!current.isCurrentSession(session)) return;
    const value = current.controller.effectiveDraft();
    if (!value) {
      current.setValidationIssues({
        draftKey: validationDraftKey(
          latest.current.nodeID,
          latest.current.controllerState,
          latest.current.sources,
        ),
        errors: ["请选择可用的服务商与模型"],
        warnings: [],
      });
      return;
    }
    const sourceFacts: Record<string, DraftSourceFact> = {};
    for (const [sourceID, source] of Object.entries(latest.current.sources)) {
      sourceFacts[sourceID] = {
        type: source.type,
        current_asset_id: source.current_asset_id,
      };
    }
    const draftKeyAtValidation = validationDraftKey(
      current.nodeID,
      latest.current.controllerState,
      latest.current.sources,
    );
    const result = await Nodes.validateNodeDraft(current.nodeID, {
      draft: value,
      sources: sourceFacts,
    });
    if (!current.isCurrentSession(session)) return;
    const draftKeyAfterValidation = validationDraftKey(
      current.nodeID,
      latest.current.controllerState,
      latest.current.sources,
    );
    if (draftKeyAfterValidation !== draftKeyAtValidation) return;
    current.setValidationIssues({
      draftKey: draftKeyAfterValidation,
      errors: result.errors.map((issue) => issue.message),
      warnings: result.warnings.map((issue) => issue.message),
    });
    if (!result.valid) return;
    await Nodes.submitNodeTask(current.nodeID);
  } catch (cause) {
    if (!current.isCurrentSession(session)) return;
    if (current.closeIfMissingNode(cause)) return;
    current.setError(translateSubmitError(cause));
  } finally {
    if (current.isCurrentSession(session)) {
      current.submittingRef.current = false;
      current.setSubmitting(false);
    }
  }
}

function executeChangeNodeType(current: UseDraftPanelActionsInput, kind: string): void {
  if (current.readOnlyRef.current) return;
  if (!current.node || current.node.type_locked || current.node.type === kind) return;
  const session = current.sessionID.current;
  void current
    .enqueue(async () => {
      try {
        await current.controller.flush();
        if (!current.isCurrentSession(session)) return;
        const changed = await Nodes.changeNodeType(current.nodeID, kind);
        if (!current.isCurrentSession(session)) return;
        current.setNode(changed);
        current.setModels([]);
        current.setDraftReady(false);
        const [available, nextDraft] = await Promise.all([
          loadModelsCached(changed.type),
          Nodes.getNodeDraft(current.nodeID),
        ]);
        if (!current.isCurrentSession(session)) return;
        current.setModels(available);
        current.controller.reset(nextDraft);
        current.setDraftReady(true);
        current.setError("");
      } catch (cause) {
        if (!current.isCurrentSession(session)) return;
        if (current.closeIfMissingNode(cause)) return;
        current.setError(formatConfigurationError(cause));
      }
    })
    .catch(() => {});
}

function executeChangeInputMode(current: UseDraftPanelActionsInput, nextModeID: string): void {
  const session = current.sessionID.current;
  const value = current.controller.effectiveDraft();
  const currentModel =
    value &&
    current.models.find((candidate) =>
      matchesDraftModel(value, candidate.provider_id, candidate.id),
    );
  if (
    !value ||
    !currentModel ||
    !current.isCurrentSession(session) ||
    current.readOnlyRef.current
  ) {
    return;
  }
  const expectedProviderID = value.provider_id;
  const expectedModelID = value.model_id;
  void current
    .runDraftEdit(
      (base) =>
        Nodes.planNodeDraftEdit(current.nodeID, {
          operation: "switch_input_mode",
          draft: base,
          source_types: current.sourceTypes,
          target_mode_id: nextModeID,
        }),
      {
        accepts: (base) => matchesDraftModel(base, expectedProviderID, expectedModelID),
        mergeStrategy: "input_mode_switch",
        restoreNodeReferences: false,
      },
    )
    .catch((cause) => current.reportDraftEditError(cause, session));
}

export function useDraftPanelActions(context: UseDraftPanelActionsInput): DraftPanelActionsResult {
  const latest = useRef(context);
  latest.current = context;

  const generate = useCallback(() => executeGenerateSubmission(latest), []);
  const changeNodeType = useCallback(
    (kind: string) => executeChangeNodeType(latest.current, kind),
    [],
  );

  const changeModel = useCallback((providerID: string, modelID: string) => {
    const current = latest.current;
    const session = current.sessionID.current;
    const value = current.controller.effectiveDraft();
    const nextModel = current.models.find(
      (candidate) => candidate.provider_id === providerID && candidate.id === modelID,
    );
    if (!value || !nextModel || !current.isCurrentSession(session) || current.readOnlyRef.current) {
      return;
    }
    void current
      .runDraftEdit(
        (base) =>
          Nodes.planNodeDraftEdit(current.nodeID, {
            operation: "switch_model",
            draft: base,
            source_types: current.sourceTypes,
            provider_id: providerID,
            model_id: modelID,
          }),
        { restoreNodeReferences: false },
      )
      .catch((cause) => current.reportDraftEditError(cause, session));
  }, []);

  const changeInputMode = useCallback(
    (nextModeID: string) => executeChangeInputMode(latest.current, nextModeID),
    [],
  );

  const changeParameter = useCallback((key: string, value: string) => {
    const current = latest.current;
    const session = current.sessionID.current;
    const currentDraft = current.controller.effectiveDraft();
    if (!currentDraft) return;
    void current
      .runDraftEdit(
        (base) => ({
          ...base,
          params: { ...base.params, [key]: value },
        }),
        {
          accepts: (base) =>
            matchesDraftModel(base, currentDraft.provider_id, currentDraft.model_id),
        },
      )
      .catch((cause) => current.reportDraftEditError(cause, session));
  }, []);

  const dragStart = useCallback((event: DragStartEvent) => {
    const current = latest.current;
    if (current.readOnly) return;
    current.setActiveSlot(String(event.active.id));
  }, []);

  const dragEnd = useCallback((event: DragEndEvent) => {
    const current = latest.current;
    current.setActiveSlot(null);
    if (!current.readOnly && event.over) {
      current.reorder(String(event.active.id), String(event.over.id));
    }
  }, []);

  const activeSlotValue = useMemo(
    () =>
      context.activeSlot === null
        ? undefined
        : context.keyedDraftReferences.find(({ id }) => id === context.activeSlot)?.slot,
    [context.activeSlot, context.keyedDraftReferences],
  );
  const taskActions = useMemo(
    () => (context.activeTask ? taskAllowedActions(context.activeTask) : EMPTY_TASK_ACTIONS),
    [context.activeTask],
  );
  const noticeText = context.notice || context.controllerState.applyNotice;

  return {
    taskActions,
    changeInputMode,
    dragStart,
    dragEnd,
    activeSlotValue,
    noticeText,
    changeNodeType,
    changeModel,
    changeParameter,
    generate,
  };
}
