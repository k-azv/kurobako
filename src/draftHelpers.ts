import type {
  InputMode,
  ModelCapabilities,
  NodeDraft,
  Parameter,
  ReferenceSlot,
} from "./mygo";

export type ReferenceKindResolver = (
  slot: ReferenceSlot,
) => string | undefined;

export const footerMinimumWidth = 556;
const footerDockChromeWidth = 34;
const footerCompactDockChromeWidth = 26;
const footerNodeTypeChromeWidth = 34;
const footerModelMinimumWidth = 140;
const footerModelChromeWidth = 37;
const footerSubmitWidth = 34;
const footerGap = 5;
const footerCompactGap = 4;
const footerCompactMaxViewportWidth = 760;
const footerMoreWidth = 35;

export function paramStashKey(providerID: string, modelID: string) {
  return `${providerID}|${modelID}`;
}

export function switchModelOrProvider(
  draft: NodeDraft,
  nextModel: ModelCapabilities,
  nextModeID?: string,
  slotKind?: ReferenceKindResolver,
): NodeDraft {
  const inputMode = selectMode(draft, nextModel, nextModeID);
  const mode = nextModel.modes.find((candidate) => candidate.id === inputMode);
  const stash = cloneStash(draft.param_stash);
  stash[paramStashKey(draft.provider_id, draft.model_id)] = {
    ...draft.params,
  };

  const params = resolveParameters(
    draft,
    nextModel,
    mode,
    stash[paramStashKey(nextModel.provider_id, nextModel.id)] ?? {},
  );
  return {
    ...cloneDraft(draft),
    provider_id: nextModel.provider_id,
    provider_name: nextModel.provider_name,
    provider_available: true,
    model_id: nextModel.id,
    model_available: true,
    input_mode: inputMode,
    params,
    param_stash: stash,
    references: mode
      ? remapReferencesForMode(draft.references, mode, slotKind)
      : cloneReferences(draft.references),
  };
}

export function switchInputMode(
  draft: NodeDraft,
  model: ModelCapabilities,
  nextModeID: string,
  slotKind?: ReferenceKindResolver,
): NodeDraft {
  const nextMode = model.modes.find((candidate) => candidate.id === nextModeID);
  return {
    ...cloneDraft(draft),
    input_mode: nextModeID,
    references: nextMode
      ? remapReferencesForMode(draft.references, nextMode, slotKind)
      : cloneReferences(draft.references),
  };
}

export function assessReferenceAddition(
  draft: NodeDraft,
  mode: InputMode,
  newKind: string,
  slotKind?: ReferenceKindResolver,
  reservedPendingKinds: Record<string, number> = {},
): { allowed: true; role: string } | { allowed: false; reason: string } {
  const acceptedKinds = new Set(Object.values(mode.roles).flat());
  if (!acceptedKinds.has(newKind)) {
    return {
      allowed: false,
      reason: "当前输入模式不接受该媒体类型",
    };
  }

  const used = draft.references.filter(
    (slot) => (slotKind?.(slot) ?? inferReferenceKind(slot)) === newKind,
  ).length;
  const maximum = mode.limits[newKind];
  if (
    maximum !== undefined &&
    used + (reservedPendingKinds[newKind] ?? 0) + 1 > maximum
  ) {
    return {
      allowed: false,
      reason: `该输入模式最多支持 ${maximum} 个${kindName(newKind)}参考`,
    };
  }

  const roleCounts = new Map<string, number>();
  const selectedRoles = new Set<string>();
  for (const slot of draft.references) {
    if (!slot.role) continue;
    roleCounts.set(slot.role, (roleCounts.get(slot.role) ?? 0) + 1);
    selectedRoles.add(slot.role);
  }
  const role = Object.keys(mode.roles)
    .sort()
    .find((candidate) =>
      canAssignRole(
        candidate,
        newKind,
        mode,
        roleCounts,
        selectedRoles,
      ),
    );
  if (!role) {
    return { allowed: false, reason: "没有可用的参考角色" };
  }
  return { allowed: true, role };
}

export function partitionFooterParameters(
  model: ModelCapabilities,
  mode: InputMode,
  maxInlineWidthPx: number,
) {
  return partitionFooterParametersWithGap(
    model,
    mode,
    maxInlineWidthPx,
    footerGap,
  );
}

function partitionFooterParametersWithGap(
  model: ModelCapabilities,
  mode: InputMode,
  maxInlineWidthPx: number,
  gap: number,
) {
  const { regular, advanced, effective } = footerParameterGroups(
    model,
    mode,
  );
  const fits = (count: number) => {
    const withMore = advanced.length > 0 || count < regular.length;
    return (
      footerRowWidth(
        model,
        regular.slice(0, count),
        withMore,
        gap,
      ) <= maxInlineWidthPx
    );
  };

  let inlineCount = regular.length;
  if (!fits(inlineCount)) {
    inlineCount = 0;
    while (
      inlineCount < regular.length - 1 &&
      fits(inlineCount + 1)
    ) {
      inlineCount += 1;
    }
  }
  const inline = regular.slice(0, inlineCount);
  const inlineKeys = new Set(inline.map((parameter) => parameter.key));
  return {
    inlineParams: inline,
    moreParams: effective.filter(
      (parameter) => !inlineKeys.has(parameter.key),
    ),
  };
}

/** Returns the dock width available inside the viewport margins. */
export function footerMaxWidth(viewportWidth: number, margin = 16) {
  return Math.max(1, viewportWidth - margin * 2);
}

/**
 * Partitions footer parameters for a viewport using `footerMaxWidth` minus the
 * responsive dock chrome (`26px` and `4px` gap at `<= 760px`, else `34px` and
 * `5px`), clamped to at least `1px`.
 */
export function partitionFooterParametersForViewport(
  model: ModelCapabilities,
  mode: InputMode,
  viewportWidth: number,
  margin = 16,
) {
  const compact = viewportWidth <= footerCompactMaxViewportWidth;
  return partitionFooterParametersWithGap(
    model,
    mode,
    Math.max(
      1,
      footerMaxWidth(viewportWidth, margin) -
        (compact
          ? footerCompactDockChromeWidth
          : footerDockChromeWidth),
    ),
    compact ? footerCompactGap : footerGap,
  );
}

/**
 * Estimates the dock width needed to keep every regular parameter on one
 * line. Advanced parameters only contribute the "more" trigger.
 */
export function footerDesiredWidth(
  model: ModelCapabilities,
  mode: InputMode,
) {
  const { regular, advanced } = footerParameterGroups(model, mode);
  return Math.max(
    footerMinimumWidth,
    footerRowWidth(model, regular, advanced.length > 0) +
      footerDockChromeWidth,
  );
}

function footerRowWidth(
  model: ModelCapabilities,
  parameters: Parameter[],
  withMore: boolean,
  gap = footerGap,
) {
  const itemCount = 2 + parameters.length + (withMore ? 1 : 0) + 1;
  return (
    nodeTypeCapsuleWidth(model.node_kind) +
    modelCapsuleWidth(model) +
    parameters.reduce(
      (total, parameter) => total + parameterCapsuleWidth(parameter),
      0,
    ) +
    (withMore ? footerMoreWidth : 0) +
    gap * (itemCount - 1) +
    footerSubmitWidth
  );
}

function footerParameterGroups(
  model: ModelCapabilities,
  mode: InputMode,
) {
  const effective: Parameter[] = [];
  for (const parameter of model.parameters) {
    const override = mode.parameter_overrides[parameter.key];
    if (override?.disabled) continue;
    effective.push({
      ...parameter,
      options:
        override && override.options.length
          ? override.options
          : parameter.options,
      default: override?.default || parameter.default,
    });
  }
  return {
    regular: effective.filter((parameter) => !parameter.advanced),
    advanced: effective.filter((parameter) => parameter.advanced),
    effective,
  };
}

export function remapReferencesForMode(
  references: ReferenceSlot[],
  mode: InputMode,
  slotKind?: ReferenceKindResolver,
): ReferenceSlot[] {
  if (orderedImageRoles(mode).length) {
    return normalizeOrderedImageReferences(
      references,
      mode,
      slotKind,
    );
  }

  const assigned: (string | undefined)[] = Array.from(
    { length: references.length },
    () => undefined,
  );
  const roleCounts = new Map<string, number>();
  const selectedRoles = new Set<string>();
  const roles = Object.keys(mode.roles).sort();
  const kinds = references.map(
    (slot) => slotKind?.(slot) ?? inferReferenceKind(slot),
  );

  for (const [index, slot] of references.entries()) {
    const kind = kinds[index];
    if (
      kind &&
      slot.role &&
      canAssignRole(
        slot.role,
        kind,
        mode,
        roleCounts,
        selectedRoles,
      )
    ) {
      assignRole(slot.role, index, assigned, roleCounts, selectedRoles);
    }
  }

  for (const requiredPass of [true, false]) {
    for (const [index, kind] of kinds.entries()) {
      if (!kind || assigned[index] !== undefined) continue;
      const role = roles.find((candidate) => {
        const rule = mode.role_rules[candidate];
        if (requiredPass && (roleCounts.get(candidate) ?? 0) >= (rule?.min ?? 0)) {
          return false;
        }
        if (!requiredPass && (rule?.min ?? 0) > 0 &&
            (roleCounts.get(candidate) ?? 0) < (rule?.min ?? 0)) {
          return false;
        }
        return canAssignRole(
          candidate,
          kind,
          mode,
          roleCounts,
          selectedRoles,
        );
      });
      if (role) {
        assignRole(role, index, assigned, roleCounts, selectedRoles);
      }
    }
  }

  return references.map((slot, index) => ({
    ...cloneReference(slot),
    role: assigned[index] ?? slot.role,
  }));
}

export function orderedImageRoles(mode: InputMode) {
  if (mode.roles.reference?.includes("image")) return [];
  const roles = Object.keys(mode.roles).filter(
    (role) => role !== "reference" && mode.roles[role]?.includes("image"),
  );
  const preferred = ["first_frame", "last_frame"].filter((role) =>
    roles.includes(role),
  );
  return [
    ...preferred,
    ...roles.filter((role) => !preferred.includes(role)).sort(),
  ];
}

export function normalizeOrderedImageReferences(
  references: ReferenceSlot[],
  mode: InputMode,
  slotKind?: ReferenceKindResolver,
) {
  const roles = orderedImageRoles(mode);
  const capacity = Math.min(
    roles.length,
    mode.limits.image ?? roles.length,
  );
  let imageIndex = 0;
  return references.map((slot) => {
    const kind = slotKind?.(slot) ?? inferReferenceKind(slot);
    if (kind !== "image") return cloneReference(slot);
    const role =
      imageIndex < capacity ? roles[imageIndex] : "reference";
    imageIndex += 1;
    return { ...cloneReference(slot), role: role ?? "reference" };
  });
}

function canAssignRole(
  role: string,
  kind: string,
  mode: InputMode,
  roleCounts: Map<string, number>,
  selectedRoles: Set<string>,
) {
  const kinds = mode.roles[role];
  if (!kinds?.includes(kind)) return false;
  const rule = mode.role_rules[role];
  if (rule && !rule.kinds.includes(kind)) return false;
  if (rule && rule.max > 0 && (roleCounts.get(role) ?? 0) >= rule.max) {
    return false;
  }
  for (const selected of selectedRoles) {
    if (selected === role) continue;
    const selectedRule = mode.role_rules[selected];
    if (
      rule?.exclusive_with.includes(selected) ||
      selectedRule?.exclusive_with.includes(role)
    ) {
      return false;
    }
  }
  return true;
}

function assignRole(
  role: string,
  index: number,
  assigned: (string | undefined)[],
  roleCounts: Map<string, number>,
  selectedRoles: Set<string>,
) {
  assigned[index] = role;
  roleCounts.set(role, (roleCounts.get(role) ?? 0) + 1);
  selectedRoles.add(role);
}

function inferReferenceKind(slot: ReferenceSlot) {
  const mime = slot.media?.mime_type ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (slot.role === "first_frame" || slot.role === "last_frame") {
    return "image";
  }
  if (slot.kind === "node_reference") return "text";
  return undefined;
}

function kindName(kind: string) {
  switch (kind) {
    case "image":
      return "图片";
    case "video":
      return "视频";
    case "audio":
      return "音频";
    default:
      return kind;
  }
}

function selectMode(
  draft: NodeDraft,
  model: ModelCapabilities,
  requested?: string,
) {
  if (requested && model.modes.some((candidate) => candidate.id === requested)) {
    return requested;
  }
  if (model.modes.some((candidate) => candidate.id === draft.input_mode)) {
    return draft.input_mode;
  }
  return model.modes[0]?.id ?? "";
}

function resolveParameters(
  draft: NodeDraft,
  model: ModelCapabilities,
  mode: InputMode | undefined,
  stashed: Record<string, string>,
) {
  const params: Record<string, string> = {};
  for (const parameter of model.parameters) {
    const override = mode?.parameter_overrides[parameter.key];
    if (override?.disabled) {
      const existing = draft.params[parameter.key];
      if (existing !== undefined) params[parameter.key] = existing;
      continue;
    }
    const options =
      override && override.options.length
        ? override.options
        : parameter.options;
    const stashedValue = stashed[parameter.key];
    if (
      stashedValue !== undefined &&
      validParameterValue(parameter, options, stashedValue)
    ) {
      params[parameter.key] = stashedValue;
      continue;
    }
    const inherited = draft.params[parameter.key];
    if (
      inherited !== undefined &&
      validParameterValue(parameter, options, inherited) &&
      (!parameter.dynamic_options ||
        model.provider_id === draft.provider_id)
    ) {
      params[parameter.key] = inherited;
      continue;
    }
    params[parameter.key] = override?.default || parameter.default;
  }
  return params;
}

function validParameterValue(
  parameter: Parameter,
  options: Parameter["options"],
  value: string,
) {
  if (!value) return false;
  if (!options.length) return parameter.dynamic_options;
  return options.some((option) => option.value === value);
}

function cloneStash(
  stash: Record<string, Record<string, string>> | undefined,
) {
  return Object.fromEntries(
    Object.entries(stash ?? {}).map(([key, values]) => [
      key,
      { ...values },
    ]),
  );
}

function cloneReferences(references: ReferenceSlot[]) {
  return references.map(cloneReference);
}

function cloneReference(slot: ReferenceSlot) {
  return slot.media
    ? { ...slot, media: { ...slot.media } }
    : { ...slot };
}

export function cloneDraft(draft: NodeDraft): NodeDraft {
  return {
    ...draft,
    params: { ...draft.params },
    param_stash: cloneStash(draft.param_stash),
    references: cloneReferences(draft.references),
    errors: [...draft.errors],
    warnings: [...draft.warnings],
  };
}

export function mergeUndoReferences(
  previousReferences: ReferenceSlot[],
  liveReferences: ReferenceSlot[],
  restoreNodeReferences: boolean,
) {
  if (restoreNodeReferences) return cloneReferences(previousReferences);

  const liveNodeReferences = liveReferences.filter(
    (slot) => slot.kind === "node_reference",
  );
  const liveBySource = new Map(
    liveNodeReferences.map((slot) => [slot.source_node_id, slot]),
  );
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

export function referencesDiffer(
  left: ReferenceSlot[],
  right: ReferenceSlot[],
) {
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
  return (
    left.source_node_id !== right.source_node_id ||
    left.asset_id !== right.asset_id
  );
}

function parameterCapsuleWidth(parameter: Parameter) {
  const value =
    parameter.options.find(
      (option) => option.value === parameter.default,
    )?.label ?? (parameter.default || parameter.label);
  const label =
    parameter.kind === "toggle"
      ? `${parameter.label} · ${value}`
      : value;
  const labelWidth = Array.from(label).reduce(
    (width, character) =>
      width + (/^[\u0000-\u00ff]$/.test(character) ? 7 : 12),
    0,
  );
  const chromeWidth = parameterChromeWidth(parameter.kind);
  const maximumWidth =
    parameter.kind === "dynamic_option" ? 112 : 160;
  return Math.min(
    maximumWidth,
    Math.max(38, labelWidth + chromeWidth),
  );
}

function parameterChromeWidth(kind: string) {
  if (kind === "dynamic_option") return 48;
  if (kind === "toggle") return 34;
  return 42;
}

function nodeTypeCapsuleWidth(nodeKind: string) {
  const label =
    { text: "文本", image: "图片", video: "视频", audio: "音频" }[
      nodeKind
    ] ?? "节点";
  return textWidth(label) + footerNodeTypeChromeWidth;
}

function modelCapsuleWidth(model: ModelCapabilities) {
  return Math.max(
    footerModelMinimumWidth,
    textWidth(
      `${model.label} · ${model.provider_name}`,
    ) + footerModelChromeWidth,
  );
}

function textWidth(value: string) {
  const narrowLatin = "iIlftr1 .-:";
  const wideLatin = "MWmw";
  return Array.from(value).reduce((width, character) => {
    if (wideLatin.includes(character)) return width + 9;
    if (narrowLatin.includes(character)) return width + 4;
    return width + (/^[\u0000-\u00ff]$/.test(character) ? 8 : 12);
  }, 0);
}
