import type { ReactElement } from "react";
import {
  AudioLines,
  Crop,
  Gauge,
  Paintbrush,
  PencilLine,
  Rotate3d,
  Scissors,
  SlidersHorizontal,
  Stamp,
  Type,
} from "@/components/ui/icons";
import { MenuItem, MenuSeparator } from "@/components/ui/menu";
import { canFadeAudioSource } from "@/components/shared/audioFade";
import { canMuxVideoSource } from "@/components/shared/videoMux";
import { canOverlayTextVideoSource } from "@/components/shared/videoOverlayText";
import { canSpeedVideoSource } from "@/components/shared/videoSpeed";
import { canTrimVideoSource } from "@/components/shared/videoTrim";
import { canWatermarkVideoSource } from "@/components/shared/videoWatermark";
import { canEditDerivedImageSource } from "@/components/shared/workspaceContracts";
import { useLocale } from "@/lib/i18n";

export interface MediaEditSourceDescriptor {
  readonly kind?: string | null;
  readonly nodeID?: string | null;
  readonly assetID?: string | null;
  readonly mediaURL?: string | null;
}

export interface MediaEditActionHandlers {
  readonly onCrop?: () => void;
  readonly onAnnotate?: () => void;
  readonly onInpaint?: () => void;
  readonly onAngle?: () => void;
  readonly onTrimVideo?: () => void;
  readonly onSpeedVideo?: () => void;
  readonly onMuxAudio?: () => void;
  readonly onOverlayText?: () => void;
  readonly onWatermarkVideo?: () => void;
  readonly onFadeAudio?: () => void;
}

export interface MediaEditCapabilities {
  readonly canCrop: boolean;
  readonly canAnnotate: boolean;
  readonly canInpaint: boolean;
  readonly canAngle: boolean;
  readonly canTrimVideo: boolean;
  readonly canSpeedVideo: boolean;
  readonly canMuxAudio: boolean;
  readonly canOverlayText: boolean;
  readonly canWatermarkVideo: boolean;
  readonly canFadeAudio: boolean;
  readonly hasAny: boolean;
}

export function resolveMediaEditCapabilities(
  source: MediaEditSourceDescriptor,
  handlers: MediaEditActionHandlers,
): MediaEditCapabilities {
  const imageEligible = canEditDerivedImageSource(source);
  const canCrop = Boolean(handlers.onCrop) && imageEligible;
  const canAnnotate = Boolean(handlers.onAnnotate) && imageEligible;
  const canInpaint = Boolean(handlers.onInpaint) && imageEligible;
  const canAngle = Boolean(handlers.onAngle) && imageEligible;
  const canTrimVideo = Boolean(handlers.onTrimVideo) && canTrimVideoSource(source);
  const canSpeedVideo = Boolean(handlers.onSpeedVideo) && canSpeedVideoSource(source);
  const canMuxAudio = Boolean(handlers.onMuxAudio) && canMuxVideoSource(source);
  const canOverlayText = Boolean(handlers.onOverlayText) && canOverlayTextVideoSource(source);
  const canWatermarkVideo = Boolean(handlers.onWatermarkVideo) && canWatermarkVideoSource(source);
  const canFadeAudio = Boolean(handlers.onFadeAudio) && canFadeAudioSource(source);
  return {
    canCrop,
    canAnnotate,
    canInpaint,
    canAngle,
    canTrimVideo,
    canSpeedVideo,
    canMuxAudio,
    canOverlayText,
    canWatermarkVideo,
    canFadeAudio,
    hasAny:
      canCrop ||
      canAnnotate ||
      canInpaint ||
      canAngle ||
      canTrimVideo ||
      canSpeedVideo ||
      canMuxAudio ||
      canOverlayText ||
      canWatermarkVideo ||
      canFadeAudio,
  };
}

export interface MediaEditMenuItemsProps {
  readonly prefix: string;
  readonly capabilities: MediaEditCapabilities;
  readonly handlers: MediaEditActionHandlers;
}

export function MediaEditMenuItems({
  prefix,
  capabilities,
  handlers,
}: MediaEditMenuItemsProps): ReactElement | null {
  const { messages } = useLocale();
  const hasImagePrimary = capabilities.canCrop || capabilities.canAnnotate;
  const hasImageSecondary = capabilities.canInpaint || capabilities.canAngle;
  const hasVideoPrimary =
    capabilities.canTrimVideo || capabilities.canSpeedVideo || capabilities.canMuxAudio;
  const hasVideoSecondary = capabilities.canOverlayText || capabilities.canWatermarkVideo;

  if (!capabilities.hasAny) return null;

  return (
    <>
      {capabilities.canCrop && handlers.onCrop ? (
        <MenuItem testID={`${prefix}-crop`} icon={<Crop size={15} />} onClick={handlers.onCrop}>
          {messages.canvasMenuCrop()}
        </MenuItem>
      ) : null}
      {capabilities.canAnnotate && handlers.onAnnotate ? (
        <MenuItem
          testID={`${prefix}-annotate`}
          icon={<PencilLine size={15} />}
          onClick={handlers.onAnnotate}
        >
          {messages.canvasMenuAnnotate()}
        </MenuItem>
      ) : null}
      {hasImagePrimary && hasImageSecondary ? <MenuSeparator /> : null}
      {capabilities.canInpaint && handlers.onInpaint ? (
        <MenuItem
          testID={`${prefix}-inpaint`}
          icon={<Paintbrush size={15} />}
          onClick={handlers.onInpaint}
        >
          {messages.canvasMenuInpaint()}
        </MenuItem>
      ) : null}
      {capabilities.canAngle && handlers.onAngle ? (
        <MenuItem
          testID={`${prefix}-angle`}
          icon={<Rotate3d size={15} />}
          onClick={handlers.onAngle}
        >
          {messages.canvasMenuAngle()}
        </MenuItem>
      ) : null}
      {capabilities.canTrimVideo && handlers.onTrimVideo ? (
        <MenuItem
          testID={`${prefix}-trim-video`}
          icon={<Scissors size={15} />}
          onClick={handlers.onTrimVideo}
        >
          {messages.canvasMenuTrimVideo()}
        </MenuItem>
      ) : null}
      {capabilities.canSpeedVideo && handlers.onSpeedVideo ? (
        <MenuItem
          testID={`${prefix}-speed-video`}
          icon={<Gauge size={15} />}
          onClick={handlers.onSpeedVideo}
        >
          {messages.canvasMenuSpeedVideo()}
        </MenuItem>
      ) : null}
      {capabilities.canMuxAudio && handlers.onMuxAudio ? (
        <MenuItem
          testID={`${prefix}-mux-audio`}
          icon={<AudioLines size={15} />}
          onClick={handlers.onMuxAudio}
        >
          {messages.canvasMenuMuxAudio()}
        </MenuItem>
      ) : null}
      {hasVideoPrimary && hasVideoSecondary ? <MenuSeparator /> : null}
      {capabilities.canOverlayText && handlers.onOverlayText ? (
        <MenuItem
          testID={`${prefix}-overlay-text`}
          icon={<Type size={15} />}
          onClick={handlers.onOverlayText}
        >
          {messages.canvasMenuOverlayText()}
        </MenuItem>
      ) : null}
      {capabilities.canWatermarkVideo && handlers.onWatermarkVideo ? (
        <MenuItem
          testID={`${prefix}-watermark-video`}
          icon={<Stamp size={15} />}
          onClick={handlers.onWatermarkVideo}
        >
          {messages.canvasMenuWatermarkVideo()}
        </MenuItem>
      ) : null}
      {capabilities.canFadeAudio && handlers.onFadeAudio ? (
        <MenuItem
          testID={`${prefix}-fade-audio`}
          icon={<SlidersHorizontal size={15} />}
          onClick={handlers.onFadeAudio}
        >
          {messages.canvasMenuAudioFade()}
        </MenuItem>
      ) : null}
    </>
  );
}
