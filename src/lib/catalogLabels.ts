import { activeMessages } from "@/lib/i18n";

export interface ParameterOptionLike {
  value: string;
  label?: string;
  fallback_label?: string;
}

export interface ParameterLike {
  key: string;
  kind?: string;
}

export function siteLabel(siteID: string): string {
  const messages = activeMessages();
  switch (siteID) {
    case "cn":
      return messages.catalogSiteCn();
    case "intl":
      return messages.catalogSiteIntl();
    default:
      return siteID;
  }
}

export function catalogModeLabel(modeID: string): string {
  const messages = activeMessages();
  const normalized = modeID.trim();
  if (!normalized) return messages.catalogModeDefault();
  switch (normalized) {
    case "text-to-image":
      return messages.catalogModeTextToImage();
    case "reference":
      return messages.catalogModeReferenceToImage();
    case "text-to-video":
      return messages.catalogModeTextToVideo();
    case "first-frame":
      return messages.catalogModeFirstFrame();
    case "first-last-frame":
      return messages.catalogModeFirstLastFrame();
    case "omni-reference":
      return messages.catalogModeOmniReference();
    case "tts":
      return messages.catalogModeTextToSpeech();
    case "music":
      return messages.catalogModeMusic();
    case "script":
      return messages.catalogModeTextGeneration();
    default:
      return normalized;
  }
}

export function libraryInputModeLabel(modeID: string): string {
  const messages = activeMessages();
  const normalized = modeID.trim();
  if (!normalized) return messages.catalogModeDefault();
  switch (normalized) {
    case "text-to-image":
      return messages.catalogModeTextToImage();
    case "image-reference":
      return messages.catalogModeImageReference();
    case "text-to-video":
      return messages.catalogModeTextToVideo();
    case "first-frame":
      return messages.catalogModeFirstFrame();
    case "first-last-frame":
      return messages.catalogModeFirstLastFrame();
    case "omni-reference":
      return messages.catalogModeOmniReference();
    case "tts":
    case "text-to-speech":
      return messages.catalogModeTextToSpeech();
    case "music":
      return messages.catalogModeMusic();
    case "text":
      return messages.catalogModeTextGeneration();
    case "reference":
      return messages.catalogModeReference();
    default:
      return normalized;
  }
}

export function roleLabel(role: string): string {
  const messages = activeMessages();
  switch (role) {
    case "first_frame":
      return messages.catalogRoleFirstFrame();
    case "last_frame":
      return messages.catalogRoleLastFrame();
    case "reference":
      return messages.catalogRoleReference();
    default:
      return messages.catalogRoleDefault();
  }
}

export function derivationInputRoleLabel(role: string, kind: string): string {
  const messages = activeMessages();
  if (role === "source") {
    switch (kind) {
      case "image":
        return messages.viewerDerivationRoleSource();
      case "video":
        return messages.viewerDerivationRoleSourceVideo();
      case "audio":
        return messages.viewerDerivationRoleSourceAudio();
      default:
        return messages.viewerDerivationRoleSourceMedia();
    }
  }
  if (role === "audio") {
    return messages.viewerDerivationRoleMuxAudio();
  }
  if (role === "watermark") {
    return messages.viewerDerivationRoleWatermark();
  }
  return roleLabel(role);
}

export function mediaKindLabel(kind: string): string {
  const messages = activeMessages();
  switch (kind) {
    case "image":
      return messages.catalogKindImage();
    case "video":
      return messages.catalogKindVideo();
    case "audio":
      return messages.catalogKindAudio();
    case "text":
      return messages.catalogKindText();
    case "design_sheet":
      return messages.catalogKindDesignSheet();
    default:
      return messages.catalogKindMedia();
  }
}

export function validationKindLabel(kind: string): string {
  const messages = activeMessages();
  switch (kind) {
    case "image":
      return messages.catalogKindImage();
    case "video":
      return messages.catalogKindVideo();
    case "audio":
      return messages.catalogKindAudio();
    case "text":
      return messages.catalogKindText();
    default:
      return messages.catalogKindUnknown();
  }
}

export function parameterGroupLabel(groupKey: string): string {
  const messages = activeMessages();
  const normalized = groupKey.trim();
  switch (normalized) {
    case "":
    case "common":
      return messages.catalogParamGroupCommon();
    case "expression":
      return messages.catalogParamGroupExpression();
    case "generate_optimization":
      return messages.catalogParamGroupGenerateOptimization();
    case "output_spec":
      return messages.catalogParamGroupOutputSpec();
    case "generation":
      return messages.catalogParamGroupGeneration();
    default:
      return normalized;
  }
}

const STANDARD_PARAMETER_KEYS = new Set([
  "aspect_ratio",
  "resolution",
  "duration",
  "voice_id",
  "speed",
  "volume",
  "pitch",
  "audio_format",
  "sample_rate",
  "bitrate",
  "reasoning_effort",
]);

export function isStandardParameterKey(key: string): boolean {
  return STANDARD_PARAMETER_KEYS.has(key);
}

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export function reasoningEffortLabel(value: string): string {
  const normalized = value.trim().toLowerCase();
  return Object.hasOwn(REASONING_EFFORT_LABELS, normalized)
    ? REASONING_EFFORT_LABELS[normalized]!
    : value;
}

export function parameterLabel(
  key: string,
  fallbackLabel?: string,
  localizedLabel?: string,
): string {
  const trimmedLocalized = localizedLabel?.trim();
  if (trimmedLocalized) return trimmedLocalized;
  const messages = activeMessages();
  switch (key) {
    case "duration":
      return messages.catalogParamDuration();
    case "resolution":
      return messages.catalogParamResolution();
    case "aspect_ratio":
      return messages.catalogParamAspectRatio();
    case "voice_id":
      return messages.catalogParamVoiceId();
    case "speed":
      return messages.catalogParamSpeed();
    case "volume":
      return messages.catalogParamVolume();
    case "pitch":
      return messages.catalogParamPitch();
    case "audio_format":
      return messages.catalogParamAudioFormat();
    case "sample_rate":
      return messages.catalogParamSampleRate();
    case "bitrate":
      return messages.catalogParamBitrate();
    case "reasoning_effort":
      return messages.catalogParamReasoningEffort();
    default:
      return fallbackLabel?.trim() || key;
  }
}

export function parameterOptionLabel(
  parameter: ParameterLike,
  option: ParameterOptionLike,
): string {
  const messages = activeMessages();
  const value = option.value;
  if (parameter.kind === "toggle") {
    if (value === "true") return messages.catalogOptionOn();
    if (value === "false") return messages.catalogOptionOff();
  }
  if (parameter.key === "duration" && /^\d+$/.test(value)) {
    return messages.catalogOptionDurationSeconds(Number.parseInt(value, 10));
  }
  if (parameter.key === "reasoning_effort") {
    return reasoningEffortLabel(value);
  }
  switch (value) {
    case "adaptive":
      return messages.catalogOptionAdaptive();
    case "auto":
      return messages.catalogOptionAuto();
    default:
      break;
  }
  return option.label?.trim() || option.fallback_label?.trim() || value;
}

export function constraintMessage(
  code: string | undefined,
  _params?: Readonly<Record<string, string>>,
): string {
  const messages = activeMessages();
  switch (code) {
    case "duration_2k":
      return messages.catalogConstraintDuration2k();
    case "duration_1080p":
      return messages.catalogConstraintDuration1080p();
    default:
      return messages.catalogConstraintUnsupportedCombination();
  }
}

export function lockSourceLabel(code?: string, fallbackLabel?: string): string {
  const messages = activeMessages();
  switch (code) {
    case "follow_first_frame":
      return messages.catalogLockFollowFirstFrame();
    case "follow_first_last_frame":
      return messages.catalogLockFollowFirstLastFrame();
    default:
      return fallbackLabel?.trim() || code?.trim() || "";
  }
}
