import { useEffect, useMemo, useRef, useState } from "react";
import type {
  OverlayFontCatalog,
  OverlayFontOption,
  VideoOverlayTextBackdrop,
  VideoOverlayTextColor,
  VideoOverlayTextWeight,
} from "@/api/client";
import {
  InspectorRow,
  InspectorSection,
  InspectorSliderRow,
  MediaEditorInspector,
} from "@/components/shared/MediaEditorInspector";
import {
  MAX_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT,
  MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT,
  MAX_VIDEO_OVERLAY_TEXT_RUNES,
  MIN_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT,
  MIN_VIDEO_OVERLAY_TEXT_OPACITY_PCT,
  VIDEO_OVERLAY_TEXT_BACKDROPS,
  VIDEO_OVERLAY_TEXT_COLORS,
  VIDEO_OVERLAY_TEXT_POSITION_PRESETS,
  VIDEO_OVERLAY_TEXT_WEIGHTS,
  type VideoOverlayTextPositionPresetID,
} from "@/components/shared/videoOverlayText";
import { Button } from "@/components/ui/button";
import {
  ComboboxCollection,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxRoot,
  ComboboxSearch,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { ChevronDown, CircleAlert, LoaderCircle } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  VIDEO_OVERLAY_TEXT_STYLE_PRESETS,
  clampFontSizePct,
  clampOpacityPct,
  containsCJK,
  countRunes,
  filterOverlayFonts,
  formatOverlayFontLabel,
  formatPermilleAsPctInput,
  matchOverlayStylePreset,
  parsePctInputToPermille,
  type OverlayTextStylePresetID,
  type VideoOverlayTextDraftItem,
} from "./videoOverlayTextModel";

type Messages = ReturnType<typeof useLocale>["messages"];

interface FontGroup {
  readonly value: string;
  readonly label: string;
  readonly items: OverlayFontOption[];
}

export interface VideoOverlayTextSidebarProps {
  readonly selectedItem: VideoOverlayTextDraftItem | undefined;
  readonly disabled: boolean;
  readonly submitting: boolean;
  readonly canSubmit: boolean;
  readonly defaultFontFamily: string;
  readonly fontCatalog: OverlayFontCatalog | null;
  readonly fontLoading: boolean;
  readonly fontLoadError: boolean;
  readonly onRetryFonts: () => void;
  readonly onApplyTextEdit: (
    field: "text" | "start" | "end" | "posX" | "posY" | "size" | "opacity",
    patch: Partial<VideoOverlayTextDraftItem>,
  ) => void;
  readonly onTypingBlur: () => void;
  readonly onCommitPatch: (patch: Partial<VideoOverlayTextDraftItem>) => void;
  readonly onSliderPatch: (patch: Partial<VideoOverlayTextDraftItem>, isDragging: boolean) => void;
  readonly onSliderCommit: () => void;
  readonly onApplyStylePreset: (presetID: OverlayTextStylePresetID) => void;
  readonly onResetTextStyle: () => void;
  readonly onResetTransform: () => void;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

function positionLabel(position: VideoOverlayTextPositionPresetID, messages: Messages): string {
  switch (position) {
    case "top_left":
      return messages.videoOverlayTextPosTopLeft();
    case "top_center":
      return messages.videoOverlayTextPosTopCenter();
    case "top_right":
      return messages.videoOverlayTextPosTopRight();
    case "middle_left":
      return messages.videoOverlayTextPosMiddleLeft();
    case "middle_center":
      return messages.videoOverlayTextPosMiddleCenter();
    case "middle_right":
      return messages.videoOverlayTextPosMiddleRight();
    case "bottom_left":
      return messages.videoOverlayTextPosBottomLeft();
    case "bottom_center":
      return messages.videoOverlayTextPosBottomCenter();
    case "bottom_right":
      return messages.videoOverlayTextPosBottomRight();
  }
}

function presetLabel(presetID: OverlayTextStylePresetID, messages: Messages): string {
  switch (presetID) {
    case "default_outline":
      return messages.videoOverlayTextPresetDefaultOutline();
    case "translucent_box":
      return messages.videoOverlayTextPresetTranslucentBox();
    case "cinema_yellow":
      return messages.videoOverlayTextPresetCinemaYellow();
    case "big_title":
      return messages.videoOverlayTextPresetBigTitle();
  }
}

function colorLabel(color: VideoOverlayTextColor, messages: Messages): string {
  switch (color) {
    case "white":
      return messages.videoOverlayTextColorWhite();
    case "amber":
      return messages.videoOverlayTextColorAmber();
    case "black":
      return messages.videoOverlayTextColorBlack();
    case "red":
      return messages.videoOverlayTextColorRed();
    case "green":
      return messages.videoOverlayTextColorGreen();
    case "blue":
      return messages.videoOverlayTextColorBlue();
  }
}

function weightLabel(weight: VideoOverlayTextWeight, messages: Messages): string {
  return weight === "bold"
    ? messages.videoOverlayTextWeightBold()
    : messages.videoOverlayTextWeightNormal();
}

function backdropLabel(backdrop: VideoOverlayTextBackdrop, messages: Messages): string {
  switch (backdrop) {
    case "outline":
      return messages.videoOverlayTextBackdropOutline();
    case "box":
      return messages.videoOverlayTextBackdropBox();
    case "none":
      return messages.videoOverlayTextBackdropNone();
  }
}

export function VideoOverlayTextSidebar({
  selectedItem,
  disabled,
  submitting,
  canSubmit,
  defaultFontFamily,
  fontCatalog,
  fontLoading,
  fontLoadError,
  onRetryFonts,
  onApplyTextEdit,
  onTypingBlur,
  onCommitPatch,
  onSliderPatch,
  onSliderCommit,
  onApplyStylePreset,
  onResetTextStyle,
  onResetTransform,
  onCancel,
  onConfirm,
}: VideoOverlayTextSidebarProps): React.JSX.Element {
  const { locale, messages } = useLocale();
  const [fontOpen, setFontOpen] = useState(false);
  const [fontQuery, setFontQuery] = useState("");
  const fontSearchRef = useRef<HTMLInputElement | null>(null);

  const [sizeDraft, setSizeDraft] = useState(() => String(selectedItem?.fontSizePct ?? 5));
  const [opacityDraft, setOpacityDraft] = useState(() => String(selectedItem?.opacityPct ?? 100));
  const [posXDraft, setPosXDraft] = useState(() =>
    formatPermilleAsPctInput(selectedItem?.positionXPermille ?? 500),
  );
  const [posYDraft, setPosYDraft] = useState(() =>
    formatPermilleAsPctInput(selectedItem?.positionYPermille ?? 840),
  );

  const focusedFieldRef = useRef<"size" | "opacity" | "posX" | "posY" | null>(null);

  useEffect(() => {
    if (!selectedItem) return;
    if (focusedFieldRef.current !== "size") setSizeDraft(String(selectedItem.fontSizePct));
  }, [selectedItem?.fontSizePct, selectedItem?.id]);

  useEffect(() => {
    if (!selectedItem) return;
    if (focusedFieldRef.current !== "opacity") setOpacityDraft(String(selectedItem.opacityPct));
  }, [selectedItem?.opacityPct, selectedItem?.id]);

  useEffect(() => {
    if (!selectedItem) return;
    if (focusedFieldRef.current !== "posX") {
      setPosXDraft(formatPermilleAsPctInput(selectedItem.positionXPermille));
    }
  }, [selectedItem?.positionXPermille, selectedItem?.id]);

  useEffect(() => {
    if (!selectedItem) return;
    if (focusedFieldRef.current !== "posY") {
      setPosYDraft(formatPermilleAsPctInput(selectedItem.positionYPermille));
    }
  }, [selectedItem?.positionYPermille, selectedItem?.id]);

  const fonts = fontCatalog?.fonts ?? [];
  const allFontGroups = useMemo<FontGroup[]>(() => {
    const cjk = fonts.filter((font) => font.supports_cjk);
    const other = fonts.filter((font) => !font.supports_cjk);
    const groups: FontGroup[] = [];
    if (cjk.length > 0) {
      groups.push({ value: "cjk", label: messages.videoOverlayTextFontGroupCJK(), items: cjk });
    }
    if (other.length > 0) {
      groups.push({
        value: "other",
        label: messages.videoOverlayTextFontGroupOther(),
        items: other,
      });
    }
    return groups;
  }, [fonts, messages]);

  const fontGroups = useMemo<FontGroup[]>(() => {
    if (!fontOpen || !fontQuery.trim()) return allFontGroups;
    const filteredFonts = filterOverlayFonts(fonts, fontQuery);
    const cjk = filteredFonts.filter((font) => font.supports_cjk);
    const other = filteredFonts.filter((font) => !font.supports_cjk);
    const groups: FontGroup[] = [];
    if (cjk.length > 0) {
      groups.push({ value: "cjk", label: messages.videoOverlayTextFontGroupCJK(), items: cjk });
    }
    if (other.length > 0) {
      groups.push({
        value: "other",
        label: messages.videoOverlayTextFontGroupOther(),
        items: other,
      });
    }
    return groups;
  }, [allFontGroups, fontOpen, fontQuery, fonts, messages]);

  const selectedFontMeta = useMemo(() => {
    if (!selectedItem?.fontFamily) return null;
    return fonts.find((font) => font.family === selectedItem.fontFamily) ?? null;
  }, [fonts, selectedItem?.fontFamily]);

  const recommendedCJKFamily = useMemo(() => {
    if (!fontCatalog) return "";
    const preferred = fontCatalog.fonts.find(
      (font) => font.family === fontCatalog.default_family && font.supports_cjk,
    );
    if (preferred) return preferred.family;
    return fontCatalog.fonts.find((font) => font.supports_cjk)?.family ?? "";
  }, [fontCatalog]);

  const showCJKWarning = Boolean(
    selectedItem &&
    selectedFontMeta &&
    !selectedFontMeta.supports_cjk &&
    containsCJK(selectedItem.text),
  );

  let fontTriggerLabel = messages.videoOverlayTextFontPlaceholder();
  if (fontLoading && !selectedItem?.fontFamily) {
    fontTriggerLabel = messages.videoOverlayTextFontLoading();
  } else if (selectedFontMeta) {
    fontTriggerLabel = formatOverlayFontLabel(selectedFontMeta, locale);
  } else if (selectedItem?.fontFamily) {
    fontTriggerLabel = selectedItem.fontFamily;
  }

  const activePreset = selectedItem ? matchOverlayStylePreset(selectedItem) : null;
  const textRuneCount = selectedItem ? countRunes(selectedItem.text) : 0;
  const isZhLocale = locale.toLowerCase().startsWith("zh");

  const isTextStyleDefault = Boolean(
    selectedItem &&
    selectedItem.fontFamily === defaultFontFamily &&
    selectedItem.fontWeight === "normal" &&
    selectedItem.fontSizePct === 5 &&
    selectedItem.color === "white" &&
    selectedItem.opacityPct === MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT,
  );
  const isTransformDefault = Boolean(
    selectedItem &&
    selectedItem.backdrop === "outline" &&
    selectedItem.positionXPermille === 500 &&
    selectedItem.positionYPermille === 840,
  );

  return (
    <MediaEditorInspector
      footer={
        <div className="media-editor-insp-foot-r">
          <Button
            variant="secondary"
            size="sm"
            data-testid="video-overlay-cancel"
            disabled={submitting}
            onClick={onCancel}
          >
            {messages.videoOverlayTextCancel()}
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="video-overlay-confirm"
            disabled={!canSubmit || submitting}
            aria-busy={submitting}
            onClick={onConfirm}
          >
            {submitting ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : null}
            <span>{messages.videoOverlayTextConfirm()}</span>
          </Button>
        </div>
      }
    >
      {selectedItem ? (
        <>
          <InspectorSection
            title={messages.videoOverlayTextBodyLabel()}
            resetLabel={messages.videoOverlayTextResetTextStyle()}
            resetTestID="video-overlay-reset-text"
            resetDisabled={disabled || isTextStyleDefault}
            onReset={onResetTextStyle}
          >
            <div className="media-editor-text-block">
              <textarea
                id="video-overlay-text-input"
                data-testid="video-overlay-text-input"
                className="media-editor-textarea"
                aria-label={messages.videoOverlayTextBodyLabel()}
                rows={2}
                disabled={disabled}
                placeholder={messages.videoOverlayTextBodyPlaceholder()}
                value={selectedItem.text}
                onChange={(event) => onApplyTextEdit("text", { text: event.target.value })}
                onBlur={onTypingBlur}
              />
              <span
                className={cn(
                  "media-editor-text-count",
                  textRuneCount > MAX_VIDEO_OVERLAY_TEXT_RUNES && "is-invalid",
                )}
                data-testid="video-overlay-text-count"
              >
                {`${textRuneCount}/${MAX_VIDEO_OVERLAY_TEXT_RUNES}`}
              </span>
            </div>

            <div className="media-editor-style-presets" role="group">
              {VIDEO_OVERLAY_TEXT_STYLE_PRESETS.map((preset) => {
                const active = activePreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`video-overlay-preset-${preset.id}`}
                    className={cn("media-editor-preset-btn", active && "is-active")}
                    aria-pressed={active}
                    disabled={disabled}
                    onClick={() => onApplyStylePreset(preset.id)}
                  >
                    {presetLabel(preset.id, messages)}
                  </button>
                );
              })}
            </div>

            <InspectorRow label={messages.videoOverlayTextFontLabel()}>
              <ComboboxRoot<OverlayFontOption>
                items={fontGroups}
                filter={null}
                value={selectedFontMeta}
                onValueChange={(font) => {
                  if (!font) return;
                  onCommitPatch({ fontFamily: font.family });
                  setFontOpen(false);
                }}
                isItemEqualToValue={(left, right) => left.family === right.family}
                itemToStringLabel={(font) => formatOverlayFontLabel(font, locale)}
                inputValue={fontQuery}
                onInputValueChange={setFontQuery}
                open={disabled ? false : fontOpen}
                onOpenChange={(nextOpen) => {
                  if (disabled) {
                    setFontOpen(false);
                    return;
                  }
                  if (nextOpen) setFontQuery("");
                  setFontOpen(nextOpen);
                }}
              >
                <ComboboxTrigger
                  type="button"
                  shape="rect"
                  data-testid="video-overlay-font-trigger"
                  className="media-editor-font-trigger"
                  aria-label={messages.videoOverlayTextFontLabel()}
                  disabled={disabled}
                >
                  <span className="min-w-0 flex-1 truncate">{fontTriggerLabel}</span>
                  <ChevronDown size={12} className="flex-none text-ink-muted" aria-hidden="true" />
                </ComboboxTrigger>
                <ComboboxPopup
                  data-testid="video-overlay-font-popup"
                  className="media-editor-font-popup"
                  align="end"
                  side="bottom"
                  sideOffset={6}
                  initialFocus={fontSearchRef}
                >
                  <ComboboxSearch
                    ref={fontSearchRef}
                    data-testid="video-overlay-font-search"
                    aria-label={messages.videoOverlayTextFontSearchPlaceholder()}
                    placeholder={messages.videoOverlayTextFontSearchPlaceholder()}
                  />
                  <ComboboxEmpty>{messages.videoOverlayTextFontEmpty()}</ComboboxEmpty>
                  <ComboboxList className="media-editor-font-list">
                    {(group: FontGroup) => (
                      <ComboboxGroup key={group.value} items={group.items}>
                        <ComboboxGroupLabel>{group.label}</ComboboxGroupLabel>
                        <ComboboxCollection>
                          {(font: OverlayFontOption) => {
                            const primaryLabel = formatOverlayFontLabel(font, locale);
                            const showCanonicalSub =
                              isZhLocale &&
                              Boolean(font.display_name_zh) &&
                              primaryLabel !== font.family;
                            return (
                              <ComboboxItem
                                key={font.family}
                                value={font}
                                data-font-family={font.family}
                                className="media-editor-font-item"
                              >
                                <span className="min-w-0 flex-1 truncate">{primaryLabel}</span>
                                {showCanonicalSub ? (
                                  <span className="media-editor-font-sub">{font.family}</span>
                                ) : null}
                              </ComboboxItem>
                            );
                          }}
                        </ComboboxCollection>
                      </ComboboxGroup>
                    )}
                  </ComboboxList>
                </ComboboxPopup>
              </ComboboxRoot>
            </InspectorRow>

            {fontLoadError ? (
              <div role="status" className="media-editor-inline-warning">
                <CircleAlert size={13} className="flex-none" aria-hidden="true" />
                <span className="min-w-0 flex-1">{messages.videoOverlayTextFontLoadFailed()}</span>
                <button
                  type="button"
                  data-testid="video-overlay-font-retry"
                  className="media-editor-inline-action"
                  onClick={onRetryFonts}
                >
                  {messages.videoOverlayTextFontRetry()}
                </button>
              </div>
            ) : null}

            {showCJKWarning ? (
              <div
                role="status"
                data-testid="video-overlay-cjk-warning"
                className="media-editor-inline-warning"
              >
                <CircleAlert size={13} className="flex-none" aria-hidden="true" />
                <span className="min-w-0 flex-1">{messages.videoOverlayTextFontCJKWarning()}</span>
                {recommendedCJKFamily && recommendedCJKFamily !== selectedItem.fontFamily ? (
                  <button
                    type="button"
                    data-testid="video-overlay-use-recommended-font"
                    className="media-editor-inline-action"
                    onClick={() => onCommitPatch({ fontFamily: recommendedCJKFamily })}
                  >
                    {messages.videoOverlayTextUseRecommendedFont()}
                  </button>
                ) : null}
              </div>
            ) : null}

            <InspectorRow label={messages.videoOverlayTextWeightLabel()}>
              <div
                className="media-editor-seg"
                role="group"
                aria-label={messages.videoOverlayTextWeightLabel()}
              >
                {VIDEO_OVERLAY_TEXT_WEIGHTS.map((weight) => {
                  const active = selectedItem.fontWeight === weight;
                  return (
                    <button
                      key={weight}
                      type="button"
                      data-testid={`video-overlay-weight-${weight}`}
                      className={cn("media-editor-seg-btn", active && "is-active")}
                      aria-pressed={active}
                      disabled={disabled}
                      onClick={() => onCommitPatch({ fontWeight: weight })}
                    >
                      {weightLabel(weight, messages)}
                    </button>
                  );
                })}
              </div>
            </InspectorRow>

            <InspectorSliderRow
              label={messages.videoOverlayTextSizeLabel()}
              sliderAriaLabel={messages.videoOverlayTextSizeLabel()}
              sliderTestID="video-overlay-font-size-slider"
              sliderValue={selectedItem.fontSizePct}
              sliderMin={MIN_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT}
              sliderMax={MAX_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT}
              sliderStep={1}
              inputValue={sizeDraft}
              inputTestID="video-overlay-font-size-input"
              unit="%"
              disabled={disabled}
              onSliderChange={(nextValue, reason) => {
                const clamped = clampFontSizePct(nextValue);
                setSizeDraft(String(clamped));
                onSliderPatch({ fontSizePct: clamped }, reason === "drag");
              }}
              onSliderCommit={onSliderCommit}
              onInputFocus={() => {
                focusedFieldRef.current = "size";
              }}
              onInputChange={(raw) => {
                setSizeDraft(raw);
                const parsed = Number(raw.trim());
                if (raw.trim() !== "" && Number.isFinite(parsed)) {
                  onApplyTextEdit("size", { fontSizePct: clampFontSizePct(parsed) });
                }
              }}
              onInputBlur={() => {
                focusedFieldRef.current = null;
                setSizeDraft(String(selectedItem.fontSizePct));
                onTypingBlur();
              }}
            />

            <InspectorRow label={messages.videoOverlayTextColorLabel()}>
              <div
                className="media-editor-swatches"
                role="group"
                aria-label={messages.videoOverlayTextColorLabel()}
              >
                {VIDEO_OVERLAY_TEXT_COLORS.map((color) => {
                  const active = selectedItem.color === color;
                  const label = colorLabel(color, messages);
                  return (
                    <button
                      key={color}
                      type="button"
                      data-testid={`video-overlay-color-${color}`}
                      data-overlay-color={color}
                      className={cn("media-editor-swatch", active && "is-active")}
                      aria-label={label}
                      aria-pressed={active}
                      title={label}
                      disabled={disabled}
                      onClick={() => onCommitPatch({ color })}
                    >
                      <span className="media-editor-swatch-dot" aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
            </InspectorRow>

            <InspectorSliderRow
              label={messages.videoOverlayTextOpacityLabel()}
              sliderAriaLabel={messages.videoOverlayTextOpacityLabel()}
              sliderTestID="video-overlay-opacity-slider"
              sliderValue={selectedItem.opacityPct}
              sliderMin={MIN_VIDEO_OVERLAY_TEXT_OPACITY_PCT}
              sliderMax={MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT}
              sliderStep={1}
              inputValue={opacityDraft}
              inputTestID="video-overlay-opacity-input"
              unit="%"
              disabled={disabled}
              onSliderChange={(nextValue, reason) => {
                const clamped = clampOpacityPct(nextValue);
                setOpacityDraft(String(clamped));
                onSliderPatch({ opacityPct: clamped }, reason === "drag");
              }}
              onSliderCommit={onSliderCommit}
              onInputFocus={() => {
                focusedFieldRef.current = "opacity";
              }}
              onInputChange={(raw) => {
                setOpacityDraft(raw);
                const parsed = Number(raw.trim());
                if (raw.trim() !== "" && Number.isFinite(parsed)) {
                  onApplyTextEdit("opacity", { opacityPct: clampOpacityPct(parsed) });
                }
              }}
              onInputBlur={() => {
                focusedFieldRef.current = null;
                setOpacityDraft(String(selectedItem.opacityPct));
                onTypingBlur();
              }}
            />
          </InspectorSection>

          <InspectorSection
            title={messages.videoOverlayTextSectionTransform()}
            resetLabel={messages.videoOverlayTextResetTransform()}
            resetTestID="video-overlay-reset-transform"
            resetDisabled={disabled || isTransformDefault}
            onReset={onResetTransform}
          >
            <InspectorRow label={messages.videoOverlayTextBackdropLabel()}>
              <div
                className="media-editor-seg is-three"
                role="group"
                aria-label={messages.videoOverlayTextBackdropLabel()}
              >
                {VIDEO_OVERLAY_TEXT_BACKDROPS.map((backdrop) => {
                  const active = selectedItem.backdrop === backdrop;
                  return (
                    <button
                      key={backdrop}
                      type="button"
                      data-testid={`video-overlay-backdrop-${backdrop}`}
                      className={cn("media-editor-seg-btn", active && "is-active")}
                      aria-pressed={active}
                      disabled={disabled}
                      onClick={() => onCommitPatch({ backdrop })}
                    >
                      {backdropLabel(backdrop, messages)}
                    </button>
                  );
                })}
              </div>
            </InspectorRow>

            <div className="media-editor-drow is-align-start">
              <span className="media-editor-dlbl is-top">
                {messages.videoOverlayTextPositionLabel()}
              </span>
              <div className="media-editor-pos-layout">
                <div
                  className="media-editor-pos-grid"
                  role="group"
                  aria-label={messages.videoOverlayTextPositionLabel()}
                >
                  {VIDEO_OVERLAY_TEXT_POSITION_PRESETS.map((preset) => {
                    const active =
                      selectedItem.positionXPermille === preset.xPermille &&
                      selectedItem.positionYPermille === preset.yPermille;
                    const label = positionLabel(preset.id, messages);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        data-testid={`video-overlay-pos-${preset.id}`}
                        className={cn("media-editor-pos-cell", active && "is-active")}
                        aria-label={label}
                        aria-pressed={active}
                        title={label}
                        disabled={disabled}
                        onClick={() =>
                          onCommitPatch({
                            positionXPermille: preset.xPermille,
                            positionYPermille: preset.yPermille,
                          })
                        }
                      >
                        <span className="media-editor-pos-dot" aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
                <div className="media-editor-xy-col">
                  <label className="media-editor-well media-editor-well--xy">
                    <span className="media-editor-well-unit">X</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      aria-label={messages.videoOverlayTextPosXLabel()}
                      data-testid="video-overlay-pos-x-input"
                      disabled={disabled}
                      value={posXDraft}
                      onFocus={() => {
                        focusedFieldRef.current = "posX";
                      }}
                      onChange={(event) => {
                        const raw = event.target.value;
                        setPosXDraft(raw);
                        const parsed = parsePctInputToPermille(raw);
                        if (parsed !== null) {
                          onApplyTextEdit("posX", { positionXPermille: parsed });
                        }
                      }}
                      onBlur={() => {
                        focusedFieldRef.current = null;
                        setPosXDraft(formatPermilleAsPctInput(selectedItem.positionXPermille));
                        onTypingBlur();
                      }}
                    />
                    <span className="media-editor-well-unit">%</span>
                  </label>
                  <label className="media-editor-well media-editor-well--xy">
                    <span className="media-editor-well-unit">Y</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      aria-label={messages.videoOverlayTextPosYLabel()}
                      data-testid="video-overlay-pos-y-input"
                      disabled={disabled}
                      value={posYDraft}
                      onFocus={() => {
                        focusedFieldRef.current = "posY";
                      }}
                      onChange={(event) => {
                        const raw = event.target.value;
                        setPosYDraft(raw);
                        const parsed = parsePctInputToPermille(raw);
                        if (parsed !== null) {
                          onApplyTextEdit("posY", { positionYPermille: parsed });
                        }
                      }}
                      onBlur={() => {
                        focusedFieldRef.current = null;
                        setPosYDraft(formatPermilleAsPctInput(selectedItem.positionYPermille));
                        onTypingBlur();
                      }}
                    />
                    <span className="media-editor-well-unit">%</span>
                  </label>
                </div>
              </div>
            </div>

            <InspectorRow label={messages.videoOverlayTextTimeRangeLabel()}>
              <div className="media-editor-range-pair">
                <label className="media-editor-well media-editor-well--time">
                  <span className="media-editor-well-unit">
                    {messages.videoOverlayTextInShort()}
                  </span>
                  <input
                    type="text"
                    aria-label={messages.videoOverlayTextStartLabel()}
                    data-testid="video-overlay-start-input"
                    disabled={disabled}
                    value={selectedItem.startInput}
                    onChange={(event) =>
                      onApplyTextEdit("start", { startInput: event.target.value })
                    }
                    onBlur={onTypingBlur}
                  />
                </label>
                <label className="media-editor-well media-editor-well--time">
                  <span className="media-editor-well-unit">
                    {messages.videoOverlayTextOutShort()}
                  </span>
                  <input
                    type="text"
                    aria-label={messages.videoOverlayTextEndLabel()}
                    data-testid="video-overlay-end-input"
                    disabled={disabled}
                    value={selectedItem.endInput}
                    onChange={(event) => onApplyTextEdit("end", { endInput: event.target.value })}
                    onBlur={onTypingBlur}
                  />
                </label>
              </div>
            </InspectorRow>
          </InspectorSection>
        </>
      ) : null}
    </MediaEditorInspector>
  );
}
