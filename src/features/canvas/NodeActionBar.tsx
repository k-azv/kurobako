import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { ExtractFrameMenuItems } from "@/components/shared/ExtractFrameMenuItems";
import {
  MediaEditMenuItems,
  resolveMediaEditCapabilities,
} from "@/components/shared/MediaEditMenuItems";
import {
  canExtractVideoFrameSource,
  type VideoExtractFrameMode,
} from "@/components/shared/videoFrameExtract";
import type {
  DerivedImageEditMode,
  SelectedNodeAnchor,
} from "@/components/shared/workspaceContracts";
import { Camera, ChevronDown, Download, Eye, Pencil } from "@/components/ui/icons";
import { Menu, MenuContent, MenuTrigger } from "@/components/ui/menu";
import { TooltipHint } from "@/components/ui/tooltip";
import {
  CANVAS_LEFT_TOOLBAR_SAFE_MARGIN,
  CANVAS_TOP_HUD_SAFE_MARGIN,
  CANVAS_VIEWPORT_SAFE_MARGIN,
  resolveConfigurationPlacement,
} from "@/lib/canvasHudLayout";
import { useLocale } from "@/lib/i18n";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

const ACTION_BAR_HEIGHT = 36;
const ACTION_BAR_GAP = 10;
const DEFAULT_VIDEO_BAR_WIDTH = 256;
const DEFAULT_MEDIA_BAR_WIDTH = 168;

export interface NodeActionBarProps {
  readonly node: CanvasFlowNode;
  readonly anchor: SelectedNodeAnchor;
  readonly configurationNode: string | null;
  readonly exportBusy: boolean;
  readonly onPreview: (nodeID: string) => void;
  readonly onExport: (nodeID: string) => void;
  readonly onOpenImageEdit: (mode: DerivedImageEditMode, nodeID: string) => void;
  readonly onTrimVideo: (nodeID: string) => void;
  readonly onSpeedVideo: (nodeID: string) => void;
  readonly onMuxAudio: (nodeID: string) => void;
  readonly onOverlayText: (nodeID: string) => void;
  readonly onWatermarkVideo: (nodeID: string) => void;
  readonly onFadeAudio: (nodeID: string) => void;
  readonly onExtractFrame: (nodeID: string, mode: VideoExtractFrameMode) => void;
  readonly getVideoTimeMs: (nodeID: string) => number;
}

function isAnchorInViewport(anchor: SelectedNodeAnchor): boolean {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  if (viewportWidth <= 0 || viewportHeight <= 0) return true;
  return !(
    anchor.right < 0 ||
    anchor.x > viewportWidth ||
    anchor.bottom < 0 ||
    anchor.y > viewportHeight
  );
}

export function NodeActionBar({
  node,
  anchor,
  configurationNode,
  exportBusy,
  onPreview,
  onExport,
  onOpenImageEdit,
  onTrimVideo,
  onSpeedVideo,
  onMuxAudio,
  onOverlayText,
  onWatermarkVideo,
  onFadeAudio,
  onExtractFrame,
  getVideoTimeMs,
}: NodeActionBarProps): ReactElement | null {
  const { messages } = useLocale();
  const barRef = useRef<HTMLDivElement | null>(null);
  const [barWidth, setBarWidth] = useState(
    node.type === "video" ? DEFAULT_VIDEO_BAR_WIDTH : DEFAULT_MEDIA_BAR_WIDTH,
  );
  const [editOpen, setEditOpen] = useState(false);
  const [extractOpen, setExtractOpen] = useState(false);
  const [frameTimeMs, setFrameTimeMs] = useState(0);

  useEffect(() => {
    setEditOpen(false);
    setExtractOpen(false);
  }, [node.id]);

  useEffect(() => {
    const element = barRef.current;
    if (!element) return undefined;
    const measure = () => {
      const width = Math.ceil(element.getBoundingClientRect().width);
      if (width > 0) setBarWidth(width);
    };
    measure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : undefined;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [node.id, node.type]);

  const source = useMemo(
    () => ({
      kind: node.type,
      nodeID: node.id,
      assetID: node.data.currentAssetID,
      mediaURL: node.data.media?.media_url,
    }),
    [node.data.currentAssetID, node.data.media?.media_url, node.id, node.type],
  );

  const editHandlers = useMemo(
    () => ({
      onCrop: () => onOpenImageEdit("crop", node.id),
      onAnnotate: () => onOpenImageEdit("annotate", node.id),
      onInpaint: () => onOpenImageEdit("inpaint", node.id),
      onAngle: () => onOpenImageEdit("angle", node.id),
      onTrimVideo: () => onTrimVideo(node.id),
      onSpeedVideo: () => onSpeedVideo(node.id),
      onMuxAudio: () => onMuxAudio(node.id),
      onOverlayText: () => onOverlayText(node.id),
      onWatermarkVideo: () => onWatermarkVideo(node.id),
      onFadeAudio: () => onFadeAudio(node.id),
    }),
    [
      node.id,
      onFadeAudio,
      onMuxAudio,
      onOpenImageEdit,
      onOverlayText,
      onSpeedVideo,
      onTrimVideo,
      onWatermarkVideo,
    ],
  );

  const editCapabilities = useMemo(
    () => resolveMediaEditCapabilities(source, editHandlers),
    [editHandlers, source],
  );
  const canExtractFrame = canExtractVideoFrameSource(source);

  if (anchor.nodeID !== node.id) return null;
  if (!isAnchorInViewport(anchor)) return null;
  if (configurationNode !== null && resolveConfigurationPlacement(anchor) !== "below") {
    return null;
  }

  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const halfWidth = barWidth / 2;
  const minLeft = CANVAS_LEFT_TOOLBAR_SAFE_MARGIN + halfWidth;
  const maxLeft = Math.max(minLeft, viewportWidth - CANVAS_VIEWPORT_SAFE_MARGIN - halfWidth);
  const left = Math.min(Math.max(anchor.centerX, minLeft), maxLeft);
  const effectiveTop = Math.min(anchor.y, anchor.nameTop ?? anchor.y);
  const rawTop = effectiveTop - ACTION_BAR_GAP - ACTION_BAR_HEIGHT;
  const maxTop = Math.max(
    CANVAS_TOP_HUD_SAFE_MARGIN,
    viewportHeight - CANVAS_VIEWPORT_SAFE_MARGIN - ACTION_BAR_HEIGHT,
  );
  const top = Math.min(Math.max(rawTop, CANVAS_TOP_HUD_SAFE_MARGIN), maxTop);

  const exportLabel = exportBusy ? messages.canvasMenuExporting() : messages.canvasMenuExport();

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={messages.canvasActionBarAriaLabel()}
      data-testid="node-action-bar"
      data-node-id={node.id}
      data-media-kind={node.type}
      className="node-action-bar ui-surface-hud nodrag nowheel"
      style={{ left, top }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {editCapabilities.hasAny ? (
        <Menu open={editOpen} onOpenChange={setEditOpen}>
          <MenuTrigger
            render={
              <button
                type="button"
                className="node-action-bar-trigger"
                data-testid="node-action-bar-edit"
              >
                <Pencil size={13} aria-hidden="true" />
                <span>{messages.mediaActionEdit()}</span>
                <ChevronDown size={12} aria-hidden="true" />
              </button>
            }
          />
          <MenuContent
            open={editOpen}
            side="bottom"
            align="start"
            sideOffset={6}
            data-testid="node-action-bar-edit-menu"
          >
            <MediaEditMenuItems
              prefix="node-action-bar"
              capabilities={editCapabilities}
              handlers={editHandlers}
            />
          </MenuContent>
        </Menu>
      ) : null}

      {canExtractFrame ? (
        <Menu
          open={extractOpen}
          onOpenChange={(next) => {
            if (next) setFrameTimeMs(getVideoTimeMs(node.id));
            setExtractOpen(next);
          }}
        >
          <MenuTrigger
            render={
              <button
                type="button"
                className="node-action-bar-trigger"
                data-testid="node-action-bar-extract-frame"
              >
                <Camera size={13} aria-hidden="true" />
                <span>{messages.canvasMenuExtractFrame()}</span>
                <ChevronDown size={12} aria-hidden="true" />
              </button>
            }
          />
          <MenuContent
            open={extractOpen}
            side="bottom"
            align="start"
            sideOffset={6}
            data-testid="node-action-bar-extract-frame-menu"
          >
            <ExtractFrameMenuItems
              prefix="node-action-bar-extract-frame"
              currentTimeMs={frameTimeMs}
              onSelect={(mode) => onExtractFrame(node.id, mode)}
            />
          </MenuContent>
        </Menu>
      ) : null}

      {editCapabilities.hasAny || canExtractFrame ? (
        <span className="node-action-bar-divider" aria-hidden="true" />
      ) : null}

      <TooltipHint label={messages.canvasMenuPreview()} delay={300} side="top" sideOffset={8}>
        <button
          type="button"
          className="node-action-bar-icon-btn"
          aria-label={messages.canvasMenuPreview()}
          data-testid="node-action-bar-preview"
          onClick={() => onPreview(node.id)}
        >
          <Eye size={14} aria-hidden="true" />
        </button>
      </TooltipHint>

      <TooltipHint label={exportLabel} delay={300} side="top" sideOffset={8}>
        <button
          type="button"
          className="node-action-bar-icon-btn"
          aria-label={exportLabel}
          data-testid="node-action-bar-export"
          disabled={exportBusy}
          onClick={() => onExport(node.id)}
        >
          <Download size={14} aria-hidden="true" />
        </button>
      </TooltipHint>
    </div>
  );
}
