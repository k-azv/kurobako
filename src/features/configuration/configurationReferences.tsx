import type { KeyedReferenceSlot } from "@/features/configuration/draftReferenceSlots";
import type { SensorDescriptor, SensorOptions } from "@dnd-kit/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { horizontalListSortingStrategy, SortableContext } from "@dnd-kit/sortable";
import { type DragEvent as ReactDragEvent } from "react";
import { createPortal } from "react-dom";
import { AudioLines, Film, ImageIcon, Plus } from "@/components/ui/icons";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import { formatConfigurationError } from "./ConfigurationControls";
import { SortableReferenceSlot } from "./SortableReferenceSlot";
import { type ReferenceSlot } from "@/mygo";
import { droppedMediaFromDataTransfer, hasDraggedFiles } from "@/features/media/mediaAssets";
import { claimDomFileDrop } from "@/features/media/fileDrop";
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

interface RenderConfigurationReferencesProps {
  dropHover: boolean;
  readOnly: boolean;
  setDropHover: Dispatch<SetStateAction<boolean>>;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string>>;
  acceptedKinds: Set<string>;
  remainingAcceptedKinds: string[];
  referenceError: (kind: string) => string;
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
  changeReferenceRole: (id: string, role: string) => undefined;
  removeReferenceSlot: (id: string) => undefined;
  activeSlotValue: ReferenceSlot | undefined;
}

export function renderConfigurationReferences({
  dropHover,
  readOnly,
  setDropHover,
  addBrowserFile,
  addLocalPath,
  active,
  nodeDeleted,
  setError,
  acceptedKinds,
  remainingAcceptedKinds,
  referenceError,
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
}: RenderConfigurationReferencesProps): React.JSX.Element {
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
          if (acceptedKinds.size > 0 && remainingAcceptedKinds.length === 0) {
            const blockedKind = quotaKinds.find((kind) => acceptedKinds.has(kind));
            if (blockedKind) setError(referenceError(blockedKind));
            return;
          }
          setPickerOpen(true);
        }}
      >
        <Plus size={17} />
      </button>
      {mediaSlots.length ? <span className="slot-divider" aria-hidden="true" /> : null}
      {renderSortableReferenceSlots({
        sensors,
        dragStart,
        dragEnd,
        setActiveSlot,
        mediaSlots,
        slotKind,
        suspended,
        readOnly,
        imageSlots,
        roles,
        roleKinds,
        orderedImageMode,
        changeReferenceRole,
        removeReferenceSlot,
        activeSlotValue,
      })}
    </div>
  );
}

interface RenderSortableReferenceSlotsProps {
  sensors: SensorDescriptor<SensorOptions>[];
  dragStart: (event: DragStartEvent) => void;
  dragEnd: (event: DragEndEvent) => void;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
  mediaSlots: KeyedReferenceSlot[];
  slotKind: (slot: ReferenceSlot) => string;
  suspended: boolean;
  readOnly: boolean;
  imageSlots: KeyedReferenceSlot[];
  roles: string[];
  roleKinds: Record<string, string[]>;
  orderedImageMode: boolean;
  changeReferenceRole: (id: string, role: string) => undefined;
  removeReferenceSlot: (id: string) => undefined;
  activeSlotValue: ReferenceSlot | undefined;
}

function renderSortableReferenceSlots({
  sensors,
  dragStart,
  dragEnd,
  setActiveSlot,
  mediaSlots,
  slotKind,
  suspended,
  readOnly,
  imageSlots,
  roles,
  roleKinds,
  orderedImageMode,
  changeReferenceRole,
  removeReferenceSlot,
  activeSlotValue,
}: RenderSortableReferenceSlotsProps) {
  return (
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
            imageSlotCount={imageSlots.length}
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
  );
}
