import { activeMessages } from "@/lib/i18n";

export const CANVAS_GROUP_COLOR_KEYS = [
  "neutral",
  "slate",
  "amber",
  "sage",
  "rose",
  "violet",
] as const;

export type CanvasGroupColorKey = (typeof CANVAS_GROUP_COLOR_KEYS)[number];

const COLOR_KEY_SET: ReadonlySet<string> = new Set<string>(CANVAS_GROUP_COLOR_KEYS);

export function resolveCanvasGroupColor(raw: string | null | undefined): CanvasGroupColorKey {
  if (raw && COLOR_KEY_SET.has(raw)) {
    return raw as CanvasGroupColorKey;
  }
  return "neutral";
}

export function canvasGroupColorLabel(
  color: CanvasGroupColorKey,
  messages: ReturnType<typeof activeMessages> = activeMessages(),
): string {
  switch (color) {
    case "slate":
      return messages.canvasGroupColorSlate();
    case "amber":
      return messages.canvasGroupColorAmber();
    case "sage":
      return messages.canvasGroupColorSage();
    case "rose":
      return messages.canvasGroupColorRose();
    case "violet":
      return messages.canvasGroupColorViolet();
    case "neutral":
      return messages.canvasGroupColorNeutral();
  }
}
