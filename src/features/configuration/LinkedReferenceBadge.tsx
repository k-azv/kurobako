import type { ReactElement } from "react";
import { Link } from "@/components/ui/icons";
import type { ReferenceSlot } from "@/mygo";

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
