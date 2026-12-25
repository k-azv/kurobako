import type { ReactElement, ReactNode } from "react";
import type { CanvasNode } from "@/api/client";
import {
  AudioLines,
  Camera,
  Copy,
  Crop,
  Download,
  FileText,
  Gauge,
  Info,
  Library,
  Paintbrush,
  Pencil,
  PencilLine,
  Rotate3d,
  Scissors,
  SlidersHorizontal,
  Stamp,
  Type,
  Upload,
  type IconComponent,
} from "@/components/ui/icons";
import {
  MenuItem,
  MenuSeparator,
  MenuSubmenu,
  MenuSubmenuContent,
  MenuSubmenuTrigger,
} from "@/components/ui/menu";
import { canFadeAudioSource } from "@/components/shared/audioFade";
import { ExtractFrameMenuItems } from "@/components/shared/ExtractFrameMenuItems";
import {
  canExtractVideoFrameSource,
  type VideoExtractFrameMode,
} from "@/components/shared/videoFrameExtract";
import { canSpeedVideoSource } from "@/components/shared/videoSpeed";
import { canMuxVideoSource } from "@/components/shared/videoMux";
import { canOverlayTextVideoSource } from "@/components/shared/videoOverlayText";
import { canTrimVideoSource } from "@/components/shared/videoTrim";
import { canWatermarkVideoSource } from "@/components/shared/videoWatermark";
import { canEditDerivedImageSource } from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";

export interface CanvasNodeExtractFrameActions {
  readonly onExtractFrame: (nodeID: string, mode: VideoExtractFrameMode) => void;
  readonly getVideoTimeMs: (nodeID: string) => number;
}

export type RenderNodeMenuItemsOptions = {
  node: CanvasNode["node"];
  selectedIDs: string[];
  runAction: (handoffFocus: boolean, action: () => void) => void;
  MediaIcon: IconComponent;
  onEditText: (nodeID: string) => void;
  onSaveLibrary: (nodeID: string) => void;
  onPreview: (nodeID: string) => void;
  extractFrame: CanvasNodeExtractFrameActions;
  onTrimVideo?: (nodeID: string) => void;
  onSpeedVideo?: (nodeID: string) => void;
  onFadeAudio?: (nodeID: string) => void;
  onMuxAudio?: (nodeID: string) => void;
  onOverlayText?: (nodeID: string) => void;
  onWatermarkVideo?: (nodeID: string) => void;
  onCrop: (nodeID: string) => void;
  onAnnotate: (nodeID: string) => void;
  onInpaint: (nodeID: string) => void;
  onAngle: (nodeID: string) => void;
  onMetadata: (nodeID: string) => void;
  taskLocked: boolean;
  onReplace: (nodeID: string) => void;
  onCopyNodes: (nodeIDs: string[]) => void;
  onRename: (nodeID: string) => void;
  onSavePrompt: (nodeID: string) => void;
  onExport: (nodeID: string) => void;
  exportBusy: boolean;
};

function copyNodeMenuItem(
  selectedIDs: string[],
  runAction: (handoffFocus: boolean, action: () => void) => void,
  onCopyNodes: (nodeIDs: string[]) => void,
): ReactElement {
  return (
    <MenuItem
      testID="node-context-copy"
      icon={<Copy size={15} />}
      onClick={() => runAction(false, () => onCopyNodes(selectedIDs))}
    >
      {activeMessages().canvasMenuCopy()}
    </MenuItem>
  );
}

function renameMenuItem(
  nodeID: string,
  runAction: (handoffFocus: boolean, action: () => void) => void,
  onRename: (nodeID: string) => void,
): ReactElement {
  return (
    <MenuItem
      testID="node-context-rename"
      icon={<Pencil size={15} />}
      onClick={() => runAction(true, () => onRename(nodeID))}
    >
      {activeMessages().sharedActionRename()}
    </MenuItem>
  );
}

interface ExtractFrameSubmenuProps {
  readonly nodeID: string;
  readonly runAction: (handoffFocus: boolean, action: () => void) => void;
  readonly extractFrame: CanvasNodeExtractFrameActions;
}

function ExtractFrameSubmenu({
  nodeID,
  runAction,
  extractFrame,
}: ExtractFrameSubmenuProps): ReactElement {
  const messages = activeMessages();
  const currentTimeMs = extractFrame.getVideoTimeMs(nodeID);
  return (
    <MenuSubmenu>
      <MenuSubmenuTrigger testID="node-context-extract-frame" icon={<Camera size={15} />}>
        {messages.canvasMenuExtractFrame()}
      </MenuSubmenuTrigger>
      <MenuSubmenuContent data-testid="node-context-extract-frame-menu">
        <ExtractFrameMenuItems
          prefix="node-context-extract-frame"
          currentTimeMs={currentTimeMs}
          onSelect={(mode) => runAction(true, () => extractFrame.onExtractFrame(nodeID, mode))}
        />
      </MenuSubmenuContent>
    </MenuSubmenu>
  );
}

export function renderNodeMenuItems({
  node,
  selectedIDs,
  runAction,
  onEditText,
  onSaveLibrary,
  MediaIcon,
  onPreview,
  extractFrame,
  onTrimVideo,
  onSpeedVideo,
  onFadeAudio,
  onMuxAudio,
  onOverlayText,
  onWatermarkVideo,
  onCrop,
  onAnnotate,
  onInpaint,
  onAngle,
  onMetadata,
  taskLocked,
  onReplace,
  onCopyNodes,
  onRename,
  onSavePrompt,
  onExport,
  exportBusy,
}: RenderNodeMenuItemsOptions): ReactNode {
  const messages = activeMessages();
  if (node.type === "text") {
    return (
      <>
        <MenuItem
          testID="node-context-edit"
          icon={<Pencil size={15} />}
          onClick={() => runAction(true, () => onEditText(node.id))}
        >
          {messages.canvasMenuEditText()}
        </MenuItem>
        {copyNodeMenuItem(selectedIDs, runAction, onCopyNodes)}
        {renameMenuItem(node.id, runAction, onRename)}
        <MenuSeparator />
        <MenuItem
          testID="node-context-save-library"
          icon={<Library size={15} />}
          onClick={() => runAction(true, () => onSaveLibrary(node.id))}
        >
          {messages.canvasMenuSaveToLibrary()}
        </MenuItem>
      </>
    );
  }
  if (node.media) {
    const canEditImage = canEditDerivedImageSource({
      kind: node.type,
      nodeID: node.id,
      assetID: node.current_asset_id,
      mediaURL: node.media.media_url,
    });
    const canExtractFrame = canExtractVideoFrameSource({
      kind: node.type,
      nodeID: node.id,
      assetID: node.current_asset_id,
      mediaURL: node.media.media_url,
    });
    const canTrimVideo =
      Boolean(onTrimVideo) &&
      canTrimVideoSource({
        kind: node.type,
        nodeID: node.id,
        assetID: node.current_asset_id,
        mediaURL: node.media.media_url,
      });
    const canSpeedVideo =
      Boolean(onSpeedVideo) &&
      canSpeedVideoSource({
        kind: node.type,
        nodeID: node.id,
        assetID: node.current_asset_id,
        mediaURL: node.media.media_url,
      });
    const canFadeAudio =
      Boolean(onFadeAudio) &&
      canFadeAudioSource({
        kind: node.type,
        nodeID: node.id,
        assetID: node.current_asset_id,
        mediaURL: node.media.media_url,
      });
    const canMuxAudio =
      Boolean(onMuxAudio) &&
      canMuxVideoSource({
        kind: node.type,
        nodeID: node.id,
        assetID: node.current_asset_id,
        mediaURL: node.media.media_url,
      });
    const canOverlayText =
      Boolean(onOverlayText) &&
      canOverlayTextVideoSource({
        kind: node.type,
        nodeID: node.id,
        assetID: node.current_asset_id,
        mediaURL: node.media.media_url,
      });
    const canWatermarkVideo =
      Boolean(onWatermarkVideo) &&
      canWatermarkVideoSource({
        kind: node.type,
        nodeID: node.id,
        assetID: node.current_asset_id,
        mediaURL: node.media.media_url,
      });
    const hasMetadata = Boolean(node.media.has_metadata);
    const hasSourceInfo = !hasMetadata && Boolean(node.media.has_derivation);
    return (
      <>
        <MenuItem
          testID="node-context-preview"
          icon={<MediaIcon size={15} />}
          onClick={() => runAction(true, () => onPreview(node.id))}
        >
          {messages.canvasMenuPreview()}
        </MenuItem>
        {canFadeAudio && onFadeAudio ? (
          <MenuItem
            testID="node-context-fade-audio"
            icon={<SlidersHorizontal size={15} />}
            onClick={() => runAction(true, () => onFadeAudio(node.id))}
          >
            {messages.canvasMenuAudioFade()}
          </MenuItem>
        ) : null}
        {canExtractFrame ? (
          <ExtractFrameSubmenu nodeID={node.id} runAction={runAction} extractFrame={extractFrame} />
        ) : null}
        {canTrimVideo && onTrimVideo ? (
          <MenuItem
            testID="node-context-trim-video"
            icon={<Scissors size={15} />}
            onClick={() => runAction(true, () => onTrimVideo(node.id))}
          >
            {messages.canvasMenuTrimVideo()}
          </MenuItem>
        ) : null}
        {canSpeedVideo && onSpeedVideo ? (
          <MenuItem
            testID="node-context-speed-video"
            icon={<Gauge size={15} />}
            onClick={() => runAction(true, () => onSpeedVideo(node.id))}
          >
            {messages.canvasMenuSpeedVideo()}
          </MenuItem>
        ) : null}
        {canMuxAudio && onMuxAudio ? (
          <MenuItem
            testID="node-context-mux-audio"
            icon={<AudioLines size={15} />}
            onClick={() => runAction(true, () => onMuxAudio(node.id))}
          >
            {messages.canvasMenuMuxAudio()}
          </MenuItem>
        ) : null}
        {canOverlayText && onOverlayText ? (
          <MenuItem
            testID="node-context-overlay-text"
            icon={<Type size={15} />}
            onClick={() => runAction(true, () => onOverlayText(node.id))}
          >
            {messages.canvasMenuOverlayText()}
          </MenuItem>
        ) : null}
        {canWatermarkVideo && onWatermarkVideo ? (
          <MenuItem
            testID="node-context-watermark-video"
            icon={<Stamp size={15} />}
            onClick={() => runAction(true, () => onWatermarkVideo(node.id))}
          >
            {messages.canvasMenuWatermarkVideo()}
          </MenuItem>
        ) : null}
        {canEditImage ? (
          <>
            <MenuItem
              testID="node-context-crop"
              icon={<Crop size={15} />}
              onClick={() => runAction(true, () => onCrop(node.id))}
            >
              {messages.canvasMenuCrop()}
            </MenuItem>
            <MenuItem
              testID="node-context-annotate"
              icon={<PencilLine size={15} />}
              onClick={() => runAction(true, () => onAnnotate(node.id))}
            >
              {messages.canvasMenuAnnotate()}
            </MenuItem>
            <MenuItem
              testID="node-context-inpaint"
              icon={<Paintbrush size={15} />}
              onClick={() => runAction(true, () => onInpaint(node.id))}
            >
              {messages.canvasMenuInpaint()}
            </MenuItem>
            <MenuItem
              testID="node-context-angle"
              icon={<Rotate3d size={15} />}
              onClick={() => runAction(true, () => onAngle(node.id))}
            >
              {messages.canvasMenuAngle()}
            </MenuItem>
          </>
        ) : null}
        {hasMetadata || hasSourceInfo ? (
          <MenuItem
            testID="node-context-metadata"
            icon={<Info size={15} />}
            onClick={() => runAction(true, () => onMetadata(node.id))}
          >
            {hasMetadata ? messages.canvasMenuGenerationInfo() : messages.viewerSourceInfoLabel()}
          </MenuItem>
        ) : null}
        <MenuSeparator />
        {copyNodeMenuItem(selectedIDs, runAction, onCopyNodes)}
        {renameMenuItem(node.id, runAction, onRename)}
        <MenuItem
          testID="node-context-replace"
          icon={<Upload size={15} />}
          disabled={taskLocked}
          onClick={() => runAction(true, () => onReplace(node.id))}
        >
          {messages.canvasMenuReplaceLocalMedia()}
        </MenuItem>
        <MenuSeparator />
        {hasMetadata ? (
          <MenuItem
            testID="node-context-save-prompt"
            icon={<FileText size={15} />}
            onClick={() => runAction(true, () => onSavePrompt(node.id))}
          >
            {messages.canvasMenuSavePrompt()}
          </MenuItem>
        ) : null}
        <MenuItem
          testID="node-context-save-library"
          icon={<Library size={15} />}
          onClick={() => runAction(true, () => onSaveLibrary(node.id))}
        >
          {messages.canvasMenuSaveToLibrary()}
        </MenuItem>
        <MenuItem
          testID="node-context-export"
          icon={<Download size={15} />}
          disabled={exportBusy}
          onClick={() => runAction(true, () => onExport(node.id))}
        >
          {exportBusy ? messages.canvasMenuExporting() : messages.canvasMenuExport()}
        </MenuItem>
      </>
    );
  }
  return (
    <>
      <MenuItem
        testID="node-context-import"
        icon={<Upload size={15} />}
        disabled={taskLocked}
        onClick={() => runAction(true, () => onReplace(node.id))}
      >
        {messages.canvasImportLocalMedia()}
      </MenuItem>
      {copyNodeMenuItem(selectedIDs, runAction, onCopyNodes)}
      {renameMenuItem(node.id, runAction, onRename)}
    </>
  );
}
