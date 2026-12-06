import { memo, type ReactElement } from "react";
import { XIcon } from "@/components/ui/icons";
import type { Node } from "@/mygo";
import type { KeyedReferenceSlot } from "./draftReferenceSlots";
import { LinkedReferenceBadge } from "./LinkedReferenceBadge";

interface ConfigurationTextReferencesProps {
  slots: KeyedReferenceSlot[];
  sources: Record<string, Node>;
  readOnly: boolean;
  onRemove: (sourceNodeID: string) => void;
}

export const ConfigurationTextReferences = memo(function ConfigurationTextReferences({
  slots,
  sources,
  readOnly,
  onRemove,
}: ConfigurationTextReferencesProps): ReactElement | null {
  if (slots.length === 0) return null;
  return (
    <div className="configuration-text-references">
      {slots.map(({ slot, id }) => (
        <span key={id} className="configuration-text-pill">
          <b aria-hidden="true">T</b>
          <LinkedReferenceBadge kind={slot.kind} />
          <span>{summary(sources[slot.source_node_id]?.text_body)}</span>
          <button
            type="button"
            aria-label="断开文本引用"
            title="断开文本引用"
            disabled={readOnly}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => onRemove(slot.source_node_id)}
          >
            <XIcon size={11} />
          </button>
        </span>
      ))}
    </div>
  );
});

function summary(value?: string) {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "文本节点";
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}
