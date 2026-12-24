import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  RefObject,
} from "react";
import { useLocale } from "@/lib/i18n";
import {
  buildSmoothBrushPath,
  clampTextAnchor,
  computeAnnotationMetrics,
  computeArrowGeometry,
  getAnnotationBounds,
  measureTextBox,
  resolveTextBackgroundKind,
  type ImageAnnotateColor,
  type ImageAnnotateEditorTool,
  type ImageAnnotateSize,
  type ImageAnnotation,
  type TextWidthMeasurer,
} from "./imageAnnotateEngine";
import type { ImageEditorStageContext } from "./ImageEditorShell";
import type { ImageEditorPoint } from "./imageEditorViewport";

export interface AnnotateEditingText {
  readonly mode: "create" | "edit";
  readonly targetId: string | null;
  readonly anchor: ImageEditorPoint;
  readonly text: string;
  readonly color: ImageAnnotateColor;
  readonly size: ImageAnnotateSize;
}

export interface ImageAnnotateStageOverlayProps {
  readonly context: ImageEditorStageContext;
  readonly activeTool: ImageAnnotateEditorTool;
  readonly submitting: boolean;
  readonly annotations: ReadonlyArray<ImageAnnotation>;
  readonly selectedId: string | null;
  readonly hasDraftGesture: boolean;
  readonly editingText: AnnotateEditingText | null;
  readonly textMeasurer: TextWidthMeasurer;
  readonly svgRef: RefObject<SVGSVGElement | null>;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly onSvgPointerDown: (event: ReactPointerEvent<SVGSVGElement>) => void;
  readonly onSvgPointerMove: (event: ReactPointerEvent<SVGSVGElement>) => void;
  readonly onSvgPointerUp: (event: ReactPointerEvent<SVGSVGElement>) => void;
  readonly onSvgPointerCancel: (event: ReactPointerEvent<SVGSVGElement>) => void;
  readonly onSvgDoubleClick: (event: ReactMouseEvent<SVGSVGElement>) => void;
  readonly onTextChange: (nextText: string) => void;
  readonly onTextCompositionStart: () => void;
  readonly onTextCompositionEnd: () => void;
  readonly onTextKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onTextBlur: () => void;
}

function renderAnnotationElement(
  item: ImageAnnotation,
  metrics: ReturnType<typeof computeAnnotationMetrics>,
  isSelected: boolean,
  textMeasurer: TextWidthMeasurer,
): React.JSX.Element {
  const strokeWidth = metrics.strokeWidths[item.size];

  switch (item.tool) {
    case "brush":
      return (
        <path
          key={item.id}
          data-annotation-id={item.id}
          data-annotate-color={item.color}
          data-selected={isSelected ? "true" : undefined}
          d={buildSmoothBrushPath(item.points)}
          fill="none"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="image-annotate-stroke"
        />
      );
    case "arrow": {
      const geo = computeArrowGeometry(item.start, item.end, strokeWidth);
      const headPoints = `${item.end.x},${item.end.y} ${geo.leftWing.x},${geo.leftWing.y} ${geo.rightWing.x},${geo.rightWing.y}`;
      return (
        <g
          key={item.id}
          data-annotation-id={item.id}
          data-annotate-color={item.color}
          data-selected={isSelected ? "true" : undefined}
        >
          <line
            x1={item.start.x}
            y1={item.start.y}
            x2={geo.shaftEnd.x}
            y2={geo.shaftEnd.y}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            data-annotate-color={item.color}
            className="image-annotate-stroke"
          />
          <polygon
            points={headPoints}
            data-annotate-color={item.color}
            className="image-annotate-fill"
          />
        </g>
      );
    }
    case "rect":
      return (
        <rect
          key={item.id}
          data-annotation-id={item.id}
          data-annotate-color={item.color}
          data-selected={isSelected ? "true" : undefined}
          x={item.x}
          y={item.y}
          width={item.width}
          height={item.height}
          fill="none"
          strokeWidth={strokeWidth}
          strokeLinejoin="round"
          className="image-annotate-stroke"
        />
      );
    case "ellipse":
      return (
        <ellipse
          key={item.id}
          data-annotation-id={item.id}
          data-annotate-color={item.color}
          data-selected={isSelected ? "true" : undefined}
          cx={item.x + item.width / 2}
          cy={item.y + item.height / 2}
          rx={item.width / 2}
          ry={item.height / 2}
          fill="none"
          strokeWidth={strokeWidth}
          className="image-annotate-stroke"
        />
      );
    case "text": {
      const fontSize = metrics.fontSizes[item.size];
      const box = measureTextBox(item.text, fontSize, textMeasurer);
      const bgKind = resolveTextBackgroundKind(item.color);
      return (
        <g
          key={item.id}
          data-annotation-id={item.id}
          data-annotate-color={item.color}
          data-selected={isSelected ? "true" : undefined}
        >
          <rect
            x={item.x}
            y={item.y}
            width={box.width}
            height={box.height}
            rx={box.radius}
            ry={box.radius}
            data-text-bg={bgKind}
            className="image-annotate-text-bg"
          />
          {box.lines.map((line, index) => (
            <text
              key={`${item.id}-${index}`}
              x={item.x + box.padX}
              y={item.y + box.padY + index * box.lineHeight}
              fontSize={box.fontSize}
              fontWeight={600}
              dominantBaseline="hanging"
              xmlSpace="preserve"
              data-annotate-color={item.color}
              className="image-annotate-fill image-annotate-text"
            >
              {line}
            </text>
          ))}
        </g>
      );
    }
  }
}

export function ImageAnnotateStageOverlay({
  context,
  activeTool,
  submitting,
  annotations,
  selectedId,
  hasDraftGesture,
  editingText,
  textMeasurer,
  svgRef,
  textareaRef,
  onSvgPointerDown,
  onSvgPointerMove,
  onSvgPointerUp,
  onSvgPointerCancel,
  onSvgDoubleClick,
  onTextChange,
  onTextCompositionStart,
  onTextCompositionEnd,
  onTextKeyDown,
  onTextBlur,
}: ImageAnnotateStageOverlayProps): React.JSX.Element {
  const { messages } = useLocale();
  const size = { width: context.naturalWidth, height: context.naturalHeight };
  const metrics = computeAnnotationMetrics(size);

  const activeSelected =
    !hasDraftGesture &&
    selectedId &&
    !(editingText?.mode === "edit" && editingText.targetId === selectedId)
      ? (annotations.find((item) => item.id === selectedId) ?? null)
      : null;
  const selectionBounds = activeSelected
    ? getAnnotationBounds(activeSelected, size, textMeasurer)
    : null;
  const selectionStroke = 1.5 / Math.max(context.viewport.scale, 0.05);
  const selectionDash = `${5 / Math.max(context.viewport.scale, 0.05)} ${4 / Math.max(context.viewport.scale, 0.05)}`;

  let textEditor: React.JSX.Element | null = null;
  if (editingText) {
    const fontSize = metrics.fontSizes[editingText.size];
    const box = measureTextBox(editingText.text || " ", fontSize, textMeasurer);
    const clampedAnchor = clampTextAnchor(editingText.anchor, box, size);
    const topLeft = context.imageToStage(clampedAnchor);
    const scale = context.viewport.scale;
    const displayFontSize = Math.max(11, Math.round(fontSize * scale));
    const padX = Math.max(4, Math.round(box.padX * scale));
    const padY = Math.max(2, Math.round(box.padY * scale));
    const bgKind = resolveTextBackgroundKind(editingText.color);
    const width = Math.max(96, Math.ceil(box.width * scale) + 12);
    const height = Math.max(
      Math.ceil(displayFontSize * 1.32) + padY * 2 + 2,
      Math.ceil(box.lines.length * displayFontSize * 1.32) + padY * 2 + 2,
    );

    textEditor = (
      <textarea
        ref={textareaRef}
        data-testid="image-annotate-text-input"
        data-annotate-color={editingText.color}
        data-text-bg={bgKind}
        aria-label={messages.imageEditorAnnotateTextInputAria()}
        placeholder={messages.imageEditorAnnotateTextPlaceholder()}
        value={editingText.text}
        className="image-annotate-text-editor"
        style={{
          left: topLeft.x,
          top: topLeft.y,
          width,
          height,
          padding: `${padY}px ${padX}px`,
          fontSize: displayFontSize,
        }}
        onChange={(event) => onTextChange(event.target.value)}
        onCompositionStart={onTextCompositionStart}
        onCompositionEnd={onTextCompositionEnd}
        onKeyDown={onTextKeyDown}
        onBlur={onTextBlur}
      />
    );
  }

  return (
    <div className="absolute inset-0">
      <svg
        ref={svgRef}
        data-testid="image-annotate-svg"
        data-tool={activeTool}
        data-panning={context.isSpacePanning || submitting ? "true" : "false"}
        aria-label={messages.imageEditorAnnotateStageAria()}
        className="image-annotate-svg"
        viewBox={`0 0 ${context.naturalWidth} ${context.naturalHeight}`}
        style={{
          left: context.viewport.offsetX,
          top: context.viewport.offsetY,
          width: context.viewport.renderedWidth,
          height: context.viewport.renderedHeight,
        }}
        onPointerDown={onSvgPointerDown}
        onPointerMove={onSvgPointerMove}
        onPointerUp={onSvgPointerUp}
        onPointerCancel={onSvgPointerCancel}
        onLostPointerCapture={onSvgPointerCancel}
        onDoubleClick={onSvgDoubleClick}
      >
        {annotations.map((item) => {
          if (editingText?.mode === "edit" && editingText.targetId === item.id) {
            return null;
          }
          return renderAnnotationElement(
            item,
            metrics,
            item.id === selectedId && !hasDraftGesture,
            textMeasurer,
          );
        })}
        {selectionBounds ? (
          <g aria-hidden="true">
            <rect
              x={selectionBounds.x - selectionStroke}
              y={selectionBounds.y - selectionStroke}
              width={selectionBounds.width + selectionStroke * 2}
              height={selectionBounds.height + selectionStroke * 2}
              strokeWidth={selectionStroke * 2}
              strokeDasharray={selectionDash}
              className="image-annotate-selection-backdrop"
            />
            <rect
              x={selectionBounds.x - selectionStroke}
              y={selectionBounds.y - selectionStroke}
              width={selectionBounds.width + selectionStroke * 2}
              height={selectionBounds.height + selectionStroke * 2}
              strokeWidth={selectionStroke}
              strokeDasharray={selectionDash}
              className="image-annotate-selection-ring"
            />
          </g>
        ) : null}
      </svg>
      {textEditor}
    </div>
  );
}
