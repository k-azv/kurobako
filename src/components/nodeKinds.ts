import { AudioLines, FileText, Film, ImageIcon } from "@/components/ui/icons";

export const nodeKinds = [
  { kind: "text", label: "文本", Icon: FileText },
  { kind: "image", label: "图片", Icon: ImageIcon },
  { kind: "video", label: "视频", Icon: Film },
  { kind: "audio", label: "音频", Icon: AudioLines },
] as const;

export type NodeKind = (typeof nodeKinds)[number]["kind"];
