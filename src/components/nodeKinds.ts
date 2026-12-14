import { AudioLines, FileText, Film, ImageIcon } from "@/components/ui/icons";
import { activeMessages } from "@/lib/i18n";

export const nodeKinds = [
  {
    kind: "text",
    get label() {
      return activeMessages().sharedNodeKindText();
    },
    Icon: FileText,
  },
  {
    kind: "image",
    get label() {
      return activeMessages().sharedNodeKindImage();
    },
    Icon: ImageIcon,
  },
  {
    kind: "video",
    get label() {
      return activeMessages().sharedNodeKindVideo();
    },
    Icon: Film,
  },
  {
    kind: "audio",
    get label() {
      return activeMessages().sharedNodeKindAudio();
    },
    Icon: AudioLines,
  },
] as const;

export type NodeKind = (typeof nodeKinds)[number]["kind"];
