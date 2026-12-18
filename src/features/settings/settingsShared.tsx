import type { JSX } from "react";
import { AudioLines, FileText, Film, ImageIcon } from "@/components/ui/icons";

export const SEGMENT_TRACK =
  "flex min-w-0 gap-1 rounded-pill border border-border-subtle bg-input p-[3px]";

export function modelKindIcon(nodeKind: string, size = 13): JSX.Element {
  switch (nodeKind) {
    case "video":
      return <Film size={size} aria-hidden="true" />;
    case "image":
      return <ImageIcon size={size} aria-hidden="true" />;
    case "audio":
      return <AudioLines size={size} aria-hidden="true" />;
    case "text":
      return <FileText size={size} aria-hidden="true" />;
    default:
      return <Film size={size} aria-hidden="true" />;
  }
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard?.writeText(text);
  } catch {
    // 剪贴板不可用时保持界面稳定
  }
}
