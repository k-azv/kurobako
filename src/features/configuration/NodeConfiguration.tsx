import { useContext, useId, useMemo, type ReactElement } from "react";
import type { NodeKind } from "@/components/nodeKinds";
import { type TaskSummary } from "@/mygo";
import { XIcon } from "@/components/ui/icons";
import { NodeNameContext } from "@/features/canvas/contexts";
import type { NodeDraftController } from "./nodeDraftController";
import { type TaskAction, type TaskActionFailure } from "@/lib/taskState";
import {
  useDraftPanelLifecycle,
  useDraftPanelState,
  validationDraftKey,
  type DraftPanelLifecycleResult,
  type DraftPanelStateResult,
} from "./configurationPanelState";
import { useDraftPanelEditing } from "./configurationDraftEditing";
import {
  useDraftPanelReferenceActions,
  type DraftPanelReferenceActionsResult,
} from "./configurationReferenceActions";
import { useDraftPanelActions, type DraftPanelActionsResult } from "./configurationModelActions";
import { ConfigurationOptionsProvider } from "./configurationOptions";
import { ConfigurationReferences } from "./configurationReferences";
import { ConfigurationFooter } from "./configurationFooter";
import { ConfigurationTextReferences } from "./ConfigurationTextReferences";
import { PromptEditor } from "./PromptEditor";
import { ReferencePicker } from "./ReferencePicker";
import { evaluateDraftReadiness, type DraftReadiness } from "./draftReadiness";
import {
  ConfigurationFeedback,
  ConfigurationModeRow,
  ConfigurationTaskFeedback,
  ConfigurationWarningStrip,
  createConfigurationKeyHandler,
  createConfigurationPasteHandler,
  dockStyle,
  handleDockDragOver,
  handleDockDrop,
} from "./configurationPanelView";

export interface SelectedNodeAnchor {
  nodeID: string;
  type: NodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  centerX: number;
  centerY: number;
  drawerBottom?: number;
}

interface NodeConfigurationProps {
  nodeID: string;
  projectID: string;
  anchor: SelectedNodeAnchor;
  controller: NodeDraftController;
  suspended: boolean;
  activeTask?: TaskSummary;
  failureTask: TaskSummary | null;
  taskActionError?: TaskActionFailure;
  taskActionErrorTask?: TaskSummary;
  onTaskActionErrorDismiss?: (taskID: string) => void;
  pendingTaskAction?: TaskAction;
  onTaskAction?: (action: TaskAction, taskID: string) => Promise<void> | void;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  close: () => void;
  closeCanvasLayer: () => void;
  registerPromptEditorFlush?: (flush: (() => void) | null) => void;
  suppressTrackedDraftFailure?: boolean;
}

const EMPTY_PARAMS: Record<string, string> = {};

function ignoreTaskActionErrorDismiss() {}

interface ConfigurationDockContentProps {
  props: NodeConfigurationProps;
  onTaskActionErrorDismiss: (taskID: string) => void;
  targetNodeName: string;
  readiness: DraftReadiness;
  readinessStatusID: string;
  lifecycle: DraftPanelLifecycleResult;
  panelState: DraftPanelStateResult;
  editing: ReturnType<typeof useDraftPanelEditing>;
  references: DraftPanelReferenceActionsResult;
  actions: DraftPanelActionsResult;
}

interface ConfigurationNoticeProps {
  noticeText: string;
  noticeTimer: DraftPanelLifecycleResult["noticeTimer"];
  setNotice: DraftPanelStateResult["setNotice"];
  controller: NodeDraftController;
}

function ConfigurationNotice({
  noticeText,
  noticeTimer,
  setNotice,
  controller,
}: ConfigurationNoticeProps): ReactElement | null {
  if (!noticeText) return null;
  return (
    <div className="configuration-notice" role="status" data-testid="configuration-notice">
      <span>{noticeText}</span>
      <button
        className="configuration-notice-close"
        type="button"
        data-testid="configuration-notice-close"
        aria-label="关闭提示"
        onClick={() => {
          if (noticeTimer.current) {
            clearTimeout(noticeTimer.current);
            noticeTimer.current = undefined;
          }
          setNotice("");
          controller.clearApplyNotice();
        }}
      >
        <XIcon size={10} />
      </button>
    </div>
  );
}

interface ConfigurationPromptWellProps {
  nodeID: string;
  readOnly: boolean;
  draft: DraftPanelStateResult["draft"];
  controllerState: DraftPanelLifecycleResult["controllerState"];
  sources: DraftPanelStateResult["sources"];
  textSlots: DraftPanelReferenceActionsResult["textSlots"];
  promptEditorRef: DraftPanelLifecycleResult["promptEditorRef"];
  removeTextReference: DraftPanelReferenceActionsResult["removeTextReference"];
  editPrompt: (nextPrompt: string) => void;
  flushPrompt: () => void;
}

function ConfigurationPromptWell({
  nodeID,
  readOnly,
  draft,
  controllerState,
  sources,
  textSlots,
  promptEditorRef,
  removeTextReference,
  editPrompt,
  flushPrompt,
}: ConfigurationPromptWellProps): ReactElement {
  return (
    <div className="configuration-prompt-well">
      <ConfigurationTextReferences
        slots={textSlots}
        sources={sources}
        readOnly={readOnly}
        onRemove={removeTextReference}
      />
      <PromptEditor
        ref={promptEditorRef}
        nodeID={nodeID}
        resetKey={`${nodeID}:${controllerState.undoEpoch}:${controllerState.promptEpoch}`}
        value={draft?.prompt ?? ""}
        readOnly={readOnly}
        disabled={!draft}
        onChange={editPrompt}
        onBlur={flushPrompt}
      />
    </div>
  );
}

function ConfigurationDockContent({
  props,
  onTaskActionErrorDismiss,
  targetNodeName,
  readiness,
  readinessStatusID,
  lifecycle,
  panelState,
  editing,
  references,
  actions,
}: ConfigurationDockContentProps): ReactElement {
  const { nodeID, controller, suspended, activeTask, failureTask, suppressTrackedDraftFailure } =
    props;
  const { controllerState } = lifecycle;
  const { draft, readOnly } = panelState;
  return (
    <>
      <ConfigurationTaskFeedback
        activeTask={activeTask}
        failureTask={failureTask}
        taskActions={actions.taskActions}
        pendingTaskAction={props.pendingTaskAction}
        onTaskAction={props.onTaskAction}
        taskActionError={props.taskActionError}
        taskActionErrorTask={props.taskActionErrorTask}
        onTaskActionErrorDismiss={onTaskActionErrorDismiss}
        providerManager={lifecycle.providerManager}
        restoreDockFocus={references.restoreDockFocus}
      />

      <ConfigurationModeRow
        nodeID={nodeID}
        nodeName={targetNodeName}
        model={references.model}
        inputMode={draft?.input_mode}
        hasDraft={Boolean(draft)}
        readOnly={readOnly}
        readiness={readiness}
        changeInputMode={actions.changeInputMode}
        quotaEntries={references.quotaEntries}
      />

      <ConfigurationReferences
        dropHover={panelState.dropHover}
        readOnly={readOnly}
        setDropHover={panelState.setDropHover}
        addBrowserFile={references.addBrowserFile}
        addLocalPath={references.addLocalPath}
        active={lifecycle.active}
        nodeDeleted={lifecycle.nodeDeleted}
        setError={panelState.setError}
        setPickerOpen={panelState.setPickerOpen}
        mediaSlots={references.mediaSlots}
        sensors={references.sensors}
        dragStart={actions.dragStart}
        dragEnd={actions.dragEnd}
        setActiveSlot={panelState.setActiveSlot}
        slotKind={references.slotKind}
        suspended={suspended}
        imageSlots={references.imageSlots}
        roles={references.roles}
        roleKinds={references.roleKinds}
        orderedImageMode={references.orderedImageMode}
        changeReferenceRole={references.changeReferenceRole}
        removeReferenceSlot={references.removeReferenceSlot}
        activeSlotValue={actions.activeSlotValue}
      />

      <ConfigurationPromptWell
        nodeID={nodeID}
        readOnly={readOnly}
        draft={draft}
        controllerState={controllerState}
        sources={panelState.sources}
        textSlots={references.textSlots}
        promptEditorRef={lifecycle.promptEditorRef}
        removeTextReference={references.removeTextReference}
        editPrompt={editing.editPrompt}
        flushPrompt={editing.flushPrompt}
      />

      <ConfigurationNotice
        noticeText={actions.noticeText}
        noticeTimer={lifecycle.noticeTimer}
        setNotice={panelState.setNotice}
        controller={controller}
      />

      <ConfigurationWarningStrip warnings={readiness.warnings} />

      <ConfigurationFeedback
        error={panelState.error}
        failedSaveError={
          suppressTrackedDraftFailure ? undefined : controllerState.failedSave?.error
        }
        failedUndoError={suppressTrackedDraftFailure ? undefined : controllerState.failedUndoError}
      />

      <ConfigurationFooter
        modelPopoverOpen={panelState.modelPopoverOpen}
        setModelPopoverOpen={panelState.setModelPopoverOpen}
        readOnly={readOnly}
        suspended={suspended}
        modelDisplay={references.modelDisplay}
        providerManager={lifecycle.providerManager}
        restoreDockFocus={references.restoreDockFocus}
        models={panelState.models}
        changeModel={actions.changeModel}
        node={panelState.node}
        changeNodeType={actions.changeNodeType}
        footerParameters={references.footerParameters}
        providerID={draft?.provider_id ?? ""}
        modelID={draft?.model_id ?? ""}
        params={draft?.params ?? EMPTY_PARAMS}
        model={references.model}
        mode={references.mode}
        parameterStates={readiness.parameterStates}
        readiness={readiness}
        readinessStatusID={readinessStatusID}
        changeParameter={actions.changeParameter}
        generate={actions.generate}
        submitting={panelState.submitting}
      />
    </>
  );
}

function useConfigurationPanel(props: NodeConfigurationProps) {
  const { nodeID, projectID, anchor, controller, suspended, activeTask, enqueue } = props;
  const nodeNames = useContext(NodeNameContext);
  const lifecycle = useDraftPanelLifecycle({
    nodeID,
    controller,
    enqueue,
    close: props.close,
    closeCanvasLayer: props.closeCanvasLayer,
    suspended,
  });
  const panelState = useDraftPanelState({
    nodeID,
    controllerState: lifecycle.controllerState,
    anchor,
    activeTask,
  });
  const targetNodeName = nodeNames.nameFor(nodeID) ?? panelState.node?.name ?? "";
  const editing = useDraftPanelEditing({
    ...lifecycle,
    ...panelState,
    controller,
    nodeID,
    anchorType: anchor.type,
    suspended,
    registerPromptEditorFlush: props.registerPromptEditorFlush,
  });
  const references = useDraftPanelReferenceActions({
    ...lifecycle,
    ...panelState,
    ...editing,
    anchor,
    controller,
    nodeID,
    projectID,
  });
  const actions = useDraftPanelActions({
    ...lifecycle,
    ...panelState,
    ...editing,
    ...references,
    enqueue,
    controller,
    nodeID,
    activeTask,
  });
  return { lifecycle, panelState, targetNodeName, editing, references, actions };
}

interface PanelReadinessInput {
  nodeID: string;
  controllerState: DraftPanelLifecycleResult["controllerState"];
  panelState: DraftPanelStateResult;
  references: DraftPanelReferenceActionsResult;
}

function usePanelReadiness({
  nodeID,
  controllerState,
  panelState,
  references,
}: PanelReadinessInput): DraftReadiness {
  return useMemo(
    () =>
      evaluateDraftReadiness({
        draft: panelState.draft,
        model: references.model,
        mode: references.mode,
        readOnly: panelState.readOnly,
        submitting: panelState.submitting,
        hasDraftFailure: controllerState.hasFailure,
        textSlotCount: references.textSlots.length,
        moreParamKeys: references.footerParameters.moreGroups.flatMap((group) =>
          group.parameters.map((parameter) => parameter.key),
        ),
        validationIssues: panelState.validationIssues,
        currentDraftKey: validationDraftKey(nodeID, controllerState, panelState.sources),
      }),
    [
      controllerState,
      nodeID,
      panelState.draft,
      panelState.readOnly,
      panelState.sources,
      panelState.submitting,
      panelState.validationIssues,
      references.footerParameters,
      references.mode,
      references.model,
      references.textSlots,
    ],
  );
}

export function NodeConfiguration(props: NodeConfigurationProps): ReactElement {
  const {
    nodeID,
    anchor,
    suspended,
    onTaskActionErrorDismiss = ignoreTaskActionErrorDismiss,
  } = props;
  const { lifecycle, panelState, targetNodeName, editing, references, actions } =
    useConfigurationPanel(props);
  const { controllerState } = lifecycle;
  const { readOnly } = panelState;
  const audio = (panelState.node?.type ?? anchor.type) === "audio";
  const readinessStatusID = useId();
  const readiness = usePanelReadiness({ nodeID, controllerState, panelState, references });

  return (
    <ConfigurationOptionsProvider>
      <aside
        ref={lifecycle.dock}
        className="node-configuration nodrag nowheel"
        role="dialog"
        aria-label="生成配置"
        aria-hidden={suspended}
        inert={suspended}
        data-testid="node-configuration-dock"
        data-node-id={nodeID}
        data-draft-pending={controllerState.pendingCount}
        data-draft-planning={controllerState.planning}
        data-draft-saving={controllerState.saving}
        data-draft-failed={controllerState.hasFailure}
        data-save-attempts={controllerState.saveAttempts}
        data-last-expected-revision={controllerState.lastExpectedRevision}
        data-read-only={readOnly ? "true" : "false"}
        data-placement={references.layout.placement}
        data-audio={audio || undefined}
        data-suspended={suspended}
        data-drawer-transition={panelState.drawerTransition ? "true" : "false"}
        tabIndex={-1}
        style={dockStyle(references.layout, anchor.centerX, audio)}
        onPointerDown={(event) => event.stopPropagation()}
        onWheel={(event) => event.stopPropagation()}
        onDragOver={(event) => handleDockDragOver(event, readOnly)}
        onDrop={(event) => handleDockDrop(event, readOnly)}
        onPaste={createConfigurationPasteHandler({
          readOnly,
          addBrowserFile: references.addBrowserFile,
          addLocalPath: references.addLocalPath,
          sessionID: lifecycle.sessionID,
          isCurrentSession: lifecycle.isCurrentSession,
          setError: panelState.setError,
        })}
        onKeyDown={createConfigurationKeyHandler({
          dock: lifecycle.dock,
          suspended,
          readOnly,
          undo: editing.undo,
          pickerOpen: panelState.pickerOpen,
          setPickerOpen: panelState.setPickerOpen,
          modelPopoverOpen: panelState.modelPopoverOpen,
          setModelPopoverOpen: panelState.setModelPopoverOpen,
          providerManager: lifecycle.providerManager,
          closeCanvasLayerRef: lifecycle.closeCanvasLayerRef,
        })}
      >
        <span id={readinessStatusID} className="sr-only" aria-live="polite">
          {readiness.reason}
        </span>
        <ConfigurationDockContent
          props={props}
          onTaskActionErrorDismiss={onTaskActionErrorDismiss}
          lifecycle={lifecycle}
          panelState={panelState}
          targetNodeName={targetNodeName}
          readiness={readiness}
          readinessStatusID={readinessStatusID}
          editing={editing}
          references={references}
          actions={actions}
        />
        <ReferencePicker
          open={panelState.pickerOpen}
          suspended={suspended}
          projectID={props.projectID}
          targetNodeName={targetNodeName}
          modeLabel={references.modeLabel}
          referenceAdmission={references.referenceAdmission}
          reservedKinds={references.reservedKinds}
          referenceRoleSlots={references.referenceRoleSlots}
          onOpenChange={panelState.setPickerOpen}
          onChoose={references.addAsset}
          onChooseLibraryItem={references.addLibraryItem}
          onChoosePath={references.addLocalPath}
        />
      </aside>
    </ConfigurationOptionsProvider>
  );
}
