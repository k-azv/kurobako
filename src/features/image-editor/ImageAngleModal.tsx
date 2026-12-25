import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { api, formatApiError, type ModelSummary } from "@/api/client";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { CircleAlert, LoaderCircle, Rotate3d, RotateCcw, XIcon } from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { useLocale } from "@/lib/i18n";
import {
  IMAGE_ANGLE_AZIMUTH_MAX,
  IMAGE_ANGLE_AZIMUTH_MIN,
  IMAGE_ANGLE_DISTANCES,
  IMAGE_ANGLE_ELEVATION_MAX,
  IMAGE_ANGLE_ELEVATION_MIN,
  IMAGE_ANGLE_EXTRA_PROMPT_MAX,
  createImageAngleDraft,
  imageAngleAzimuthLabel,
  imageAngleDistanceLabel,
  imageAngleElevationLabel,
  isImageAngleDirty,
  type ImageAngleCommitPayload,
  type ImageAngleDistance,
  type ImageAngleDraft,
  type ImageAnglePresetID,
} from "@/lib/imageAngle";
import { isAbortError } from "@/lib/abortError";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { countUnicodeCodePoints } from "@/lib/unicode";
import {
  IMAGE_ANGLE_PRESETS,
  applyImageAngleDrag,
  clampImageAngleElevation,
  computeImageAngleProjection,
  matchImageAnglePreset,
  stepImageAngleDistance,
  wrapImageAngleAzimuth,
  type ImageAngleProjection,
  type ProjectionPoint,
} from "./imageAngleEngine";
import { tryCapturePointer, tryReleasePointer } from "./imageEditorViewport";
import { useCorsStageImage } from "@/components/shared/useCorsStageImage";

export interface ImageAngleModalProps {
  open: boolean;
  sourceURL: string;
  sourceName?: string;
  title?: string;
  onClose: () => void;
  onCommit: (payload: ImageAngleCommitPayload, signal: AbortSignal) => Promise<void>;
}

interface ActiveAngleDrag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startAzimuth: number;
  readonly startElevation: number;
}

type Messages = ReturnType<typeof useLocale>["messages"];

function presetLabel(id: ImageAnglePresetID, messages: Messages): string {
  switch (id) {
    case "front":
      return messages.imageAnglePresetFront();
    case "front_left":
      return messages.imageAnglePresetFrontLeft();
    case "front_right":
      return messages.imageAnglePresetFrontRight();
    case "side":
      return messages.imageAnglePresetSide();
    case "high":
      return messages.imageAnglePresetHigh();
    case "low":
      return messages.imageAnglePresetLow();
  }
}

function modelBannerMessage(
  queryError: boolean,
  protectedMode: boolean,
  messages: Messages,
): string {
  if (queryError) return messages.imageAngleModelLoadFailed();
  if (protectedMode) return messages.imageAngleModelProtected();
  return messages.imageAngleModelNone();
}

function angleSummary(draft: ImageAngleDraft, messages: Messages): string {
  return [
    imageAngleAzimuthLabel(draft.azimuth, messages),
    imageAngleElevationLabel(draft.elevation, messages),
    imageAngleDistanceLabel(draft.distance, messages),
  ].join(" · ");
}

function signedDegrees(degrees: number): string {
  return degrees > 0 ? `+${degrees}°` : `${degrees}°`;
}

function modelKey(model: ModelSummary): string {
  return `${model.provider_id}\u0000${model.model_id}`;
}

function modelLabel(model: ModelSummary): string {
  const displayName = model.display_name || model.model_id;
  return `${displayName} · ${model.provider_name}`;
}

function pointsAttribute(points: readonly ProjectionPoint[]): string {
  return points.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ");
}

function resolveCardSize(
  naturalWidth: number,
  naturalHeight: number,
): { width: number; height: number } {
  const aspect = naturalWidth / naturalHeight;
  const width = Math.min(186, 140 * aspect);
  return { width, height: width / aspect };
}

function AngleBackgroundScene({
  projection,
}: {
  projection: ImageAngleProjection;
}): React.JSX.Element {
  return (
    <svg
      className="image-angle-scene"
      data-testid="image-angle-scene"
      viewBox="-220 -170 440 340"
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      <g className="image-angle-scene-grid">
        {projection.groundGrid.map((line, index) => (
          <polyline key={`grid-${index}`} points={pointsAttribute(line)} />
        ))}
      </g>
      <g className="image-angle-scene-orbit">
        {projection.orbitRings.map((ring, index) => (
          <polygon key={`ring-${index}`} points={pointsAttribute(ring)} />
        ))}
      </g>
    </svg>
  );
}

function AngleCameraLayer({
  projection,
}: {
  projection: ImageAngleProjection;
}): React.JSX.Element | null {
  const [camera, ...frustumBase] = projection.cameraFrustum;
  if (!camera) return null;
  return (
    <svg
      className="image-angle-scene image-angle-scene-foreground"
      data-testid="image-angle-camera-layer"
      viewBox="-220 -170 440 340"
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      <g className="image-angle-scene-frustum">
        <polyline
          className="image-angle-scene-sight"
          points={pointsAttribute([camera, { x: 0, y: 0 }])}
        />
        <polygon points={pointsAttribute(frustumBase)} />
        {frustumBase.map((corner, index) => (
          <line key={`frustum-${index}`} x1={camera.x} y1={camera.y} x2={corner.x} y2={corner.y} />
        ))}
        <circle className="image-angle-scene-camera" cx={camera.x} cy={camera.y} r={4.5} />
      </g>
    </svg>
  );
}

export function ImageAngleModal({
  open,
  sourceURL,
  sourceName,
  title,
  onClose,
  onCommit,
}: ImageAngleModalProps): React.JSX.Element {
  const { messages } = useLocale();
  const { openSettings } = useSettingsModalActions();
  const [draft, setDraft] = useState<ImageAngleDraft>(createImageAngleDraft);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [stageNode, setStageNode] = useState<HTMLDivElement | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActiveAngleDrag | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const controllerRef = useRef<AbortController | null>(null);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);

  const { state: loadState, retry: retryImage } = useCorsStageImage({ open, sourceURL });

  const modelQuery = useQuery({
    queryKey: queryKeys.providers.imageEditModels(),
    queryFn: () => fetchWithTopicFreshness("providers", () => api.generation.listImageEditModels()),
    enabled: open,
  });
  const models = useMemo(() => modelQuery.data?.models ?? [], [modelQuery.data?.models]);
  const protectedMode = modelQuery.data?.protected_mode ?? false;
  const selectedModel = useMemo(
    () => models.find((model) => modelKey(model) === selectedModelKey) ?? models[0] ?? null,
    [models, selectedModelKey],
  );

  const setStageRef = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageNode(node);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, []);

  // 每次开启或切换源图时隔离上一会话的视角参数、提交状态与模型选择
  useEffect(() => {
    sessionRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    dragRef.current = null;
    setDragging(false);
    setDraft(createImageAngleDraft());
    setSubmitting(false);
    setSubmitError(null);
    setSelectedModelKey(null);
  }, [open, sourceURL]);

  const clearSubmitError = useCallback(() => {
    setSubmitError((current) => (current === null ? current : null));
  }, []);

  const updateDraft = useCallback(
    (update: (current: ImageAngleDraft) => ImageAngleDraft) => {
      if (submittingRef.current) return;
      setDraft(update);
      clearSubmitError();
    },
    [clearSubmitError],
  );

  const cancelDrag = useCallback(() => {
    const active = dragRef.current;
    if (!active) return false;
    dragRef.current = null;
    setDragging(false);
    setDraft((current) => ({
      ...current,
      azimuth: active.startAzimuth,
      elevation: active.startElevation,
    }));
    if (stageRef.current) {
      tryReleasePointer(stageRef.current, active.pointerId);
    }
    return true;
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (isImeComposingKeyEvent(event, null)) return;
      // 触发条件：3D 球台拖拽未松手时按下 Escape；
      // 移除后故障：Escape 会冒泡关闭整个模态并丢掉本次拖拽前配置的角度；
      // 守卫测试：tests/imageAngleModal.test.tsx
      if (dragRef.current) {
        cancelDrag();
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [cancelDrag, open]);

  useEffect(() => {
    if (!stageNode) return undefined;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (submittingRef.current) return;
      let delta = 0;
      if (event.deltaY > 0) delta = 1;
      else if (event.deltaY < 0) delta = -1;
      if (delta === 0) return;
      setDraft((current) => ({
        ...current,
        distance: stepImageAngleDistance(current.distance, delta),
      }));
      setSubmitError(null);
    };
    stageNode.addEventListener("wheel", handleWheel, { passive: false });
    return () => stageNode.removeEventListener("wheel", handleWheel);
  }, [stageNode]);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (submittingRef.current || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("button")) return;
    event.preventDefault();
    event.stopPropagation();
    stageRef.current?.focus({ preventScroll: true });
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startAzimuth: draftRef.current.azimuth,
      startElevation: draftRef.current.elevation,
    };
    setDragging(true);
    tryCapturePointer(event.currentTarget, event.pointerId);
  }, []);

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId || submittingRef.current) return;
    event.preventDefault();
    setDraft((current) => ({
      ...current,
      ...applyImageAngleDrag(
        active.startAzimuth,
        active.startElevation,
        event.clientX - active.startX,
        event.clientY - active.startY,
      ),
    }));
  }, []);

  const handlePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    tryReleasePointer(event.currentTarget, event.pointerId);
  }, []);

  const handlePointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const active = dragRef.current;
      if (!active || active.pointerId !== event.pointerId) return;
      cancelDrag();
    },
    [cancelDrag],
  );

  const handleStageKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (submittingRef.current) return;
    if (isImeComposingKeyEvent(event.nativeEvent, null)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const current = draftRef.current;
    let next: ImageAngleDraft;
    switch (event.key) {
      case "ArrowLeft":
        next = { ...current, azimuth: wrapImageAngleAzimuth(current.azimuth - 5) };
        break;
      case "ArrowRight":
        next = { ...current, azimuth: wrapImageAngleAzimuth(current.azimuth + 5) };
        break;
      case "ArrowUp":
        next = { ...current, elevation: clampImageAngleElevation(current.elevation + 5) };
        break;
      case "ArrowDown":
        next = { ...current, elevation: clampImageAngleElevation(current.elevation - 5) };
        break;
      case "+":
      case "=":
        next = {
          ...current,
          distance: stepImageAngleDistance(current.distance, -1),
        };
        break;
      case "-":
      case "_":
        next = {
          ...current,
          distance: stepImageAngleDistance(current.distance, 1),
        };
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    setDraft(next);
    setSubmitError(null);
  }, []);

  const applyPreset = useCallback(
    (id: ImageAnglePresetID) => {
      const preset = IMAGE_ANGLE_PRESETS.find((candidate) => candidate.id === id);
      if (!preset) return;
      updateDraft((current) => ({
        ...current,
        azimuth: preset.azimuth,
        elevation: preset.elevation,
        distance: preset.distance,
      }));
    },
    [updateDraft],
  );

  const resetView = useCallback(() => {
    applyPreset("front");
  }, [applyPreset]);

  const handleAzimuthChange = useCallback(
    (value: number) => {
      updateDraft((current) => ({ ...current, azimuth: wrapImageAngleAzimuth(value) }));
    },
    [updateDraft],
  );

  const handleElevationChange = useCallback(
    (value: number) => {
      updateDraft((current) => ({ ...current, elevation: clampImageAngleElevation(value) }));
    },
    [updateDraft],
  );

  const handleDistanceChange = useCallback(
    (value: ImageAngleDistance | null) => {
      if (value === null) return;
      updateDraft((current) => ({ ...current, distance: value }));
    },
    [updateDraft],
  );

  const handleModelChange = useCallback(
    (value: string | null) => {
      if (value === null) return;
      if (submittingRef.current) return;
      setSelectedModelKey(value);
      clearSubmitError();
    },
    [clearSubmitError],
  );

  const projection = useMemo(
    () => computeImageAngleProjection(draft.azimuth, draft.elevation, draft.distance),
    [draft.azimuth, draft.elevation, draft.distance],
  );
  const matchedPreset = useMemo(() => matchImageAnglePreset(draft), [draft]);
  const summary = useMemo(() => angleSummary(draft, messages), [draft, messages]);
  const extraLength = countUnicodeCodePoints(draft.extra_prompt.trim());
  const extraTooLong = extraLength > IMAGE_ANGLE_EXTRA_PROMPT_MAX;
  const dirty = isImageAngleDirty(draft);
  const modelsReady = !modelQuery.isPending && !modelQuery.isError;
  const canSubmit =
    Boolean(selectedModel) &&
    modelsReady &&
    !protectedMode &&
    models.length > 0 &&
    dirty &&
    !extraTooLong &&
    !submitting;

  const handleSubmit = useCallback(async () => {
    if (!canSubmit || !selectedModel || submittingRef.current) return;
    const sessionId = sessionRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    setSubmitting(true);
    setSubmitError(null);
    const payload: ImageAngleCommitPayload = {
      providerID: selectedModel.provider_id,
      modelID: selectedModel.model_id,
      params: { ...draftRef.current },
    };
    if (loadState.status === "ready") {
      payload.naturalWidth = loadState.naturalWidth;
      payload.naturalHeight = loadState.naturalHeight;
    }
    try {
      await onCommit(payload, controller.signal);
    } catch (error) {
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      if (controller.signal.aborted || isAbortError(error)) {
        setSubmitError(null);
      } else {
        setSubmitError(formatApiError(error, "general", messages.imageAngleCommitFailed()));
      }
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
      if (mountedRef.current && sessionRef.current === sessionId) {
        setSubmitting(false);
      }
    }
  }, [canSubmit, loadState, messages, onCommit, selectedModel]);

  const handleCancel = useCallback(() => {
    if (submittingRef.current) {
      controllerRef.current?.abort();
      return;
    }
    onClose();
  }, [onClose]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !submittingRef.current) {
      onClose();
    }
  };

  const presetItems = useMemo(
    () =>
      IMAGE_ANGLE_PRESETS.map((preset) => ({
        value: preset.id,
        label: presetLabel(preset.id, messages),
      })),
    [messages],
  );
  const distanceItems = useMemo(
    () =>
      IMAGE_ANGLE_DISTANCES.map((distance) => ({
        value: distance,
        label: imageAngleDistanceLabel(distance, messages),
      })),
    [messages],
  );
  const modelItems = useMemo(
    () => models.map((model) => ({ value: modelKey(model), label: modelLabel(model) })),
    [models],
  );

  const cardSize =
    loadState.status === "ready"
      ? resolveCardSize(loadState.naturalWidth, loadState.naturalHeight)
      : null;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="stage"
        className="image-angle-dialog"
        data-testid="image-angle-modal"
        disableEscapeDismiss={submitting}
        initialFocus={stageRef}
      >
        <header className="image-angle-header">
          <DialogTitle className="truncate text-[14px] font-semibold text-ink-primary">
            {title ?? messages.imageAngleTitle()}
          </DialogTitle>
          <button
            type="button"
            className="ui-dialog-close"
            data-testid="image-angle-close"
            aria-label={messages.imageAngleClose()}
            disabled={submitting}
            onClick={() => {
              if (!submittingRef.current) onClose();
            }}
          >
            <XIcon size={15} aria-hidden="true" />
          </button>
        </header>

        <div className="image-angle-body">
          <section className="image-angle-stage-column">
            <div
              ref={setStageRef}
              className="image-angle-stage"
              data-testid="image-angle-stage"
              data-back-facing={projection.backFacing ? "true" : "false"}
              data-dragging={dragging ? "true" : "false"}
              data-disabled={submitting ? "true" : "false"}
              role="group"
              tabIndex={0}
              aria-label={messages.imageAngleStageAria()}
              aria-disabled={submitting || undefined}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerCancel}
              onLostPointerCapture={handlePointerCancel}
              onKeyDown={handleStageKeyDown}
            >
              <AngleBackgroundScene projection={projection} />
              <div className="image-angle-card-poser">
                {loadState.status === "ready" && cardSize ? (
                  <div
                    className="image-angle-card"
                    data-testid="image-angle-card"
                    data-back-facing={projection.backFacing ? "true" : "false"}
                    style={{
                      width: cardSize.width,
                      height: cardSize.height,
                      transform: projection.cardTransform,
                    }}
                  >
                    <img
                      className="image-angle-card-image"
                      src={loadState.objectURL}
                      alt={sourceName ?? messages.imageAngleTitle()}
                      draggable={false}
                    />
                    {projection.backFacing ? (
                      <div className="image-angle-back-overlay" aria-hidden="true" />
                    ) : null}
                  </div>
                ) : null}
                {projection.backFacing && cardSize ? (
                  <span className="image-angle-back-badge" data-testid="image-angle-back-indicator">
                    <Rotate3d size={14} aria-hidden="true" />
                    <span>{messages.imageAngleBackFacing()}</span>
                  </span>
                ) : null}
                {loadState.status === "loading" || loadState.status === "idle" ? (
                  <div className="image-angle-loading" role="status">
                    <LoaderCircle size={20} className="animate-spin" aria-hidden="true" />
                    <span>{messages.imageEditorLoading()}</span>
                  </div>
                ) : null}
                {loadState.status === "error" ? (
                  <div role="alert" className="image-angle-load-error">
                    <CircleAlert size={22} className="text-status-failed" aria-hidden="true" />
                    <p>{messages.imageEditorLoadFailed()}</p>
                    <Button variant="secondary" size="sm" onClick={retryImage}>
                      <RotateCcw size={13} aria-hidden="true" />
                      <span>{messages.imageEditorRetry()}</span>
                    </Button>
                  </div>
                ) : null}
              </div>
              <AngleCameraLayer projection={projection} />
              <div className="image-angle-stage-hud">
                <span className="image-angle-summary" data-testid="image-angle-summary">
                  {summary}
                </span>
              </div>
            </div>
          </section>

          <aside className="image-angle-controls">
            <div className="image-angle-field">
              <span className="image-angle-field-label">{messages.imageAngleModelLabel()}</span>
              {modelQuery.isPending ? (
                <span className="image-angle-model-status" data-testid="image-angle-model-loading">
                  {messages.imageAngleModelLoading()}
                </span>
              ) : null}
              {!modelQuery.isPending &&
              (modelQuery.isError || protectedMode || models.length === 0) ? (
                <div
                  className="image-angle-banner"
                  role="status"
                  data-testid="image-angle-model-banner"
                >
                  <span>{modelBannerMessage(modelQuery.isError, protectedMode, messages)}</span>
                  <Button
                    variant="secondary"
                    size="xs"
                    data-testid="image-angle-manage-providers"
                    onClick={() => openSettings({ section: "providers" })}
                  >
                    {messages.imageAngleManageProviders()}
                  </Button>
                </div>
              ) : null}
              {modelsReady && models.length > 1 ? (
                <Select<string>
                  items={modelItems}
                  value={selectedModel ? modelKey(selectedModel) : null}
                  disabled={submitting}
                  onValueChange={handleModelChange}
                >
                  <SelectTrigger
                    shape="rect"
                    className="image-angle-select"
                    data-testid="image-angle-model-select"
                    aria-label={messages.imageAngleModelLabel()}
                  >
                    <SelectValue>
                      {(current: string | null) => {
                        const model =
                          models.find((candidate) => modelKey(candidate) === current) ??
                          selectedModel;
                        return model ? modelLabel(model) : "";
                      }}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {models.map((model, index) => (
                      <SelectItem
                        key={modelKey(model)}
                        value={modelKey(model)}
                        data-testid={`image-angle-model-option-${index}`}
                      >
                        {modelLabel(model)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
              {modelsReady && models.length === 1 ? (
                <span className="image-angle-model-display" data-testid="image-angle-model-display">
                  {selectedModel ? modelLabel(selectedModel) : ""}
                </span>
              ) : null}
            </div>

            <div className="image-angle-field">
              <span className="image-angle-field-label">{messages.imageAnglePresetLabel()}</span>
              <div className="image-angle-preset-row">
                <Select<ImageAnglePresetID>
                  items={presetItems}
                  value={matchedPreset?.id ?? null}
                  disabled={submitting}
                  onValueChange={(value) => {
                    if (value !== null) applyPreset(value);
                  }}
                >
                  <SelectTrigger
                    shape="rect"
                    className="image-angle-select"
                    data-testid="image-angle-preset-select"
                    aria-label={messages.imageAnglePresetLabel()}
                  >
                    <SelectValue>
                      {(current: ImageAnglePresetID | null) =>
                        current
                          ? presetLabel(current, messages)
                          : messages.imageAnglePresetPlaceholder()
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {IMAGE_ANGLE_PRESETS.map((preset) => (
                      <SelectItem
                        key={preset.id}
                        value={preset.id}
                        data-testid={`image-angle-preset-option-${preset.id}`}
                      >
                        {presetLabel(preset.id, messages)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  variant="ghost"
                  size="xs"
                  className="image-angle-reset"
                  data-testid="image-angle-reset"
                  disabled={submitting}
                  onClick={resetView}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>{messages.imageAngleReset()}</span>
                </Button>
              </div>
            </div>

            <div className="image-angle-field">
              <div className="image-angle-field-head">
                <span className="image-angle-field-label">{messages.imageAngleAzimuthLabel()}</span>
                <span className="image-angle-value" data-testid="image-angle-azimuth-value">
                  {signedDegrees(draft.azimuth)}
                </span>
              </div>
              <Slider
                className="image-angle-slider"
                min={IMAGE_ANGLE_AZIMUTH_MIN}
                max={IMAGE_ANGLE_AZIMUTH_MAX}
                step={1}
                largeStep={10}
                value={draft.azimuth}
                disabled={submitting}
                onValueChange={handleAzimuthChange}
              >
                <SliderControl>
                  <SliderTrack>
                    <SliderIndicator />
                    <SliderThumb aria-label={messages.imageAngleAzimuthLabel()} />
                  </SliderTrack>
                </SliderControl>
              </Slider>
            </div>

            <div className="image-angle-field">
              <div className="image-angle-field-head">
                <span className="image-angle-field-label">
                  {messages.imageAngleElevationLabel()}
                </span>
                <span className="image-angle-value" data-testid="image-angle-elevation-value">
                  {signedDegrees(draft.elevation)}
                </span>
              </div>
              <Slider
                className="image-angle-slider"
                min={IMAGE_ANGLE_ELEVATION_MIN}
                max={IMAGE_ANGLE_ELEVATION_MAX}
                step={1}
                largeStep={10}
                value={draft.elevation}
                disabled={submitting}
                onValueChange={handleElevationChange}
              >
                <SliderControl>
                  <SliderTrack>
                    <SliderIndicator />
                    <SliderThumb aria-label={messages.imageAngleElevationLabel()} />
                  </SliderTrack>
                </SliderControl>
              </Slider>
            </div>

            <div className="image-angle-field">
              <span className="image-angle-field-label">{messages.imageAngleDistanceLabel()}</span>
              <Select<ImageAngleDistance>
                items={distanceItems}
                value={draft.distance}
                disabled={submitting}
                onValueChange={handleDistanceChange}
              >
                <SelectTrigger
                  shape="rect"
                  className="image-angle-select"
                  data-testid="image-angle-distance-select"
                  aria-label={messages.imageAngleDistanceLabel()}
                >
                  <SelectValue>
                    {(current: ImageAngleDistance | null) =>
                      imageAngleDistanceLabel(current ?? "original", messages)
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {IMAGE_ANGLE_DISTANCES.map((distance) => (
                    <SelectItem
                      key={distance}
                      value={distance}
                      data-testid={`image-angle-distance-option-${distance}`}
                    >
                      {imageAngleDistanceLabel(distance, messages)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="image-angle-field">
              <label className="image-angle-field-label" htmlFor="image-angle-extra-input">
                {messages.imageAngleExtraLabel()}
              </label>
              <InputWell
                id="image-angle-extra-input"
                data-testid="image-angle-extra-input"
                radius="sm"
                size="md"
                value={draft.extra_prompt}
                disabled={submitting}
                placeholder={messages.imageAngleExtraPlaceholder()}
                aria-invalid={extraTooLong || undefined}
                aria-describedby={extraTooLong ? "image-angle-extra-error" : undefined}
                onChange={(event) => {
                  const value = event.target.value;
                  updateDraft((current) => ({ ...current, extra_prompt: value }));
                }}
              />
              {extraTooLong ? (
                <p
                  id="image-angle-extra-error"
                  role="alert"
                  className="image-angle-extra-error"
                  data-testid="image-angle-extra-error"
                >
                  {messages.imageAngleExtraTooLong()}
                </p>
              ) : null}
            </div>
          </aside>
        </div>

        {submitError ? (
          <div role="alert" className="image-editor-error-banner" data-testid="image-angle-error">
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{submitError}</span>
          </div>
        ) : null}

        <footer className="image-angle-footer">
          <Button
            variant="secondary"
            size="sm"
            data-testid="image-angle-cancel"
            onClick={handleCancel}
          >
            {submitting ? messages.imageAngleCancelGenerating() : messages.imageEditorCancel()}
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="image-angle-submit"
            disabled={!canSubmit}
            aria-busy={submitting ? "true" : undefined}
            onClick={() => void handleSubmit()}
          >
            {submitting ? (
              <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
            ) : null}
            <span>{messages.imageAngleSubmit()}</span>
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
