import {
  ArrowUpRight,
  Circle,
  MousePointer2,
  Paintbrush,
  Redo2,
  Square,
  Trash2,
  Type,
  Undo2,
} from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import {
  IMAGE_ANNOTATE_COLORS,
  IMAGE_ANNOTATE_EDITOR_TOOLS,
  IMAGE_ANNOTATE_SIZES,
  type ImageAnnotateColor,
  type ImageAnnotateEditorTool,
  type ImageAnnotateSize,
} from "./imageAnnotateEngine";

export interface ImageAnnotateToolbarProps {
  readonly ready: boolean;
  readonly submitting: boolean;
  readonly activeTool: ImageAnnotateEditorTool;
  readonly displayedColor: ImageAnnotateColor;
  readonly displayedSize: ImageAnnotateSize;
  readonly isTextSizeMode: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly canClear: boolean;
  readonly onSelectTool: (tool: ImageAnnotateEditorTool) => void;
  readonly onSelectColor: (color: ImageAnnotateColor) => void;
  readonly onSelectSize: (size: ImageAnnotateSize) => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onClear: () => void;
  readonly onKeepTextFocusMouseDown: (event: React.MouseEvent<HTMLButtonElement>) => void;
}

function toolLabel(
  tool: ImageAnnotateEditorTool,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (tool) {
    case "select":
      return messages.imageEditorAnnotateToolSelect();
    case "brush":
      return messages.imageEditorAnnotateToolBrush();
    case "arrow":
      return messages.imageEditorAnnotateToolArrow();
    case "rect":
      return messages.imageEditorAnnotateToolRect();
    case "ellipse":
      return messages.imageEditorAnnotateToolEllipse();
    case "text":
      return messages.imageEditorAnnotateToolText();
  }
}

function renderToolIcon(tool: ImageAnnotateEditorTool): React.JSX.Element {
  switch (tool) {
    case "select":
      return <MousePointer2 size={14} aria-hidden="true" />;
    case "brush":
      return <Paintbrush size={14} aria-hidden="true" />;
    case "arrow":
      return <ArrowUpRight size={14} aria-hidden="true" />;
    case "rect":
      return <Square size={14} aria-hidden="true" />;
    case "ellipse":
      return <Circle size={14} aria-hidden="true" />;
    case "text":
      return <Type size={14} aria-hidden="true" />;
  }
}

function colorLabel(
  color: ImageAnnotateColor,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (color) {
    case "red":
      return messages.imageEditorAnnotateColorRed();
    case "amber":
      return messages.imageEditorAnnotateColorAmber();
    case "green":
      return messages.imageEditorAnnotateColorGreen();
    case "blue":
      return messages.imageEditorAnnotateColorBlue();
    case "white":
      return messages.imageEditorAnnotateColorWhite();
    case "black":
      return messages.imageEditorAnnotateColorBlack();
  }
}

function sizeLabel(
  size: ImageAnnotateSize,
  isTextMode: boolean,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  if (isTextMode) {
    if (size === "sm") return messages.imageEditorAnnotateFontSizeSm();
    if (size === "md") return messages.imageEditorAnnotateFontSizeMd();
    return messages.imageEditorAnnotateFontSizeLg();
  }
  if (size === "sm") return messages.imageEditorAnnotateStrokeSm();
  if (size === "md") return messages.imageEditorAnnotateStrokeMd();
  return messages.imageEditorAnnotateStrokeLg();
}

function sizeBadge(
  size: ImageAnnotateSize,
  isTextMode: boolean,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  if (isTextMode) {
    if (size === "sm") return messages.imageEditorAnnotateFontSizeBadgeSm();
    if (size === "md") return messages.imageEditorAnnotateFontSizeBadgeMd();
    return messages.imageEditorAnnotateFontSizeBadgeLg();
  }
  if (size === "sm") return messages.imageEditorAnnotateStrokeBadgeSm();
  if (size === "md") return messages.imageEditorAnnotateStrokeBadgeMd();
  return messages.imageEditorAnnotateStrokeBadgeLg();
}

export function ImageAnnotateToolbar({
  ready,
  submitting,
  activeTool,
  displayedColor,
  displayedSize,
  isTextSizeMode,
  canUndo,
  canRedo,
  canClear,
  onSelectTool,
  onSelectColor,
  onSelectSize,
  onUndo,
  onRedo,
  onClear,
  onKeepTextFocusMouseDown,
}: ImageAnnotateToolbarProps): React.JSX.Element {
  const { messages } = useLocale();
  const controlsDisabled = !ready || submitting;

  return (
    <div
      role="toolbar"
      aria-label={messages.imageEditorAnnotateToolbarAria()}
      className="image-annotate-toolbar"
    >
      <div
        role="group"
        aria-label={messages.imageEditorAnnotateToolsGroupAria()}
        className="image-annotate-group"
      >
        {IMAGE_ANNOTATE_EDITOR_TOOLS.map((tool) => {
          const label = toolLabel(tool, messages);
          return (
            <button
              key={tool}
              type="button"
              className="image-annotate-tool-btn"
              title={label}
              aria-label={label}
              aria-pressed={activeTool === tool}
              disabled={controlsDisabled}
              onClick={() => onSelectTool(tool)}
            >
              {renderToolIcon(tool)}
            </button>
          );
        })}
      </div>

      <span className="image-annotate-divider" aria-hidden="true" />

      <div
        role="radiogroup"
        aria-label={messages.imageEditorAnnotateColorGroupAria()}
        className="image-annotate-group"
      >
        {IMAGE_ANNOTATE_COLORS.map((color) => {
          const label = colorLabel(color, messages);
          return (
            <button
              key={color}
              type="button"
              role="radio"
              className="image-annotate-swatch"
              data-annotate-color={color}
              title={label}
              aria-label={label}
              aria-checked={displayedColor === color}
              disabled={controlsDisabled}
              onMouseDown={onKeepTextFocusMouseDown}
              onClick={() => onSelectColor(color)}
            >
              <span className="image-annotate-swatch-dot" aria-hidden="true" />
            </button>
          );
        })}
      </div>

      <span className="image-annotate-divider" aria-hidden="true" />

      <div
        role="group"
        aria-label={
          isTextSizeMode
            ? messages.imageEditorAnnotateFontSizeGroupAria()
            : messages.imageEditorAnnotateStrokeGroupAria()
        }
        className="image-annotate-size-track"
      >
        {IMAGE_ANNOTATE_SIZES.map((size) => {
          const label = sizeLabel(size, isTextSizeMode, messages);
          return (
            <button
              key={size}
              type="button"
              className="image-annotate-size-btn"
              title={label}
              aria-label={label}
              aria-pressed={displayedSize === size}
              disabled={controlsDisabled}
              onMouseDown={onKeepTextFocusMouseDown}
              onClick={() => onSelectSize(size)}
            >
              {sizeBadge(size, isTextSizeMode, messages)}
            </button>
          );
        })}
      </div>

      <span className="image-annotate-divider" aria-hidden="true" />

      <div
        role="group"
        aria-label={messages.imageEditorAnnotateHistoryGroupAria()}
        className="image-annotate-group"
      >
        <button
          type="button"
          className="image-annotate-tool-btn"
          title={messages.imageEditorAnnotateUndo()}
          aria-label={messages.imageEditorAnnotateUndo()}
          disabled={controlsDisabled || !canUndo}
          onClick={onUndo}
        >
          <Undo2 size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="image-annotate-tool-btn"
          title={messages.imageEditorAnnotateRedo()}
          aria-label={messages.imageEditorAnnotateRedo()}
          disabled={controlsDisabled || !canRedo}
          onClick={onRedo}
        >
          <Redo2 size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="image-annotate-tool-btn"
          title={messages.imageEditorAnnotateClear()}
          aria-label={messages.imageEditorAnnotateClear()}
          disabled={controlsDisabled || !canClear}
          onClick={onClear}
        >
          <Trash2 size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
