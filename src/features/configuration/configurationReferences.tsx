import type { SensorDescriptor, SensorOptions } from "@dnd-kit/core";
import type {
  Dispatch,
  DragEvent as ReactDragEvent,
  ReactElement,
  RefObject,
  SetStateAction,
} from "react";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { memo } from "react";
import { createPortal } from "react-dom";
import { AudioLines, Film, ImageIcon, Link, Plus, XIcon } from "@/components/ui/icons";
import { SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  api,
  uploadPendingMedia,
  type Asset,
  type NodeDraft,
  type PlanNodeDraftEditRequest,
  type ReferenceSlot,
} from "@/api/client";
import { enqueueEntityWrite } from "@/api/useEntityWriter";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import {
  droppedMediaFromDataTransfer,
  hasDraggedFiles,
  mediaKindFromFile,
  mediaKindFromPath,
  roleLabel,
} from "@/features/media/mediaAssets";
import { claimDomFileDrop } from "@/features/media/fileDrop";
import { ConfigurationSelect, formatConfigurationError } from "./ConfigurationControls";
import { referenceKindRejection } from "./draftFormHelpers";

export const quotaKinds = ["image", "video", "audio"] as const;
type QuotaKind = (typeof quotaKinds)[number];

export const quotaIcons = {
  image: ImageIcon,
  video: Film,
  audio: AudioLines,
};

export const quotaLabels: Record<QuotaKind, string> = {
  image: "图片参考",
  video: "视频参考",
  audio: "音频参考",
};

export class ReferenceAdmissionRejectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReferenceAdmissionRejectionError";
  }
}

export interface ReferenceSlotKeyEntry {
  id: string;
  identity: string;
}

export interface KeyedReferenceSlot extends ReferenceSlotKeyEntry {
  slot: ReferenceSlot;
  index: number;
}

export type ReferenceSlotEditCommand =
  | { kind: "set_role"; id: string; role: string }
  | { kind: "remove_slot"; id: string }
  | { kind: "remove_text"; sourceNodeID: string }
  | { kind: "reorder"; fromID: string; toID: string };

export interface PlannedReferenceSlotEdit {
  request: PlanNodeDraftEditRequest;
  nextEntries: ReferenceSlotKeyEntry[];
}

export interface ReferenceSlotPlanContext {
  isTextReference: (slot: ReferenceSlot) => boolean;
  sourceTypes: Record<string, string>;
}

export class DraftReferenceSlotTracker {
  private next = 0;
  private entries: ReferenceSlotKeyEntry[] = [];
  // 仅由 planEdit 写入当前规划键表，并在 sync 提交后清空，不随推演在途的普通 resolve() 被清除
  private reserved: ReferenceSlotKeyEntry[] = [];
  private readonly bySlot = new WeakMap<ReferenceSlot, string>();

  resolve(references: ReferenceSlot[]): KeyedReferenceSlot[] {
    return this.computeKeys(references, true);
  }

  canApply(
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    isTextReference: (slot: ReferenceSlot) => boolean,
  ): boolean {
    return (
      this.buildEdit(base, this.inspectKeys(base.references), command, {
        isTextReference,
        sourceTypes: {},
      }) !== undefined
    );
  }

  planEdit(
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    context: ReferenceSlotPlanContext,
  ): PlannedReferenceSlotEdit | undefined {
    if (!this.canApply(base, command, context.isTextReference)) {
      return undefined;
    }
    return this.buildEdit(base, this.resolveForPlan(base.references), command, context);
  }

  sync(applied: NodeDraft, entries: ReferenceSlotKeyEntry[], live?: NodeDraft): void {
    if (!entriesMatchReferences(applied.references, entries)) return;
    this.entries = entries.map((entry) => ({ ...entry }));
    this.reserved = [];
    const bind = (references: ReferenceSlot[]): void => {
      if (!entriesMatchReferences(references, entries)) return;
      references.forEach((reference, index) => {
        this.bySlot.set(reference, entries[index]!.id);
      });
    };
    bind(applied.references);
    if (live) bind(live.references);
  }

  private buildEdit(
    base: NodeDraft,
    baseEntries: ReadonlyArray<KeyedReferenceSlot>,
    command: ReferenceSlotEditCommand,
    context: ReferenceSlotPlanContext,
  ): PlannedReferenceSlotEdit | undefined {
    switch (command.kind) {
      case "set_role": {
        if (!command.id) return undefined;
        const baseIndex = baseEntries.findIndex((entry) => entry.id === command.id);
        if (baseIndex < 0) return undefined;
        return {
          nextEntries: stripSlotEntries(baseEntries),
          request: {
            operation: "set_reference_role",
            draft: base,
            source_types: context.sourceTypes,
            slot_index: baseIndex,
            role: command.role,
          },
        };
      }
      case "remove_slot":
        if (!command.id) return undefined;
        return buildRemoveSlotEdit(
          base,
          baseEntries,
          baseEntries.findIndex((entry) => entry.id === command.id),
          context.sourceTypes,
        );
      case "remove_text":
        return buildRemoveSlotEdit(
          base,
          baseEntries,
          baseEntries.findIndex(({ slot }) => isMatchingTextReference(slot, command.sourceNodeID)),
          context.sourceTypes,
        );
      case "reorder": {
        if (!command.fromID || !command.toID) return undefined;
        const baseMediaEntries = baseEntries.filter(({ slot }) => !context.isTextReference(slot));
        const baseFrom = baseMediaEntries.findIndex(({ id }) => id === command.fromID);
        const baseTo = baseMediaEntries.findIndex(({ id }) => id === command.toID);
        if (baseFrom < 0 || baseTo < 0) return undefined;
        const positions = baseMediaEntries.map(({ index }) => index);
        const order = arrayMove(positions, baseFrom, baseTo);
        const reorderedEntries = [...baseEntries];
        positions.forEach((position, index) => {
          reorderedEntries[position] = baseEntries[order[index]!]!;
        });
        return {
          nextEntries: stripSlotEntries(reorderedEntries),
          request: {
            operation: "reorder_references",
            draft: base,
            source_types: context.sourceTypes,
            from_slot_index: baseMediaEntries[baseFrom]!.index,
            to_slot_index: baseMediaEntries[baseTo]!.index,
          },
        };
      }
    }
  }

  private inspectKeys(references: ReferenceSlot[]): KeyedReferenceSlot[] {
    return this.computeKeys(references, false);
  }

  private resolveForPlan(references: ReferenceSlot[]): KeyedReferenceSlot[] {
    return this.computeKeys(references, true, true);
  }

  private computeKeys(
    references: ReferenceSlot[],
    commit: boolean,
    recordAsReserved = false,
  ): KeyedReferenceSlot[] {
    const claimed = new Set<string>();
    const directIDs = references.map((slot) => {
      const existing = this.bySlot.get(slot);
      if (existing) claimed.add(existing);
      return existing;
    });
    const queued = new Set<string>(claimed);
    const preferReserved =
      this.reserved.length > 0 && entriesMatchReferences(references, this.reserved);
    const primaryPending = collectUnclaimedKeys(
      preferReserved ? this.reserved : this.entries,
      queued,
    );
    const fallbackPending = collectUnclaimedKeys(
      preferReserved ? this.entries : this.reserved,
      queued,
    );
    const entries = references.map((slot, index) => {
      const identity = referenceSlotIdentity(slot);
      const matched =
        directIDs[index] ??
        primaryPending.get(identity)?.shift() ??
        fallbackPending.get(identity)?.shift();
      const id = matched ?? (commit ? `reference-slot-${++this.next}` : "");
      if (commit) {
        this.bySlot.set(slot, id);
      }
      return { id, identity, slot, index };
    });
    if (commit) {
      const committed = stripSlotEntries(entries);
      this.entries = committed;
      if (recordAsReserved) {
        this.reserved = committed;
      }
    }
    return entries;
  }
}

function collectUnclaimedKeys(
  source: ReadonlyArray<ReferenceSlotKeyEntry>,
  excludedIDs: Set<string>,
): Map<string, string[]> {
  const byIdentity = new Map<string, string[]>();
  for (const entry of source) {
    if (excludedIDs.has(entry.id)) continue;
    excludedIDs.add(entry.id);
    const ids = byIdentity.get(entry.identity) ?? [];
    ids.push(entry.id);
    byIdentity.set(entry.identity, ids);
  }
  return byIdentity;
}

function isMatchingTextReference(slot: ReferenceSlot, sourceNodeID: string): boolean {
  return slot.kind === "node_reference" && slot.source_node_id === sourceNodeID;
}

function buildRemoveSlotEdit(
  base: NodeDraft,
  baseEntries: ReadonlyArray<KeyedReferenceSlot>,
  baseIndex: number,
  sourceTypes: Record<string, string>,
): PlannedReferenceSlotEdit | undefined {
  if (baseIndex < 0) return undefined;
  return {
    nextEntries: stripSlotEntries(baseEntries.filter((_entry, index) => index !== baseIndex)),
    request: {
      operation: "remove_reference",
      draft: base,
      source_types: sourceTypes,
      slot_index: baseIndex,
    },
  };
}

function entriesMatchReferences(
  references: ReadonlyArray<ReferenceSlot>,
  entries: ReadonlyArray<ReferenceSlotKeyEntry>,
): boolean {
  return (
    references.length === entries.length &&
    references.every(
      (reference, index) => referenceSlotIdentity(reference) === entries[index]!.identity,
    )
  );
}

function stripSlotEntries(entries: ReadonlyArray<ReferenceSlotKeyEntry>): ReferenceSlotKeyEntry[] {
  return entries.map(({ id, identity }) => ({ id, identity }));
}

function referenceSlotIdentity(slot: ReferenceSlot): string {
  return JSON.stringify([slot.kind, slot.source_node_id, slot.asset_id]);
}

// ---- Go pending 上传与本地路径导入参考素材 ----

export interface ReferenceUploadContext {
  projectID: string;
  nodeID: string;
  draft: NodeDraft;
  sourceTypes: Record<string, string>;
  isStillWritable: () => boolean;
}

async function assertReferenceAdmission(
  context: ReferenceUploadContext,
  kind: string,
): Promise<void> {
  const localRejection = referenceKindRejection(context.draft.reference_admission, kind);
  if (localRejection) {
    throw new ReferenceAdmissionRejectionError(localRejection);
  }
  const assessment = await api.nodes.assessDraftReferenceAdmission(context.nodeID, {
    draft: context.draft,
    source_types: context.sourceTypes,
    kind,
  });
  if (!assessment.allowed) {
    throw new ReferenceAdmissionRejectionError(assessment.reason || "当前输入模式不接受该媒体类型");
  }
}

async function attachUploadedReference(
  nodeID: string,
  sourceTypes: Record<string, string>,
  uploaded: Asset,
): Promise<NodeDraft> {
  return enqueueEntityWrite(nodeID, async () => {
    const latest = await api.nodes.getNodeDraft(nodeID);
    const planned = await api.nodes.planNodeDraftEdit(nodeID, {
      operation: "add_independent_asset",
      draft: latest,
      source_types: sourceTypes,
      asset_id: uploaded.id,
      kind: uploaded.kind,
    });
    return api.nodes.updateNodeConfig(nodeID, {
      references: planned.references,
    });
  });
}

export async function uploadReferenceBrowserFile(
  context: ReferenceUploadContext,
  file: File,
): Promise<NodeDraft | undefined> {
  const kind = mediaKindFromFile(file);
  if (!kind) {
    throw new Error("无法识别媒体类型");
  }
  await assertReferenceAdmission(context, kind);
  if (!context.isStillWritable()) return undefined;

  const pending = await api.assets.beginPendingUpload(context.projectID, kind, file.name);
  let ready: Asset;
  try {
    ready = await uploadPendingMedia(pending.id, file);
  } catch (cause) {
    await api.assets.failPendingUpload(pending.id).catch(() => {});
    throw cause;
  }

  try {
    return await attachUploadedReference(context.nodeID, context.sourceTypes, ready);
  } catch (cause) {
    await api.assets.deleteAsset(ready.id).catch(() => {});
    throw cause;
  }
}

export async function importReferenceLocalPath(
  context: ReferenceUploadContext,
  path: string,
): Promise<NodeDraft | undefined> {
  const guessedKind = mediaKindFromPath(path);
  if (guessedKind) {
    await assertReferenceAdmission(context, guessedKind);
    if (!context.isStillWritable()) return undefined;
  }
  const imported = await api.assets.importMediaFile(context.projectID, path);
  try {
    return await attachUploadedReference(context.nodeID, context.sourceTypes, imported);
  } catch (cause) {
    await api.assets.deleteAsset(imported.id).catch(() => {});
    throw cause;
  }
}

// ---- Reference Slot Components ----

export function LinkedReferenceBadge({
  kind,
}: {
  kind: ReferenceSlot["kind"];
}): ReactElement | null {
  if (kind !== "node_reference") return null;
  return (
    <span className="configuration-linked-reference" role="img" aria-label="画布连线引用">
      <Link size={10} aria-hidden="true" />
    </span>
  );
}

export interface SortableReferenceSlotProps {
  id: string;
  number: number;
  slot: ReferenceSlot;
  kind: string;
  suspended: boolean;
  readOnly: boolean;
  imageOrdinal: number;
  roles: string[];
  roleKinds: Record<string, string[]>;
  orderedImageMode: boolean;
  onRoleChange: (role: string) => void;
  onRemove: () => void;
}

export function SortableReferenceSlot({
  id,
  number,
  slot,
  kind,
  suspended,
  readOnly,
  imageOrdinal,
  roles,
  roleKinds,
  orderedImageMode,
  onRoleChange,
  onRemove,
}: SortableReferenceSlotProps): ReactElement {
  const sortable = useSortable({ id, disabled: readOnly });
  const compatibleRoles = roles.filter(
    (role) => role === slot.role || roleKinds[role]?.includes(kind),
  );
  const chooseRole = !orderedImageMode && compatibleRoles.length > 1;
  const dedicatedImageRole =
    orderedImageMode &&
    kind === "image" &&
    (slot.role === "first_frame" || slot.role === "last_frame");
  const label =
    kind === "image" && !dedicatedImageRole ? `图${imageOrdinal}` : roleLabel(slot.role);
  return (
    <article
      ref={sortable.setNodeRef}
      className={`reference-slot${sortable.isDragging ? " is-dragging" : ""}${
        readOnly ? " is-readonly" : ""
      }`}
      data-testid={`reference-slot-${number}`}
      data-slot-asset={slot.asset_id}
      aria-label={`参考素材 ${number}`}
      {...sortable.attributes}
      {...sortable.listeners}
      tabIndex={readOnly ? -1 : 0}
      aria-disabled={readOnly || undefined}
      style={{
        transform: CSS.Transform.toString(sortable.transform),
        transition: sortable.transition,
      }}
    >
      <div className="reference-slot-visual">
        <MediaAssetVisual
          kind={kind}
          media={slot.media}
          name={slot.media?.name}
          mode={kind === "image" ? "thumbnail" : "icon"}
        />
        <LinkedReferenceBadge kind={slot.kind} />
      </div>
      <div className="reference-slot-caption">
        {chooseRole ? (
          <ConfigurationSelect
            suspended={suspended}
            items={compatibleRoles.map((role) => ({
              value: role,
              label: roleLabel(role),
            }))}
            value={slot.role}
            disabled={readOnly}
            onValueChange={(value) => {
              if (typeof value === "string") onRoleChange(value);
            }}
          >
            <SelectTrigger
              className="reference-slot-role"
              data-testid={`reference-slot-${number}-role`}
              aria-label={`参考素材 ${number} 用途`}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <SelectValue>{(value) => roleLabel(String(value ?? ""))}</SelectValue>
            </SelectTrigger>
            <SelectContent finalFocus={!suspended}>
              {compatibleRoles.map((role) => (
                <SelectItem key={role} value={role}>
                  {roleLabel(role)}
                </SelectItem>
              ))}
            </SelectContent>
          </ConfigurationSelect>
        ) : (
          <span className="reference-slot-role-label">{label}</span>
        )}
      </div>
      <button
        className="reference-slot-remove"
        type="button"
        aria-label={`移除参考素材 ${number}`}
        title="移除参考素材"
        disabled={readOnly}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onRemove}
      >
        <XIcon size={10} />
      </button>
    </article>
  );
}

export interface ConfigurationReferencesProps {
  dropHover: boolean;
  readOnly: boolean;
  setDropHover: Dispatch<SetStateAction<boolean>>;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string>>;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  mediaSlots: KeyedReferenceSlot[];
  sensors: SensorDescriptor<SensorOptions>[];
  dragStart: (event: DragStartEvent) => void;
  dragEnd: (event: DragEndEvent) => void;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
  slotKind: (slot: ReferenceSlot) => string;
  suspended: boolean;
  imageSlots: KeyedReferenceSlot[];
  roles: string[];
  roleKinds: Record<string, string[]>;
  orderedImageMode: boolean;
  changeReferenceRole: (id: string, role: string) => void;
  removeReferenceSlot: (id: string) => void;
  activeSlotValue: ReferenceSlot | undefined;
}

export const ConfigurationReferences = memo(function ConfigurationReferences({
  dropHover,
  readOnly,
  setDropHover,
  addBrowserFile,
  addLocalPath,
  active,
  nodeDeleted,
  setError,
  setPickerOpen,
  mediaSlots,
  sensors,
  dragStart,
  dragEnd,
  setActiveSlot,
  slotKind,
  suspended,
  imageSlots,
  roles,
  roleKinds,
  orderedImageMode,
  changeReferenceRole,
  removeReferenceSlot,
  activeSlotValue,
}: ConfigurationReferencesProps): React.JSX.Element {
  return (
    <div
      className={`configuration-slots${dropHover ? " is-drop-hover" : ""}`}
      onDragOver={(event) => {
        if (hasDraggedFiles(event.dataTransfer)) {
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = readOnly ? "none" : "copy";
          if (!readOnly) setDropHover(true);
          return;
        }
        if (!readOnly) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) {
          return;
        }
        setDropHover(false);
      }}
      onDrop={(event: ReactDragEvent<HTMLDivElement>) => {
        if (readOnly) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        const dropped = droppedMediaFromDataTransfer(event.dataTransfer);
        if (!dropped) {
          if (hasDraggedFiles(event.dataTransfer)) {
            event.preventDefault();
            event.stopPropagation();
            setDropHover(false);
          }
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setDropHover(false);
        if (!claimDomFileDrop(event.nativeEvent, [dropped.name])) {
          return;
        }
        if (dropped.kind === "file") {
          void addBrowserFile(dropped.file);
          return;
        }
        void addLocalPath(dropped.path).catch((cause) => {
          if (active.current && !nodeDeleted.current) {
            setError(formatConfigurationError(cause));
          }
        });
      }}
    >
      <button
        className="reference-slot-add"
        type="button"
        aria-label="添加参考素材"
        title="添加参考素材"
        disabled={readOnly}
        onClick={() => {
          setPickerOpen(true);
        }}
      >
        <Plus size={17} />
      </button>
      {mediaSlots.length ? <span className="slot-divider" aria-hidden="true" /> : null}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={dragStart}
        onDragEnd={dragEnd}
        onDragCancel={() => setActiveSlot(null)}
      >
        <SortableContext
          items={mediaSlots.map(({ id }) => id)}
          strategy={horizontalListSortingStrategy}
        >
          {mediaSlots.map(({ slot, id }, position) => (
            <SortableReferenceSlot
              key={id}
              id={id}
              number={position + 1}
              slot={slot}
              kind={slotKind(slot)}
              suspended={suspended}
              readOnly={readOnly}
              imageOrdinal={imageSlots.findIndex(({ id: candidateID }) => candidateID === id) + 1}
              roles={roles}
              roleKinds={roleKinds}
              orderedImageMode={orderedImageMode}
              onRoleChange={(role) => changeReferenceRole(id, role)}
              onRemove={() => removeReferenceSlot(id)}
            />
          ))}
        </SortableContext>
        {createPortal(
          <DragOverlay style={{ zIndex: 95 }} dropAnimation={null}>
            {activeSlotValue ? (
              <div className="reference-slot-drag-overlay">
                <MediaAssetVisual
                  kind={slotKind(activeSlotValue)}
                  media={activeSlotValue.media}
                  name={activeSlotValue.media?.name}
                  mode={slotKind(activeSlotValue) === "image" ? "thumbnail" : "icon"}
                />
              </div>
            ) : null}
          </DragOverlay>,
          document.body,
        )}
      </DndContext>
    </div>
  );
});
