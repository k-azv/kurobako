import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      ease: ["optical"],
      radius: ["micro", "xs", "sm", "md", "lg", "xl", "2xl", "pill"],
      shadow: [
        "rim-subtle",
        "rim-highlight",
        "rim-strong",
        "aperture-resting",
        "aperture-hover",
        "aperture-focused",
        "floating-composer",
        "hud-pill",
        "card-sm",
        "thumb",
      ],
    },
  },
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
