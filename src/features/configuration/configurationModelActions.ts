import type { KeyedReferenceSlot } from "@/features/configuration/draftReferenceSlots";
import type { DraftControllerSnapshot } from "@/features/configuration/nodeDraftController";
import type { InputMode } from "@/mygo";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { formatConfigurationError } from "./ConfigurationControls";
import { type PromptEditorHandle } from "./PromptEditor";
import {
  Generation,
  Nodes,
  type DraftReferenceAdmission,
  type DraftSourceFact,
  type ModelCapabilities,
  type Node,
  type NodeDraft,
  type ReferenceSlot,
  type TaskSummary,
} from "@/mygo";
import { translateSubmitError } from "@/lib/errorMessages";
import type { DraftEditOptions, NodeDraftController } from "./nodeDraftController";
import { taskAllowedActions, taskFailureMessage, type TaskAction } from "@/lib/taskState";
import { matchesDraftModel } from "./configurationModelIdentity";
import { quotaKinds } from "./configurationReferences";

interface CreateConfigurationSubmitOptions {
  submittingRef: RefObject<boolean>;
  activeTask: TaskSummary | undefined;
  promptEditorRef: RefObject<PromptEditorHandle | null>;
  readOnlyRef: RefObject<boolean>;
  setSubmitting: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
  setValidationIssues: Dispatch<SetStateAction<{ errors: string[]; warnings: string[] }>>;
  controller: NodeDraftController;
  current: RefObject<NodeDraft | undefined>;
  sources: Record<string, Node>;
  nodeID: string;
  closeIfMissingNode: (cause: unknown) => boolean;
}

function createConfigurationSubmit({
  submittingRef,
  activeTask,
  promptEditorRef,
  readOnlyRef,
  setSubmitting,
  setError,
  setSubmitBlockedByDraftFailure,
  setValidationIssues,
  controller,
  current,
  sources,
  nodeID,
  closeIfMissingNode,
}: CreateConfigurationSubmitOptions) {
  const generate = async () => {
    if (submittingRef.current || activeTask) return;
    promptEditorRef.current?.flushPendingComposition();
    submittingRef.current = true;
    readOnlyRef.current = true;
    setSubmitting(true);
    setError("");
    setSubmitBlockedByDraftFailure(false);
    setValidationIssues({ errors: [], warnings: [] });
    try {
      try {
        await controller.flush();
      } catch (cause) {
        if (controller.snapshot.hasFailure) {
          setSubmitBlockedByDraftFailure(true);
        } else {
          setError(formatConfigurationError(cause));
        }
        return;
      }
      const value = controller.effectiveDraft() ?? current.current;
      if (!value) {
        setValidationIssues({
          errors: ["请选择可用的服务商与模型"],
          warnings: [],
        });
        return;
      }
      const sourceFacts: Record<string, DraftSourceFact> = {};
      for (const [sourceID, source] of Object.entries(sources)) {
        sourceFacts[sourceID] = {
          type: source.type,
          current_asset_id: source.current_asset_id,
        };
      }
      const result = await Nodes.validateNodeDraft(nodeID, {
        draft: value,
        sources: sourceFacts,
      });
      setValidationIssues({
        errors: result.errors.map((issue) => issue.message),
        warnings: result.warnings.map((issue) => issue.message),
      });
      if (!result.valid) return;
      await Nodes.submitNodeTask(nodeID);
    } catch (cause) {
      if (closeIfMissingNode(cause)) return;
      setError(translateSubmitError(cause));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };
  return { generate };
}

interface CreateConfigurationModelActionsOptions {
  readOnlyRef: RefObject<boolean>;
  node: Node | undefined;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  controller: NodeDraftController;
  nodeID: string;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setNode: Dispatch<SetStateAction<Node | undefined>>;
  setModels: Dispatch<SetStateAction<ModelCapabilities[]>>;
  setDraft: (value: NodeDraft | undefined) => void;
  setError: Dispatch<SetStateAction<string>>;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
  closeIfMissingNode: (cause: unknown) => boolean;
  current: RefObject<NodeDraft | undefined>;
  modelsRef: RefObject<ModelCapabilities[]>;
  snapshotSourceTypes: () => Record<string, string>;
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  reportDraftEditError: (cause: unknown) => void;
  resolveDraftMode: (targetDraft: NodeDraft) => {
    model: ModelCapabilities | undefined;
    mode: InputMode | undefined;
  };
}

function createConfigurationModelActions({
  readOnlyRef,
  node,
  enqueue,
  controller,
  nodeID,
  active,
  nodeDeleted,
  setNode,
  setModels,
  setDraft,
  setError,
  setSubmitBlockedByDraftFailure,
  closeIfMissingNode,
  current,
  modelsRef,
  snapshotSourceTypes,
  runDraftEdit,
  reportDraftEditError,
  resolveDraftMode,
}: CreateConfigurationModelActionsOptions) {
  const changeNodeType = (kind: string) => {
    if (readOnlyRef.current) return;
    if (!node || node.type_locked || node.type === kind) return;
    void enqueue(async () => {
      try {
        await controller.flush();
        const changed = await Nodes.changeNodeType(nodeID, kind);
        if (!active.current || nodeDeleted.current) return;
        setNode(changed);
        setModels([]);
        setDraft(undefined);
        const [available, nextDraft] = await Promise.all([
          Generation.listModels(changed.type),
          Nodes.getNodeDraft(nodeID),
        ]);
        if (!active.current || nodeDeleted.current) return;
        setModels(available);
        controller.reset(nextDraft);
        setDraft(nextDraft);
        setError("");
        setSubmitBlockedByDraftFailure(false);
      } catch (cause) {
        if (!active.current || nodeDeleted.current) return;
        if (closeIfMissingNode(cause)) return;
        setError(formatConfigurationError(cause));
      }
    }).catch(() => {});
  };

  const changeModel = (providerID: string, modelID: string) => {
    const value = controller.effectiveDraft() ?? current.current;
    const nextModel = modelsRef.current.find(
      (candidate) => candidate.provider_id === providerID && candidate.id === modelID,
    );
    if (!value || !nextModel || !active.current || nodeDeleted.current || readOnlyRef.current) {
      return;
    }
    const sourceTypes = snapshotSourceTypes();
    void runDraftEdit(
      (base) =>
        Nodes.planNodeDraftEdit(nodeID, {
          operation: "switch_model",
          draft: base,
          source_types: sourceTypes,
          provider_id: providerID,
          model_id: modelID,
        }),
      { restoreNodeReferences: false },
    ).catch(reportDraftEditError);
  };

  const changeInputMode = (nextModeID: string) => {
    const value = controller.effectiveDraft() ?? current.current;
    const currentModel = value ? resolveDraftMode(value).model : undefined;
    if (!value || !currentModel || !active.current || nodeDeleted.current || readOnlyRef.current) {
      return;
    }
    const expectedProviderID = value.provider_id;
    const expectedModelID = value.model_id;
    const sourceTypes = snapshotSourceTypes();
    void runDraftEdit(
      (base) =>
        Nodes.planNodeDraftEdit(nodeID, {
          operation: "switch_input_mode",
          draft: base,
          source_types: sourceTypes,
          target_mode_id: nextModeID,
        }),
      {
        accepts: (base) => matchesDraftModel(base, expectedProviderID, expectedModelID),
        mergeStrategy: "input_mode_switch",
        restoreNodeReferences: false,
      },
    ).catch(reportDraftEditError);
  };

  const changeParameter = (key: string, value: string) => {
    const currentDraft = controller.effectiveDraft() ?? current.current;
    if (!currentDraft) return;
    void runDraftEdit(
      (base) => ({
        ...base,
        params: { ...base.params, [key]: value },
      }),
      {
        accepts: (base) => matchesDraftModel(base, currentDraft.provider_id, currentDraft.model_id),
      },
    ).catch(reportDraftEditError);
  };
  return { changeInputMode, changeNodeType, changeModel, changeParameter };
}

interface CreateDraftPanelActionsInput {
  readOnlyRef: RefObject<boolean>;
  node: Node | undefined;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  controller: NodeDraftController;
  nodeID: string;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setNode: Dispatch<SetStateAction<Node | undefined>>;
  setModels: Dispatch<SetStateAction<ModelCapabilities[]>>;
  setDraft: (value: NodeDraft | undefined) => void;
  setError: Dispatch<SetStateAction<string>>;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
  closeIfMissingNode: (cause: unknown) => boolean;
  current: RefObject<NodeDraft | undefined>;
  modelsRef: RefObject<ModelCapabilities[]>;
  snapshotSourceTypes: () => Record<string, string>;
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  reportDraftEditError: (cause: unknown) => void;
  resolveDraftMode: (targetDraft: NodeDraft) => {
    model: ModelCapabilities | undefined;
    mode: InputMode | undefined;
  };
  submittingRef: RefObject<boolean>;
  activeTask: TaskSummary | undefined;
  promptEditorRef: RefObject<PromptEditorHandle | null>;
  setSubmitting: Dispatch<SetStateAction<boolean>>;
  setValidationIssues: Dispatch<SetStateAction<{ errors: string[]; warnings: string[] }>>;
  sources: Record<string, Node>;
  readOnly: boolean;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
  reorder: (fromID: string, toID: string) => void;
  activeSlot: string | null;
  keyedDraftReferences: KeyedReferenceSlot[];
  mediaSlots: KeyedReferenceSlot[];
  slotKind: (slot: ReferenceSlot) => string;
  referenceAdmission: DraftReferenceAdmission | undefined;
  failureTask: TaskSummary | null;
  notice: string;
  controllerState: DraftControllerSnapshot;
}

interface DraftPanelActionsResult {
  taskActions: TaskAction[];
  changeInputMode: (nextModeID: string) => void;
  quotaEntries: { kind: "image" | "video" | "audio"; used: number; maximum: number }[];
  dragStart: (event: DragStartEvent) => void;
  dragEnd: (event: DragEndEvent) => void;
  imageSlots: KeyedReferenceSlot[];
  activeSlotValue: ReferenceSlot | undefined;
  noticeText: string;
  failureMessage: string;
  changeNodeType: (kind: string) => void;
  changeModel: (providerID: string, modelID: string) => void;
  changeParameter: (key: string, value: string) => void;
  generate: () => Promise<void>;
}

export function createDraftPanelActions(
  context: CreateDraftPanelActionsInput,
): DraftPanelActionsResult {
  const {
    readOnly,
    setActiveSlot,
    reorder,
    activeSlot,
    keyedDraftReferences,
    mediaSlots,
    slotKind,
    controller,
    referenceAdmission,
    activeTask,
    failureTask,
    notice,
    controllerState,
  } = context;

  const { changeInputMode, changeNodeType, changeModel, changeParameter } =
    createConfigurationModelActions(context);

  const { generate } = createConfigurationSubmit(context);

  const dragStart = (event: DragStartEvent) => {
    if (readOnly) return;
    setActiveSlot(String(event.active.id));
  };
  const dragEnd = (event: DragEndEvent) => {
    setActiveSlot(null);
    if (!readOnly && event.over) {
      reorder(String(event.active.id), String(event.over.id));
    }
  };

  const activeSlotValue =
    activeSlot === null
      ? undefined
      : keyedDraftReferences.find(({ id }) => id === activeSlot)?.slot;
  const imageSlots = mediaSlots.filter(({ slot }) => slotKind(slot) === "image");
  const reservedKinds = controller.reservedKinds();
  const quotaEntries = quotaKinds.flatMap((kind) => {
    const kindAdmission = referenceAdmission?.kinds[kind];
    if (!referenceAdmission?.ready || !kindAdmission?.has_limit || kindAdmission.limit <= 0) {
      return [];
    }
    return [
      {
        kind,
        used: kindAdmission.used + (reservedKinds[kind] ?? 0),
        maximum: kindAdmission.limit,
      },
    ];
  });
  const taskActions = activeTask ? taskAllowedActions(activeTask) : [];
  const failureMessage = activeTask ? "" : taskFailureMessage(failureTask);
  const noticeText = notice || controllerState.applyNotice;
  return {
    taskActions,
    changeInputMode,
    quotaEntries,
    dragStart,
    dragEnd,
    imageSlots,
    activeSlotValue,
    noticeText,
    failureMessage,
    changeNodeType,
    changeModel,
    changeParameter,
    generate,
  };
}
