import { useMemo, useRef, useState } from "react";
import type {
  OverlayFontCatalog,
  OverlayFontOption,
  VideoOverlayTextBackdrop,
  VideoOverlayTextColor,
  VideoOverlayTextPosition,
  VideoOverlayTextWeight,
} from "@/api/client";
import {
  MAX_VIDEO_OVERLAY_TEXT_ITEMS,
  MAX_VIDEO_OVERLAY_TEXT_RUNES,
  MIN_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT,
  MAX_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT,
  MIN_VIDEO_OVERLAY_TEXT_OPACITY_PCT,
  MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT,
  VIDEO_OVERLAY_TEXT_BACKDROPS,
  VIDEO_OVERLAY_TEXT_COLORS,
  VIDEO_OVERLAY_TEXT_POSITIONS,
  VIDEO_OVERLAY_TEXT_WEIGHTS,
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
import { ChevronDown, CircleAlert, Plus, Trash2 } from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  clampFontSizePct,
  clampOpacityPct,
  containsCJK,
  countRunes,
  filterOverlayFonts,
  formatOverlayFontLabel,
  formatTrimTimecode,
  type VideoOverlayTextDraftItem,
} from "./videoOverlayTextModel";

type Messages = ReturnType<typeof useLocale>["messages"];

interface FontGroup {
  readonly value: string;
  readonly label: string;
  readonly items: OverlayFontOption[];
}

export interface VideoOverlayTextInspectorProps {
  readonly items: readonly VideoOverlayTextDraftItem[];
  readonly selectedIndex: number;
  readonly durationMs: number;
  readonly disabled: boolean;
  readonly canSetIn: boolean;
  readonly canSetOut: boolean;
  readonly fontCatalog: OverlayFontCatalog | null;
  readonly fontLoading: boolean;
  readonly fontLoadError: boolean;
  readonly onRetryFonts: () => void;
  readonly onSelectItem: (index: number) => void;
  readonly onAddTitle: () => void;
  readonly onAddSubtitle: () => void;
  readonly onDeleteItem: (index: number) => void;
  readonly onUpdateSelected: (patch: Partial<VideoOverlayTextDraftItem>) => void;
  readonly onStartInputChange: (value: string) => void;
  readonly onEndInputChange: (value: string) => void;
  readonly onSetIn: () => void;
  readonly onSetOut: () => void;
}

function positionLabel(position: VideoOverlayTextPosition, messages: Messages): string {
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

export function VideoOverlayTextInspector({
  items,
  selectedIndex,
  durationMs,
  disabled,
  canSetIn,
  canSetOut,
  fontCatalog,
  fontLoading,
  fontLoadError,
  onRetryFonts,
  onSelectItem,
  onAddTitle,
  onAddSubtitle,
  onDeleteItem,
  onUpdateSelected,
  onStartInputChange,
  onEndInputChange,
  onSetIn,
  onSetOut,
}: VideoOverlayTextInspectorProps): React.JSX.Element {
  const { locale, messages } = useLocale();
  const [fontOpen, setFontOpen] = useState(false);
  const [fontQuery, setFontQuery] = useState("");
  const fontSearchRef = useRef<HTMLInputElement | null>(null);

  const selectedItem = items[selectedIndex] ?? items[0];
  const atItemLimit = items.length >= MAX_VIDEO_OVERLAY_TEXT_ITEMS;

  const fonts = fontCatalog?.fonts ?? [];
  const filteredFonts = useMemo(() => filterOverlayFonts(fonts, fontQuery), [fonts, fontQuery]);
  const fontGroups = useMemo<FontGroup[]>(() => {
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
  }, [filteredFonts, messages]);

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

  const textRuneCount = selectedItem ? countRunes(selectedItem.text) : 0;
  const isZhLocale = locale.toLowerCase().startsWith("zh");

  return (
    <aside className="video-overlay-inspector" data-testid="video-overlay-inspector">
      <section className="video-overlay-items-section">
        <div className="video-overlay-section-header">
          <span className="video-overlay-section-title">
            {messages.videoOverlayTextItemsHeading(items.length, MAX_VIDEO_OVERLAY_TEXT_ITEMS)}
          </span>
          <div className="video-overlay-preset-buttons">
            <Button
              type="button"
              variant="secondary"
              size="xs"
              data-testid="video-overlay-add-title"
              disabled={disabled || durationMs <= 0 || atItemLimit}
              onClick={onAddTitle}
            >
              <Plus size={12} aria-hidden="true" />
              <span>{messages.videoOverlayTextAddTitle()}</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              data-testid="video-overlay-add-subtitle"
              disabled={disabled || durationMs <= 0 || atItemLimit}
              onClick={onAddSubtitle}
            >
              <Plus size={12} aria-hidden="true" />
              <span>{messages.videoOverlayTextAddSubtitle()}</span>
            </Button>
          </div>
        </div>

        <div className="video-overlay-item-list" data-testid="video-overlay-item-list" role="list">
          {items.map((item, index) => {
            const active = index === selectedIndex;
            const singleLine = item.text.replace(/\s+/g, " ").trim();
            return (
              <div
                key={item.id}
                role="listitem"
                className={cn("video-overlay-item-row", active && "is-active")}
                data-testid={`video-overlay-item-${index}`}
                data-active={active ? "true" : undefined}
              >
                <button
                  type="button"
                  className="video-overlay-item-select"
                  aria-current={active ? "true" : undefined}
                  aria-label={messages.videoOverlayTextItemNumber(index + 1)}
                  onClick={() => onSelectItem(index)}
                >
                  <span className="video-overlay-item-index">{index + 1}</span>
                  <span className="video-overlay-item-summary">
                    <span className={cn("video-overlay-item-text", !singleLine && "is-empty")}>
                      {singleLine || messages.videoOverlayTextItemFallback()}
                    </span>
                    <span className="video-overlay-item-time">
                      {`${formatTrimTimecode(item.startMs)} – ${formatTrimTimecode(item.endMs)}`}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="video-overlay-item-delete"
                  data-testid={`video-overlay-item-delete-${index}`}
                  aria-label={messages.videoOverlayTextDeleteItem(index + 1)}
                  disabled={disabled || items.length <= 1}
                  onClick={() => onDeleteItem(index)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
      </section>

      {selectedItem ? (
        <section className="video-overlay-form">
          <div className="video-overlay-field">
            <div className="video-overlay-field-row">
              <label htmlFor="video-overlay-text-input" className="video-overlay-label">
                {messages.videoOverlayTextBodyLabel()}
              </label>
              <span
                className={cn(
                  "video-overlay-readout",
                  textRuneCount > MAX_VIDEO_OVERLAY_TEXT_RUNES && "is-invalid",
                )}
                data-testid="video-overlay-text-count"
              >
                {`${textRuneCount}/${MAX_VIDEO_OVERLAY_TEXT_RUNES}`}
              </span>
            </div>
            <textarea
              id="video-overlay-text-input"
              data-testid="video-overlay-text-input"
              className="video-overlay-textarea"
              rows={3}
              disabled={disabled}
              placeholder={messages.videoOverlayTextBodyPlaceholder()}
              value={selectedItem.text}
              onChange={(event) => onUpdateSelected({ text: event.target.value })}
            />
          </div>

          <div className="video-overlay-time-grid">
            <label className="video-overlay-field">
              <span className="video-overlay-label">{messages.videoOverlayTextStartLabel()}</span>
              <InputWell
                radius="sm"
                size="sm"
                data-testid="video-overlay-start-input"
                className="video-overlay-time-input"
                disabled={disabled}
                value={selectedItem.startInput}
                onChange={(event) => onStartInputChange(event.target.value)}
              />
            </label>
            <label className="video-overlay-field">
              <span className="video-overlay-label">{messages.videoOverlayTextEndLabel()}</span>
              <InputWell
                radius="sm"
                size="sm"
                data-testid="video-overlay-end-input"
                className="video-overlay-time-input"
                disabled={disabled}
                value={selectedItem.endInput}
                onChange={(event) => onEndInputChange(event.target.value)}
              />
            </label>
            <div className="video-overlay-mark-btns">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                data-testid="video-overlay-set-in"
                disabled={disabled || !canSetIn}
                onClick={onSetIn}
              >
                {messages.videoOverlayTextSetIn()}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                data-testid="video-overlay-set-out"
                disabled={disabled || !canSetOut}
                onClick={onSetOut}
              >
                {messages.videoOverlayTextSetOut()}
              </Button>
            </div>
          </div>

          <div className="video-overlay-field">
            <span className="video-overlay-label">{messages.videoOverlayTextFontLabel()}</span>
            <ComboboxRoot<OverlayFontOption>
              items={fontGroups}
              filter={null}
              value={selectedFontMeta}
              onValueChange={(font) => {
                if (!font) return;
                onUpdateSelected({ fontFamily: font.family });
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
                className="video-overlay-font-trigger"
                aria-label={messages.videoOverlayTextFontLabel()}
                disabled={disabled}
              >
                <span className="min-w-0 flex-1 truncate">{fontTriggerLabel}</span>
                <ChevronDown size={13} className="flex-none text-ink-muted" aria-hidden="true" />
              </ComboboxTrigger>
              <ComboboxPopup
                data-testid="video-overlay-font-popup"
                className="video-overlay-font-popup"
                align="start"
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
                <ComboboxList className="video-overlay-font-list">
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
                              className="video-overlay-font-item"
                            >
                              <span className="min-w-0 flex-1 truncate">{primaryLabel}</span>
                              {showCanonicalSub ? (
                                <span className="video-overlay-font-sub">{font.family}</span>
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

            {fontLoadError ? (
              <div role="status" className="video-overlay-inline-warning">
                <CircleAlert size={13} className="flex-none" aria-hidden="true" />
                <span className="min-w-0 flex-1">{messages.videoOverlayTextFontLoadFailed()}</span>
                <button
                  type="button"
                  data-testid="video-overlay-font-retry"
                  className="video-overlay-inline-action"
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
                className="video-overlay-inline-warning"
              >
                <CircleAlert size={13} className="flex-none" aria-hidden="true" />
                <span className="min-w-0 flex-1">{messages.videoOverlayTextFontCJKWarning()}</span>
                {recommendedCJKFamily && recommendedCJKFamily !== selectedItem.fontFamily ? (
                  <button
                    type="button"
                    data-testid="video-overlay-use-recommended-font"
                    className="video-overlay-inline-action"
                    onClick={() => onUpdateSelected({ fontFamily: recommendedCJKFamily })}
                  >
                    {messages.videoOverlayTextUseRecommendedFont()}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="video-overlay-pos-size-row">
            <div className="video-overlay-field video-overlay-field--pos">
              <span className="video-overlay-label">
                {messages.videoOverlayTextPositionLabel()}
              </span>
              <div
                className="video-overlay-pos-grid"
                role="group"
                aria-label={messages.videoOverlayTextPositionLabel()}
              >
                {VIDEO_OVERLAY_TEXT_POSITIONS.map((position) => {
                  const active = selectedItem.position === position;
                  const label = positionLabel(position, messages);
                  return (
                    <button
                      key={position}
                      type="button"
                      data-testid={`video-overlay-pos-${position}`}
                      className={cn("video-overlay-pos-cell", active && "is-active")}
                      aria-label={label}
                      aria-pressed={active}
                      title={label}
                      disabled={disabled}
                      onClick={() => onUpdateSelected({ position })}
                    >
                      <span className="video-overlay-pos-dot" aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="video-overlay-size-weight-col">
              <div className="video-overlay-field">
                <div className="video-overlay-field-row">
                  <span className="video-overlay-label">
                    {messages.videoOverlayTextSizeLabel()}
                  </span>
                  <span
                    className="video-overlay-readout"
                    data-testid="video-overlay-font-size-value"
                  >
                    {`${selectedItem.fontSizePct}%`}
                  </span>
                </div>
                <Slider
                  min={MIN_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT}
                  max={MAX_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT}
                  step={1}
                  value={selectedItem.fontSizePct}
                  disabled={disabled}
                  data-testid="video-overlay-font-size-slider"
                  aria-label={messages.videoOverlayTextSizeLabel()}
                  className="video-overlay-slider-root"
                  onValueChange={(nextValue) => {
                    const value = Array.isArray(nextValue) ? nextValue[0] : nextValue;
                    if (typeof value === "number") {
                      onUpdateSelected({ fontSizePct: clampFontSizePct(value) });
                    }
                  }}
                >
                  <SliderControl className="video-overlay-slider-control">
                    <SliderTrack className="video-overlay-slider-track">
                      <SliderIndicator />
                      <SliderThumb />
                    </SliderTrack>
                  </SliderControl>
                </Slider>
              </div>

              <div className="video-overlay-field">
                <span className="video-overlay-label">
                  {messages.videoOverlayTextWeightLabel()}
                </span>
                <div
                  className="video-overlay-segment"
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
                        className={cn("video-overlay-segment-btn", active && "is-active")}
                        aria-pressed={active}
                        disabled={disabled}
                        onClick={() => onUpdateSelected({ fontWeight: weight })}
                      >
                        {weightLabel(weight, messages)}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          <div className="video-overlay-field">
            <span className="video-overlay-label">{messages.videoOverlayTextColorLabel()}</span>
            <div
              className="video-overlay-swatches"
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
                    className={cn("video-overlay-swatch", active && "is-active")}
                    aria-label={label}
                    aria-pressed={active}
                    title={label}
                    disabled={disabled}
                    onClick={() => onUpdateSelected({ color })}
                  >
                    <span className="video-overlay-swatch-dot" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="video-overlay-field">
            <span className="video-overlay-label">{messages.videoOverlayTextBackdropLabel()}</span>
            <div
              className="video-overlay-segment video-overlay-segment--3"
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
                    className={cn("video-overlay-segment-btn", active && "is-active")}
                    aria-pressed={active}
                    disabled={disabled}
                    onClick={() => onUpdateSelected({ backdrop })}
                  >
                    {backdropLabel(backdrop, messages)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="video-overlay-field">
            <div className="video-overlay-field-row">
              <span className="video-overlay-label">{messages.videoOverlayTextOpacityLabel()}</span>
              <span className="video-overlay-readout" data-testid="video-overlay-opacity-value">
                {`${selectedItem.opacityPct}%`}
              </span>
            </div>
            <Slider
              min={MIN_VIDEO_OVERLAY_TEXT_OPACITY_PCT}
              max={MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT}
              step={1}
              value={selectedItem.opacityPct}
              disabled={disabled}
              data-testid="video-overlay-opacity-slider"
              aria-label={messages.videoOverlayTextOpacityLabel()}
              className="video-overlay-slider-root"
              onValueChange={(nextValue) => {
                const value = Array.isArray(nextValue) ? nextValue[0] : nextValue;
                if (typeof value === "number") {
                  onUpdateSelected({ opacityPct: clampOpacityPct(value) });
                }
              }}
            >
              <SliderControl className="video-overlay-slider-control">
                <SliderTrack className="video-overlay-slider-track">
                  <SliderIndicator />
                  <SliderThumb />
                </SliderTrack>
              </SliderControl>
            </Slider>
          </div>
        </section>
      ) : null}
    </aside>
  );
}
