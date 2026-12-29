import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { MediaPreview } from "@/api/client";
import type {
  DerivedMediaSubmission,
  DerivedMediaToolKind,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import type { VideoWorkbenchHost } from "./videoWorkbenchHost";

export type VideoEditorTool = "trim" | "speed" | "mux" | "text" | "watermark";

export type VideoDerivedMediaKind = Exclude<DerivedMediaToolKind, "audio_fade">;

export interface VideoEditorToolSpec {
  readonly id: VideoEditorTool;
  readonly derivedKind: VideoDerivedMediaKind;
  readonly testID: string;
  readonly label: () => string;
}

export interface VideoEditorToolHandle {
  readonly isDirty: boolean;
  readonly canSubmit: boolean;
  readonly commitLabel: string;
  readonly submit: () => Promise<void>;
  readonly onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly onEscape?: () => boolean;
}

export interface VideoEditorToolProps {
  readonly projectID: string;
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly media: MediaPreview;
  readonly host: VideoWorkbenchHost;
  readonly onRequestClose: () => void;
  readonly onSubmit: (submission: DerivedMediaSubmission) => Promise<void>;
  readonly onSubmittingChange: (submitting: boolean) => void;
  readonly onToolHandleChange: (handle: VideoEditorToolHandle | null) => void;
}

export const REGISTERED_VIDEO_EDITOR_TOOLS: readonly VideoEditorToolSpec[] = [
  {
    id: "trim",
    derivedKind: "video_trim",
    testID: "video-editor-tool-trim",
    label: () => activeMessages().videoEditorToolTrim(),
  },
  {
    id: "speed",
    derivedKind: "video_speed",
    testID: "video-editor-tool-speed",
    label: () => activeMessages().videoEditorToolSpeed(),
  },
  {
    id: "mux",
    derivedKind: "video_mux_audio",
    testID: "video-editor-tool-mux",
    label: () => activeMessages().videoEditorToolMux(),
  },
  {
    id: "text",
    derivedKind: "video_overlay_text",
    testID: "video-editor-tool-text",
    label: () => activeMessages().videoEditorToolText(),
  },
  {
    id: "watermark",
    derivedKind: "video_overlay_watermark",
    testID: "video-editor-tool-watermark",
    label: () => activeMessages().videoEditorToolWatermark(),
  },
];

export function toolFromDerivedMediaKind(kind: VideoDerivedMediaKind): VideoEditorTool {
  switch (kind) {
    case "video_trim":
      return "trim";
    case "video_speed":
      return "speed";
    case "video_mux_audio":
      return "mux";
    case "video_overlay_text":
      return "text";
    case "video_overlay_watermark":
      return "watermark";
  }
}
