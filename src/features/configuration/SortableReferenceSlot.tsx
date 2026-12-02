import { type ReactElement } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { XIcon } from "@/components/ui/icons";
import { SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import { roleLabel } from "@/features/media/mediaAssets";
import type { ReferenceSlot } from "@/mygo";
import { ConfigurationSelect } from "./ConfigurationControls";
import { LinkedReferenceBadge } from "./LinkedReferenceBadge";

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
