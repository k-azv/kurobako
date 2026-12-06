import type {
  DraftReferenceAdmission,
  InputMode,
  ModelCapabilities,
  NodeDraft,
  Parameter,
  ReferenceSlot,
} from "@/mygo";

export interface FooterParameterGroup {
  label: string;
  parameters: Parameter[];
}

export interface FooterParameterPartition {
  inlineParams: Parameter[];
  moreGroups: FooterParameterGroup[];
}

/** 底栏稳定基准宽度；模型名与常规参数数量不改变该宽度 */
export const footerBaseWidth = 640;
export const footerCompactMaxViewportWidth = 760;

const footerCommonGroupLabel = "常用参数";

/**
 * Partitions footer parameters by capability declarations. Above the compact
 * breakpoint `Parameter.Advanced` is the only boundary; at or below it every
 * regular parameter moves into the leading common group of the more popover.
 */
export function partitionFooterParameters(
  model: ModelCapabilities,
  mode: InputMode,
  compact: boolean,
): FooterParameterPartition {
  const effective = effectiveParameters(model, mode);
  const regular = effective.filter((parameter) => !parameter.advanced);
  const advanced = effective.filter((parameter) => parameter.advanced);
  return {
    inlineParams: compact ? [] : regular,
    moreGroups: groupMoreParameters(compact ? regular : [], advanced),
  };
}

/** Returns the dock width available inside the viewport margins. */
export function footerMaxWidth(viewportWidth: number, margin = 16): number {
  return Math.max(1, viewportWidth - margin * 2);
}

/** Returns the stable dock width under the current viewport constraint. */
export function footerDockWidth(viewportWidth: number, margin = 16): number {
  return Math.min(footerMaxWidth(viewportWidth, margin), footerBaseWidth);
}

export function partitionFooterParametersForViewport(
  model: ModelCapabilities,
  mode: InputMode,
  viewportWidth: number,
): FooterParameterPartition {
  return partitionFooterParameters(model, mode, viewportWidth <= footerCompactMaxViewportWidth);
}

function groupMoreParameters(common: Parameter[], advanced: Parameter[]): FooterParameterGroup[] {
  const groups: FooterParameterGroup[] = [];
  const push = (label: string, parameters: Parameter[]) => {
    if (!parameters.length) return;
    const existing = groups.find((group) => group.label === label);
    if (existing) existing.parameters.push(...parameters);
    else groups.push({ label, parameters: [...parameters] });
  };
  push(footerCommonGroupLabel, common);
  for (const parameter of advanced) {
    push(parameter.group?.trim() || footerCommonGroupLabel, [parameter]);
  }
  return groups;
}

function effectiveParameters(model: ModelCapabilities, mode: InputMode): Parameter[] {
  const effective: Parameter[] = [];
  for (const parameter of model.parameters) {
    const override = mode.parameter_overrides[parameter.key];
    if (override?.disabled) continue;
    effective.push({
      ...parameter,
      options: override && override.options.length ? override.options : parameter.options,
      default: override?.default || parameter.default,
    });
  }
  return effective;
}

function cloneStash(stash: Record<string, Record<string, string>> | undefined) {
  return Object.fromEntries(
    Object.entries(stash ?? {}).map(([key, values]) => [key, { ...values }]),
  );
}

function cloneReferences(references: ReferenceSlot[]) {
  return references.map(cloneReference);
}

function cloneReference(slot: ReferenceSlot) {
  return slot.media ? { ...slot, media: { ...slot.media } } : { ...slot };
}

function cloneReferenceAdmission(admission: DraftReferenceAdmission): DraftReferenceAdmission {
  return {
    ready: admission.ready,
    kinds: Object.fromEntries(
      Object.entries(admission.kinds).map(([kind, kindAdmission]) => [kind, { ...kindAdmission }]),
    ),
  };
}

export function cloneDraft(draft: NodeDraft): NodeDraft {
  const clone: NodeDraft = {
    ...draft,
    params: { ...draft.params },
    param_stash: cloneStash(draft.param_stash),
    references: cloneReferences(draft.references),
    errors: [...draft.errors],
    warnings: [...draft.warnings],
  };
  if (draft.reference_admission) {
    clone.reference_admission = cloneReferenceAdmission(draft.reference_admission);
  } else {
    delete clone.reference_admission;
  }
  return clone;
}

export function mergeUndoReferences(
  previousReferences: ReferenceSlot[],
  liveReferences: ReferenceSlot[],
  restoreNodeReferences: boolean,
): ReferenceSlot[] {
  if (restoreNodeReferences) return cloneReferences(previousReferences);

  const liveNodeReferences = liveReferences.filter((slot) => slot.kind === "node_reference");
  const liveBySource = new Map(liveNodeReferences.map((slot) => [slot.source_node_id, slot]));
  const retainedSources = new Set<string>();
  const references: ReferenceSlot[] = [];
  for (const slot of previousReferences) {
    if (slot.kind !== "node_reference") {
      references.push(cloneReference(slot));
      continue;
    }
    const live = liveBySource.get(slot.source_node_id);
    if (!live || retainedSources.has(slot.source_node_id)) continue;
    retainedSources.add(slot.source_node_id);
    references.push(cloneReference(live));
  }
  for (const slot of liveNodeReferences) {
    if (retainedSources.has(slot.source_node_id)) continue;
    retainedSources.add(slot.source_node_id);
    references.push(cloneReference(slot));
  }
  return references;
}

/**
 * 三路合并并发服务端返回与本地在途节点连线：独立素材完全以服务端为准，
 * 仅增量合入本地相较基准新增或断开的节点连线，保留服务端自身连线增删
 */
export function mergeConcurrentNodeReferences(
  serverReferences: ReferenceSlot[],
  baseReferences: ReferenceSlot[],
  liveReferences: ReferenceSlot[],
): ReferenceSlot[] {
  const baseNodeBySource = nodeReferenceMap(baseReferences);
  const liveNodeBySource = nodeReferenceMap(liveReferences);
  const retainedSources = new Set<string>();
  const references: ReferenceSlot[] = [];

  for (const slot of serverReferences) {
    if (slot.kind !== "node_reference") {
      references.push(cloneReference(slot));
      continue;
    }
    const base = baseNodeBySource.get(slot.source_node_id);
    const live = liveNodeBySource.get(slot.source_node_id);
    if (base && !live) {
      continue;
    }
    if (retainedSources.has(slot.source_node_id)) continue;
    retainedSources.add(slot.source_node_id);
    if (live && (!base || referenceFieldsDiffer(base, live))) {
      references.push(cloneReference(live));
    } else {
      references.push(cloneReference(slot));
    }
  }

  for (const [sourceID, live] of liveNodeBySource) {
    if (baseNodeBySource.has(sourceID) || retainedSources.has(sourceID)) continue;
    retainedSources.add(sourceID);
    references.push(cloneReference(live));
  }
  return references;
}

export interface ConcurrentDraftMergeOptions {
  promptEdited: boolean;
  referencesEdited: boolean;
}

/**
 * 独立按提示词编辑增量与节点连线增量合并并发草稿，
 * 避免仅追加或断开连线时把冲突前的旧提示词写回最新修订
 */
export function mergeConcurrentDraft(
  serverDraft: NodeDraft,
  baseReferences: ReferenceSlot[],
  liveDraft: NodeDraft,
  options: ConcurrentDraftMergeOptions,
): NodeDraft {
  return {
    ...cloneDraft(serverDraft),
    prompt: options.promptEdited ? liveDraft.prompt : serverDraft.prompt,
    references: options.referencesEdited
      ? mergeConcurrentNodeReferences(serverDraft.references, baseReferences, liveDraft.references)
      : cloneDraft(serverDraft).references,
  };
}

function nodeReferenceMap(references: ReferenceSlot[]): Map<string, ReferenceSlot> {
  const mapped = new Map<string, ReferenceSlot>();
  for (const slot of references) {
    if (slot.kind === "node_reference") {
      mapped.set(slot.source_node_id, slot);
    }
  }
  return mapped;
}

export function referencesDiffer(left: ReferenceSlot[], right: ReferenceSlot[]): boolean {
  return (
    left.length !== right.length ||
    left.some((slot, index) => {
      const other = right[index];
      return !other || referenceFieldsDiffer(slot, other);
    })
  );
}

function referenceFieldsDiffer(left: ReferenceSlot, right: ReferenceSlot) {
  if (left.kind !== right.kind || left.role !== right.role) return true;
  if (left.kind === "node_reference") {
    return left.source_node_id !== right.source_node_id;
  }
  if (left.kind === "independent_asset") {
    return left.asset_id !== right.asset_id;
  }
  return left.source_node_id !== right.source_node_id || left.asset_id !== right.asset_id;
}

export function modelKey(model: ModelCapabilities): string {
  return `${model.provider_id}\u0000${model.id}`;
}

export function matchesDraftModel(draft: NodeDraft, providerID: string, modelID: string): boolean {
  return draft.provider_id === providerID && draft.model_id === modelID;
}
