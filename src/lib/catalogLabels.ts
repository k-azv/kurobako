import { activeMessages } from "@/lib/i18n";

export interface ParameterOptionLike {
  value: string;
  label?: string;
}

export interface ParameterLike {
  key: string;
  kind?: string;
}

export interface ProviderPingStatusLike {
  ok: boolean;
  discovery_supported: boolean;
}

export interface ProviderDiscoveryStatusLike {
  supported: boolean;
  reason_code?: string;
  discovered_models: readonly string[];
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

export function parameterLabel(key: string): string {
  const messages = activeMessages();
  switch (key) {
    case "duration":
      return messages.catalogParamDuration();
    case "resolution":
      return messages.catalogParamResolution();
    case "aspect_ratio":
      return messages.catalogParamAspectRatio();
    case "prompt_optimizer":
      return messages.catalogParamPromptOptimizer();
    case "fast_pretreatment":
      return messages.catalogParamFastPretreatment();
    case "aigc_watermark":
      return messages.catalogParamAigcWatermark();
    case "voice_id":
      return messages.catalogParamVoiceId();
    case "speed":
      return messages.catalogParamSpeed();
    case "emotion":
      return messages.catalogParamEmotion();
    case "format":
      return messages.catalogParamFormat();
    case "english_normalization":
      return messages.catalogParamEnglishNormalization();
    case "instrumental":
      return messages.catalogParamInstrumental();
    case "sample_rate":
      return messages.catalogParamSampleRate();
    case "bitrate":
      return messages.catalogParamBitrate();
    case "temperature":
      return messages.catalogParamTemperature();
    default:
      return key;
  }
}

function builtinVoiceLabel(value: string): string | undefined {
  const messages = activeMessages();
  switch (value) {
    case "male-qn-qingse":
      return messages.catalogVoiceMaleQnQingse();
    case "female-shaonv":
      return messages.catalogVoiceFemaleShaonv();
    case "female-yujie":
      return messages.catalogVoiceFemaleYujie();
    case "male-qn-jingying":
      return messages.catalogVoiceMaleQnJingying();
    case "presenter_male":
      return messages.catalogVoicePresenterMale();
    case "presenter_female":
      return messages.catalogVoicePresenterFemale();
    case "audiobook_male_1":
      return messages.catalogVoiceAudiobookMale1();
    case "audiobook_female_1":
      return messages.catalogVoiceAudiobookFemale1();
    default:
      return undefined;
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
  if (parameter.key === "voice_id") {
    const builtin = builtinVoiceLabel(value);
    if (builtin !== undefined) return builtin;
    return option.label?.trim() || value;
  }
  switch (value) {
    case "adaptive":
      return messages.catalogOptionAdaptive();
    case "auto":
      return messages.catalogOptionAuto();
    default:
      break;
  }
  if (parameter.kind === "dynamic_option") {
    return option.label?.trim() || value;
  }
  return value;
}

export function constraintMessage(code: string | undefined): string {
  const messages = activeMessages();
  switch (code) {
    case "duration_2k":
      return messages.catalogConstraintDuration2k();
    case "duration_1080p":
      return messages.catalogConstraintDuration1080p();
    case "fast_pretreatment_requires_optimizer":
      return messages.catalogConstraintFastPretreatmentRequiresOptimizer();
    default:
      return messages.catalogConstraintUnsupportedCombination();
  }
}

export function providerPingMessage(result: ProviderPingStatusLike, track: string): string {
  const messages = activeMessages();
  if (!result.ok) return messages.providerStatusPingFailed();
  if (track === "media" || result.discovery_supported) return messages.providerStatusPingSuccess();
  return messages.providerStatusPingReachableNoDiscovery();
}

export function providerDiscoveryMessage(result: ProviderDiscoveryStatusLike): string {
  const messages = activeMessages();
  if (result.supported) {
    return messages.providerStatusDiscoverySuccess(result.discovered_models.length);
  }
  switch (result.reason_code) {
    case "media_preset_unsupported":
      return messages.providerStatusDiscoveryUnsupportedMediaPreset();
    case "empty_list":
      return messages.providerStatusDiscoveryEmptyList();
    case "endpoint_unsupported":
    default:
      return messages.providerStatusDiscoveryUnsupportedEndpoint();
  }
}
