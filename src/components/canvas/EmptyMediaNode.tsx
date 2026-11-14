import { ImagePlus } from "../ui/icons";

export function EmptyMediaNode({ kind }: { kind: string }) {
  return (
    <div
      className="empty-media-node"
      aria-label={`导入${kind}`}
    >
      <ImagePlus size={23} strokeWidth={1.5} />
      <span>导入{kind}</span>
    </div>
  );
}
