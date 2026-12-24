import type { Messages } from "@/locales";

export const IMAGE_ANGLE_DISTANCES = [
  "close_up",
  "medium_close",
  "original",
  "wide",
  "extreme_wide",
] as const;

export type ImageAngleDistance = (typeof IMAGE_ANGLE_DISTANCES)[number];

export const IMAGE_ANGLE_AZIMUTH_MIN = -180;
export const IMAGE_ANGLE_AZIMUTH_MAX = 180;
export const IMAGE_ANGLE_ELEVATION_MIN = -60;
export const IMAGE_ANGLE_ELEVATION_MAX = 60;
export const IMAGE_ANGLE_EXTRA_PROMPT_MAX = 4000;

export interface ImageAngleParams {
  azimuth: number;
  elevation: number;
  distance: ImageAngleDistance;
  extra_prompt: string;
}

export type ImageAngleDraft = ImageAngleParams;

export type ImageAnglePresetID = "front" | "front_left" | "front_right" | "side" | "high" | "low";

export interface ImageAnglePreset {
  readonly id: ImageAnglePresetID;
  readonly azimuth: number;
  readonly elevation: number;
  readonly distance: ImageAngleDistance;
}

export interface ImageAngleCommitPayload {
  providerID: string;
  modelID: string;
  params: ImageAngleParams;
  naturalWidth?: number;
  naturalHeight?: number;
}

export function createImageAngleDraft(): ImageAngleDraft {
  return {
    azimuth: 0,
    elevation: 0,
    distance: "original",
    extra_prompt: "",
  };
}

export function isImageAngleDirty(draft: ImageAngleDraft): boolean {
  return (
    draft.azimuth !== 0 ||
    draft.elevation !== 0 ||
    draft.distance !== "original" ||
    draft.extra_prompt.trim() !== ""
  );
}

export function imageAngleDistanceLabel(distance: ImageAngleDistance, messages: Messages): string {
  switch (distance) {
    case "close_up":
      return messages.imageAngleDistanceCloseUp();
    case "medium_close":
      return messages.imageAngleDistanceMediumClose();
    case "original":
      return messages.imageAngleDistanceOriginal();
    case "wide":
      return messages.imageAngleDistanceWide();
    case "extreme_wide":
      return messages.imageAngleDistanceExtremeWide();
  }
}

export function imageAngleAzimuthLabel(azimuth: number, messages: Messages): string {
  if (azimuth === 0) return messages.imageAngleAzimuthFront();
  const degrees = String(Math.abs(azimuth));
  return azimuth > 0
    ? messages.imageAngleAzimuthRight(degrees)
    : messages.imageAngleAzimuthLeft(degrees);
}

export function imageAngleElevationLabel(elevation: number, messages: Messages): string {
  if (elevation === 0) return messages.imageAngleElevationLevel();
  const degrees = String(Math.abs(elevation));
  return elevation > 0
    ? messages.imageAngleElevationUp(degrees)
    : messages.imageAngleElevationDown(degrees);
}
