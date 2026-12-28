import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { LoaderCircle } from "@/components/ui/icons";
import { formatApiError } from "@/lib/errorMessages";
import { useLocale } from "@/lib/i18n";
import type { ImageAnnotateCommitPayload, ImageAnnotateParams } from "@/lib/imageAnnotate";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { isRedoShortcut, isTextEntryTarget, isUndoShortcut } from "@/lib/uiTargets";
import {
  ANNOTATE_DEFAULT_COLOR,
  ANNOTATE_DEFAULT_SIZE,
  clampTextAnchor,
  clearAnnotations,
  computeAnnotationMetrics,
  createAnnotationHistoryState,
  createArrowAnnotation,
  createBrushAnnotation,
  createEllipseAnnotation,
  createRectAnnotation,
  createTextAnnotation,
  hitTestAnnotations,
  isPointInsideImage,
  measureTextBox,
  moveAnnotation,
  pushAnnotationSnapshot,
  redoAnnotationHistory,
  undoAnnotationHistory,
  updateAnnotationStyle,
  updateBrushPoints,
  updateTextAnnotation,
  type AnnotationHistoryState,
  type BrushAnnotation,
  type ImageAnnotateColor,
  type ImageAnnotateEditorTool,
  type ImageAnnotateSize,
  type ImageAnnotation,
} from "./imageAnnotateEngine";
import {
  createCanvasTextMeasurer,
  exportAnnotatedImage,
  readAnnotatePaletteFromDocument,
  type ExportAnnotatedImageErrorCode,
} from "./imageAnnotateExport";
import { ImageAnnotateStageOverlay, type AnnotateEditingText } from "./ImageAnnotateStageOverlay";
import { ImageAnnotateToolbar } from "./ImageAnnotateToolbar";
import {
  ImageEditorShell,
  type ImageEditorStageContext,
  type ImageEditorToolbarContext,
} from "./ImageEditorShell";
import { ImageZoomControls } from "@/components/shared/ImageZoomControls";
import {
  tryCapturePointer,
  tryReleasePointer,
  type ImagePoint,
  type ImageSize,
} from "@/components/shared/imageViewport";

export interface ImageAnnotateModalProps {
  open: boolean;
  sourceURL: string;
  sourceMimeType: string;
  sourceName?: string;
  title?: string;
  onClose: () => void;
  onCommit: (payload: ImageAnnotateCommitPayload) => Promise<void>;
}

type DraftGesture =
  | {
      readonly kind: "create";
      readonly pointerId: number;
      readonly tool: "brush" | "arrow" | "rect" | "ellipse";
      readonly id: string;
      readonly start: ImagePoint;
      readonly preview: ImageAnnotation | null;
    }
  | {
      readonly kind: "move";
      readonly pointerId: number;
      readonly targetId: string;
      readonly startPoint: ImagePoint;
      readonly original: ImageAnnotation;
      readonly preview: ImageAnnotation;
    };

const TOOL_SHORTCUT_MAP: Readonly<Record<string, ImageAnnotateEditorTool>> = {
  v: "select",
  b: "brush",
  a: "arrow",
  r: "rect",
  o: "ellipse",
  t: "text",
};

function computeEffectiveAnnotationCount(
  present: ReadonlyArray<ImageAnnotation>,
  draft: AnnotateEditingText | null,
): number {
  if (!draft) return present.length;
  const hasDraftText = draft.text.trim().length > 0;
  if (draft.mode === "create") {
    return present.length + (hasDraftText ? 1 : 0);
  }
  return hasDraftText ? present.length : Math.max(0, present.length - 1);
}

function exportErrorMessage(
  code: ExportAnnotatedImageErrorCode,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (code) {
    case "empty_annotations":
      return messages.imageEditorAnnotateErrorEmpty();
    case "invalid_dimensions":
      return messages.imageEditorAnnotateErrorInvalidDimensions();
    case "exceeds_side_limit":
      return messages.imageEditorAnnotateErrorExceedsSide();
    case "exceeds_pixel_limit":
      return messages.imageEditorAnnotateErrorExceedsPixels();
    case "canvas_unavailable":
    case "encode_failed":
      return messages.imageEditorAnnotateErrorEncodeFailed();
  }
}

function buildCreatePreview(
  gesture: Extract<DraftGesture, { kind: "create" }>,
  currentPoint: ImagePoint,
  style: { color: ImageAnnotateColor; size: ImageAnnotateSize },
  imageSize: ImageSize,
  shiftKey: boolean,
): ImageAnnotation | null {
  switch (gesture.tool) {
    case "brush": {
      const base =
        (gesture.preview as BrushAnnotation | null) ??
        createBrushAnnotation({
          id: gesture.id,
          start: gesture.start,
          color: style.color,
          size: style.size,
          imageSize,
        });
      return base ? updateBrushPoints(base, currentPoint, imageSize) : null;
    }
    case "arrow":
      return createArrowAnnotation({
        id: gesture.id,
        start: gesture.start,
        end: currentPoint,
        color: style.color,
        size: style.size,
        imageSize,
        shiftKey,
      });
    case "rect":
      return createRectAnnotation({
        id: gesture.id,
        start: gesture.start,
        end: currentPoint,
        color: style.color,
        size: style.size,
        imageSize,
        shiftKey,
      });
    case "ellipse":
      return createEllipseAnnotation({
        id: gesture.id,
        start: gesture.start,
        end: currentPoint,
        color: style.color,
        size: style.size,
        imageSize,
        shiftKey,
      });
  }
}

function focusStageFrom(svg: SVGSVGElement | null): void {
  const stage = svg?.closest<HTMLElement>('[data-testid="image-editor-stage"]');
  if (stage && document.activeElement !== stage) {
    stage.focus({ preventScroll: true });
  }
}

export function ImageAnnotateModal({
  open,
  sourceURL,
  sourceMimeType,
  sourceName,
  title,
  onClose,
  onCommit,
}: ImageAnnotateModalProps): React.JSX.Element {
  const { messages } = useLocale();
  const [activeTool, setActiveTool] = useState<ImageAnnotateEditorTool>("brush");
  const [activeColor, setActiveColor] = useState<ImageAnnotateColor>(ANNOTATE_DEFAULT_COLOR);
  const [activeSize, setActiveSize] = useState<ImageAnnotateSize>(ANNOTATE_DEFAULT_SIZE);
  const [history, setHistory] = useState<AnnotationHistoryState>(createAnnotationHistoryState);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draftGesture, setDraftGesture] = useState<DraftGesture | null>(null);
  const [editingText, setEditingText] = useState<AnnotateEditingText | null>(null);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [imageSize, setImageSize] = useState<ImageSize | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const nextIdRef = useRef(0);
  const stageContextRef = useRef<ImageEditorStageContext | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const historyRef = useRef(history);
  historyRef.current = history;
  const draftGestureRef = useRef<DraftGesture | null>(null);
  draftGestureRef.current = draftGesture;
  const editingTextRef = useRef<AnnotateEditingText | null>(null);
  editingTextRef.current = editingText;
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const imageSizeRef = useRef<ImageSize | null>(null);
  imageSizeRef.current = imageSize;
  const discardConfirmOpenRef = useRef(false);
  discardConfirmOpenRef.current = discardConfirmOpen;
  const submittingRef = useRef(false);
  submittingRef.current = submitting;
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);

  const textMeasurer = useMemo(() => createCanvasTextMeasurer(), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 每次开启或切换源图时隔离上一会话的批注对象、局部历史、选中态、文字草稿与错误
  useEffect(() => {
    sessionRef.current += 1;
    nextIdRef.current = 0;
    stageContextRef.current = null;
    composingRef.current = false;
    draftGestureRef.current = null;
    editingTextRef.current = null;
    selectedIdRef.current = null;
    setActiveTool("brush");
    setActiveColor(ANNOTATE_DEFAULT_COLOR);
    setActiveSize(ANNOTATE_DEFAULT_SIZE);
    setHistory(createAnnotationHistoryState());
    setSelectedId(null);
    setDraftGesture(null);
    setEditingText(null);
    setDiscardConfirmOpen(false);
    setImageSize(null);
    setSubmitting(false);
    setSubmitError(null);
  }, [open, sourceURL]);

  useEffect(() => {
    if (editingText && textareaRef.current) {
      textareaRef.current.focus({ preventScroll: true });
    }
  }, [editingText]);

  const allocateId = useCallback((): string => {
    nextIdRef.current += 1;
    return `ann-${nextIdRef.current}`;
  }, []);

  const cancelDraftGesture = useCallback((): boolean => {
    const active = draftGestureRef.current;
    if (!active) return false;
    draftGestureRef.current = null;
    setDraftGesture(null);
    if (svgRef.current) {
      tryReleasePointer(svgRef.current, active.pointerId);
    }
    return true;
  }, []);

  const settleEditingText = useCallback((): ReadonlyArray<ImageAnnotation> => {
    const current = editingTextRef.current;
    const currentHistory = historyRef.current;
    if (!current) return currentHistory.present;

    editingTextRef.current = null;
    composingRef.current = false;
    setEditingText(null);

    const size = imageSizeRef.current;
    if (!size) return currentHistory.present;

    if (current.mode === "create") {
      const created = createTextAnnotation({
        id: allocateId(),
        anchor: current.anchor,
        text: current.text,
        color: current.color,
        size: current.size,
        imageSize: size,
        measureLine: textMeasurer,
      });
      if (!created) return currentHistory.present;
      const nextPresent = [...currentHistory.present, created];
      setHistory((prev) => pushAnnotationSnapshot(prev, nextPresent));
      setSubmitError(null);
      return nextPresent;
    }

    const existing = currentHistory.present.find((item) => item.id === current.targetId);
    if (!existing || existing.tool !== "text") return currentHistory.present;

    const styled = { ...existing, color: current.color, size: current.size };
    const updated = updateTextAnnotation(styled, current.text, size, textMeasurer);
    if (!updated) {
      const nextPresent = currentHistory.present.filter((item) => item.id !== existing.id);
      setHistory((prev) => pushAnnotationSnapshot(prev, nextPresent));
      if (selectedIdRef.current === existing.id) setSelectedId(null);
      setSubmitError(null);
      return nextPresent;
    }
    if (
      updated.text === existing.text &&
      updated.color === existing.color &&
      updated.size === existing.size &&
      updated.x === existing.x &&
      updated.y === existing.y
    ) {
      return currentHistory.present;
    }
    const nextPresent = currentHistory.present.map((item) =>
      item.id === existing.id ? updated : item,
    );
    setHistory((prev) => pushAnnotationSnapshot(prev, nextPresent));
    setSubmitError(null);
    return nextPresent;
  }, [allocateId, textMeasurer]);

  const computeEffectiveCount = useCallback(
    (): number =>
      computeEffectiveAnnotationCount(historyRef.current.present, editingTextRef.current),
    [],
  );

  const effectiveCount = useMemo(
    () => computeEffectiveAnnotationCount(history.present, editingText),
    [editingText, history.present],
  );

  const selectedAnnotation = useMemo(
    () => history.present.find((item) => item.id === selectedId) ?? null,
    [history.present, selectedId],
  );

  const displayedColor = editingText?.color ?? selectedAnnotation?.color ?? activeColor;
  const displayedSize = editingText?.size ?? selectedAnnotation?.size ?? activeSize;
  const isTextSizeMode =
    activeTool === "text" || Boolean(editingText) || selectedAnnotation?.tool === "text";

  const selectTool = useCallback(
    (nextTool: ImageAnnotateEditorTool) => {
      if (submittingRef.current) return;
      if (editingTextRef.current) {
        settleEditingText();
      }
      cancelDraftGesture();
      setActiveTool(nextTool);
      if (nextTool !== "select") {
        setSelectedId(null);
      }
    },
    [cancelDraftGesture, settleEditingText],
  );

  const applyColor = useCallback((nextColor: ImageAnnotateColor) => {
    if (submittingRef.current) return;
    setActiveColor(nextColor);
    if (editingTextRef.current) {
      setEditingText((prev) => (prev ? { ...prev, color: nextColor } : null));
      return;
    }
    const targetId = selectedIdRef.current;
    if (!targetId) return;
    const present = historyRef.current.present;
    const existing = present.find((item) => item.id === targetId);
    if (!existing || existing.color === nextColor) return;
    const nextPresent = present.map((item) =>
      item.id === targetId ? updateAnnotationStyle(item, { color: nextColor }) : item,
    );
    setHistory((prev) => pushAnnotationSnapshot(prev, nextPresent));
    setSubmitError(null);
  }, []);

  const applySize = useCallback(
    (nextSize: ImageAnnotateSize) => {
      if (submittingRef.current) return;
      setActiveSize(nextSize);
      if (editingTextRef.current) {
        setEditingText((prev) => (prev ? { ...prev, size: nextSize } : null));
        return;
      }
      const targetId = selectedIdRef.current;
      if (!targetId) return;
      const present = historyRef.current.present;
      const existing = present.find((item) => item.id === targetId);
      if (!existing || existing.size === nextSize) return;
      const size = imageSizeRef.current;
      const nextPresent = present.map((item) => {
        if (item.id !== targetId) return item;
        const updated = updateAnnotationStyle(item, { size: nextSize });
        if (updated.tool === "text" && size) {
          const metrics = computeAnnotationMetrics(size);
          const box = measureTextBox(updated.text, metrics.fontSizes[updated.size], textMeasurer);
          const clamped = clampTextAnchor({ x: updated.x, y: updated.y }, box, size);
          return { ...updated, x: clamped.x, y: clamped.y };
        }
        return updated;
      });
      setHistory((prev) => pushAnnotationSnapshot(prev, nextPresent));
      setSubmitError(null);
    },
    [textMeasurer],
  );

  const stepHistory = useCallback(
    (direction: "undo" | "redo") => {
      if (submittingRef.current) return;
      if (editingTextRef.current) {
        settleEditingText();
      }
      cancelDraftGesture();
      setHistory((prev) => {
        const next =
          direction === "undo" ? undoAnnotationHistory(prev) : redoAnnotationHistory(prev);
        if (
          selectedIdRef.current &&
          !next.present.some((item) => item.id === selectedIdRef.current)
        ) {
          setSelectedId(null);
        }
        return next;
      });
    },
    [cancelDraftGesture, settleEditingText],
  );

  const performUndo = useCallback(() => stepHistory("undo"), [stepHistory]);
  const performRedo = useCallback(() => stepHistory("redo"), [stepHistory]);

  const performClear = useCallback(() => {
    if (submittingRef.current) return;
    if (editingTextRef.current) {
      editingTextRef.current = null;
      setEditingText(null);
    }
    cancelDraftGesture();
    setSelectedId(null);
    setHistory((prev) => clearAnnotations(prev));
    setSubmitError(null);
  }, [cancelDraftGesture]);

  const deleteSelected = useCallback(() => {
    if (submittingRef.current) return;
    const targetId = selectedIdRef.current;
    if (!targetId) return;
    const present = historyRef.current.present;
    if (!present.some((item) => item.id === targetId)) return;
    setHistory((prev) =>
      pushAnnotationSnapshot(
        prev,
        prev.present.filter((item) => item.id !== targetId),
      ),
    );
    setSelectedId(null);
    setSubmitError(null);
  }, []);

  const requestClose = useCallback(() => {
    if (submittingRef.current) return;
    if (computeEffectiveCount() > 0) {
      setDiscardConfirmOpen(true);
      return;
    }
    onClose();
  }, [computeEffectiveCount, onClose]);

  const closeDiscardConfirm = useCallback(() => {
    setDiscardConfirmOpen(false);
    focusStageFrom(svgRef.current);
  }, []);

  const handleEscapeDismiss = useCallback(() => {
    if (submittingRef.current) return;
    if (discardConfirmOpenRef.current) {
      closeDiscardConfirm();
      return;
    }
    if (editingTextRef.current) {
      settleEditingText();
      focusStageFrom(svgRef.current);
      return;
    }
    if (cancelDraftGesture()) return;
    if (selectedIdRef.current !== null) {
      setSelectedId(null);
      return;
    }
    if (computeEffectiveCount() > 0) {
      setDiscardConfirmOpen(true);
      return;
    }
    onClose();
  }, [cancelDraftGesture, closeDiscardConfirm, computeEffectiveCount, onClose, settleEditingText]);

  useEffect(() => {
    if (!open) return undefined;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (discardConfirmOpenRef.current) return;
      if (event.key === "Escape") return;
      if (isImeComposingKeyEvent(event, composingRef.current)) return;
      if (isTextEntryTarget(event.target)) return;

      if (isUndoShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        performUndo();
        return;
      }
      if (isRedoShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        performRedo();
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        if (selectedIdRef.current || submittingRef.current) {
          event.preventDefault();
          event.stopPropagation();
          deleteSelected();
        }
        return;
      }
      if (submittingRef.current) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const shortcutTool = TOOL_SHORTCUT_MAP[event.key.toLowerCase()];
      if (shortcutTool) {
        event.preventDefault();
        event.stopPropagation();
        selectTool(shortcutTool);
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [deleteSelected, open, performRedo, performUndo, selectTool]);

  const handleImageLoaded = useCallback(
    ({ naturalWidth, naturalHeight }: { naturalWidth: number; naturalHeight: number }) => {
      setImageSize({ width: naturalWidth, height: naturalHeight });
      setSubmitError(null);
    },
    [],
  );

  const handleSvgPointerDown = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      const ctx = stageContextRef.current;
      const size = imageSizeRef.current;
      if (!ctx || !size || submittingRef.current || ctx.isSpacePanning) return;
      if (event.button !== 0) return;

      if (editingTextRef.current) {
        event.preventDefault();
        event.stopPropagation();
        settleEditingText();
        focusStageFrom(svgRef.current);
        return;
      }

      const imagePoint = ctx.stageToImage(ctx.stagePointFromClient(event.clientX, event.clientY));

      if (activeTool === "select") {
        event.stopPropagation();
        const hit = hitTestAnnotations(
          historyRef.current.present,
          imagePoint,
          ctx.viewport.scale,
          size,
          textMeasurer,
        );
        if (!hit) {
          setSelectedId(null);
          return;
        }
        setSelectedId(hit.id);
        setDraftGesture({
          kind: "move",
          pointerId: event.pointerId,
          targetId: hit.id,
          startPoint: imagePoint,
          original: hit,
          preview: hit,
        });
        tryCapturePointer(event.currentTarget, event.pointerId);
        return;
      }

      if (!isPointInsideImage(imagePoint, size)) return;

      event.preventDefault();
      event.stopPropagation();

      if (activeTool === "text") {
        const metrics = computeAnnotationMetrics(size);
        const initialBox = measureTextBox(" ", metrics.fontSizes[activeSize], textMeasurer);
        const clamped = clampTextAnchor(imagePoint, initialBox, size);
        setEditingText({
          mode: "create",
          targetId: null,
          anchor: clamped,
          text: "",
          color: activeColor,
          size: activeSize,
        });
        return;
      }

      const id = allocateId();
      const initialPreview =
        activeTool === "brush"
          ? createBrushAnnotation({
              id,
              start: imagePoint,
              color: activeColor,
              size: activeSize,
              imageSize: size,
            })
          : null;
      setDraftGesture({
        kind: "create",
        pointerId: event.pointerId,
        tool: activeTool,
        id,
        start: imagePoint,
        preview: initialPreview,
      });
      tryCapturePointer(event.currentTarget, event.pointerId);
    },
    [activeColor, activeSize, activeTool, allocateId, settleEditingText, textMeasurer],
  );

  const handleSvgPointerMove = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      const active = draftGestureRef.current;
      const ctx = stageContextRef.current;
      const size = imageSizeRef.current;
      if (!active || active.pointerId !== event.pointerId || !ctx || !size) return;

      event.preventDefault();
      event.stopPropagation();
      const currentPoint = ctx.stageToImage(ctx.stagePointFromClient(event.clientX, event.clientY));
      if (active.kind === "move") {
        const moved = moveAnnotation(
          active.original,
          currentPoint.x - active.startPoint.x,
          currentPoint.y - active.startPoint.y,
          size,
          textMeasurer,
        );
        setDraftGesture({ ...active, preview: moved });
        return;
      }
      const preview = buildCreatePreview(
        active,
        currentPoint,
        { color: activeColor, size: activeSize },
        size,
        event.shiftKey,
      );
      setDraftGesture({ ...active, preview });
    },
    [activeColor, activeSize, textMeasurer],
  );

  const handleSvgPointerUp = useCallback((event: ReactPointerEvent<SVGSVGElement>) => {
    const active = draftGestureRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    draftGestureRef.current = null;
    setDraftGesture(null);
    tryReleasePointer(event.currentTarget, event.pointerId);

    if (active.kind === "create") {
      if (!active.preview) return;
      const committed = active.preview;
      setHistory((prev) => pushAnnotationSnapshot(prev, [...prev.present, committed]));
      setSubmitError(null);
      return;
    }

    if (active.preview !== active.original) {
      setHistory((prev) =>
        pushAnnotationSnapshot(
          prev,
          prev.present.map((item) => (item.id === active.targetId ? active.preview : item)),
        ),
      );
      setSubmitError(null);
    }
  }, []);

  const handleSvgPointerCancel = useCallback((event: ReactPointerEvent<SVGSVGElement>) => {
    const active = draftGestureRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    draftGestureRef.current = null;
    setDraftGesture(null);
    tryReleasePointer(event.currentTarget, event.pointerId);
  }, []);

  const handleSvgDoubleClick = useCallback(
    (event: React.MouseEvent<SVGSVGElement>) => {
      const ctx = stageContextRef.current;
      const size = imageSizeRef.current;
      if (!ctx || !size || submittingRef.current || ctx.isSpacePanning) return;
      if (activeTool !== "select") return;
      const imagePoint = ctx.stageToImage(ctx.stagePointFromClient(event.clientX, event.clientY));
      const hit = hitTestAnnotations(
        historyRef.current.present,
        imagePoint,
        ctx.viewport.scale,
        size,
        textMeasurer,
      );
      if (!hit || hit.tool !== "text") return;
      event.preventDefault();
      event.stopPropagation();
      setSelectedId(hit.id);
      setEditingText({
        mode: "edit",
        targetId: hit.id,
        anchor: { x: hit.x, y: hit.y },
        text: hit.text,
        color: hit.color,
        size: hit.size,
      });
    },
    [activeTool, textMeasurer],
  );

  const handleTextareaKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeComposingKeyEvent(event.nativeEvent, composingRef.current)) {
        event.stopPropagation();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        settleEditingText();
        focusStageFrom(svgRef.current);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        settleEditingText();
        focusStageFrom(svgRef.current);
        return;
      }
      event.stopPropagation();
    },
    [settleEditingText],
  );

  const handleConfirm = useCallback(async () => {
    const ctx = stageContextRef.current;
    if (!ctx || submittingRef.current) return;

    const annotationsToExport = editingTextRef.current
      ? settleEditingText()
      : historyRef.current.present;
    if (annotationsToExport.length === 0) return;

    const sessionId = sessionRef.current;
    setSubmitting(true);
    setSubmitError(null);

    try {
      const palette = readAnnotatePaletteFromDocument();
      const exported = await exportAnnotatedImage({
        source: ctx.image,
        naturalWidth: ctx.naturalWidth,
        naturalHeight: ctx.naturalHeight,
        annotations: annotationsToExport,
        sourceMimeType,
        sourceName,
        palette,
        measureLine: textMeasurer,
      });
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      if (!exported.ok) {
        setSubmitError(exportErrorMessage(exported.code, messages));
        return;
      }

      const params: ImageAnnotateParams = {
        source_width: ctx.naturalWidth,
        source_height: ctx.naturalHeight,
        annotation_count: exported.annotationCount,
        tools_used: exported.toolsUsed,
      };
      await onCommit({
        blob: exported.blob,
        fileName: exported.fileName,
        mimeType: exported.mimeType,
        params,
      });
    } catch (error) {
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      setSubmitError(formatApiError(error, "general", messages.imageEditorAnnotateCommitFailed()));
    } finally {
      if (mountedRef.current && sessionRef.current === sessionId) {
        setSubmitting(false);
      }
    }
  }, [messages, onCommit, settleEditingText, sourceMimeType, sourceName, textMeasurer]);

  const keepTextareaFocusOnMouseDown = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    if (editingTextRef.current) {
      event.preventDefault();
    }
  }, []);

  const renderTopToolbar = (toolbar: ImageEditorToolbarContext) => (
    <ImageAnnotateToolbar
      ready={toolbar.ready}
      submitting={submitting}
      activeTool={activeTool}
      displayedColor={displayedColor}
      displayedSize={displayedSize}
      isTextSizeMode={isTextSizeMode}
      canUndo={history.past.length > 0}
      canRedo={history.future.length > 0}
      canClear={history.present.length > 0 || Boolean(editingText)}
      onSelectTool={selectTool}
      onSelectColor={applyColor}
      onSelectSize={applySize}
      onUndo={performUndo}
      onRedo={performRedo}
      onClear={performClear}
      onKeepTextFocusMouseDown={keepTextareaFocusOnMouseDown}
    />
  );

  const renderStageOverlay = (context: ImageEditorStageContext) => {
    stageContextRef.current = context;
    const renderedItems: ImageAnnotation[] = history.present.map((item) => {
      if (draftGesture?.kind === "move" && draftGesture.targetId === item.id) {
        return draftGesture.preview;
      }
      return item;
    });
    if (draftGesture?.kind === "create" && draftGesture.preview) {
      renderedItems.push(draftGesture.preview);
    }

    return (
      <ImageAnnotateStageOverlay
        context={context}
        activeTool={activeTool}
        submitting={submitting}
        annotations={renderedItems}
        selectedId={selectedId}
        hasDraftGesture={Boolean(draftGesture)}
        editingText={editingText}
        textMeasurer={textMeasurer}
        svgRef={svgRef}
        textareaRef={textareaRef}
        onSvgPointerDown={handleSvgPointerDown}
        onSvgPointerMove={handleSvgPointerMove}
        onSvgPointerUp={handleSvgPointerUp}
        onSvgPointerCancel={handleSvgPointerCancel}
        onSvgDoubleClick={handleSvgDoubleClick}
        onTextChange={(nextText) =>
          setEditingText((prev) => (prev ? { ...prev, text: nextText } : null))
        }
        onTextCompositionStart={() => {
          composingRef.current = true;
        }}
        onTextCompositionEnd={() => {
          composingRef.current = false;
        }}
        onTextKeyDown={handleTextareaKeyDown}
        onTextBlur={() => {
          if (!discardConfirmOpenRef.current && !submittingRef.current) {
            settleEditingText();
          }
        }}
      />
    );
  };

  const renderToolbarControls = (toolbar: ImageEditorToolbarContext) => (
    <div className="image-annotate-footer-left">
      <span data-testid="image-annotate-count" className="image-editor-readout">
        {messages.imageEditorAnnotateCount(effectiveCount)}
      </span>
      <ImageZoomControls controls={toolbar} />
    </div>
  );

  const footerActions = (
    <>
      <Button variant="secondary" size="sm" disabled={submitting} onClick={requestClose}>
        {messages.imageEditorCancel()}
      </Button>
      <Button
        variant="primary"
        size="sm"
        disabled={!imageSize || effectiveCount === 0 || submitting}
        aria-busy={submitting}
        onClick={() => void handleConfirm()}
      >
        {submitting ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : null}
        <span>{messages.imageEditorAnnotateConfirm()}</span>
      </Button>
    </>
  );

  return (
    <>
      <ImageEditorShell
        open={open}
        title={title ?? messages.imageEditorAnnotateTitle()}
        sourceURL={sourceURL}
        sourceAlt={sourceName}
        submitting={submitting}
        errorBanner={submitError}
        onClose={requestClose}
        onEscapeDismiss={handleEscapeDismiss}
        onImageLoaded={handleImageLoaded}
        renderTopToolbar={renderTopToolbar}
        renderStageOverlay={renderStageOverlay}
        renderToolbarControls={renderToolbarControls}
        footerActions={footerActions}
      />

      <Dialog
        open={discardConfirmOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeDiscardConfirm();
        }}
      >
        <DialogContent size="compact" onEscapeDismiss={closeDiscardConfirm}>
          <DialogTitle className="text-[14px] font-semibold text-ink-primary">
            {messages.imageEditorAnnotateDiscardTitle()}
          </DialogTitle>
          <DialogDescription className="mt-2 text-[13px] leading-relaxed text-ink-secondary">
            {messages.imageEditorAnnotateDiscardDescription()}
          </DialogDescription>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={closeDiscardConfirm}>
              {messages.imageEditorAnnotateDiscardKeep()}
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() => {
                setDiscardConfirmOpen(false);
                onClose();
              }}
            >
              {messages.imageEditorAnnotateDiscardConfirm()}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
