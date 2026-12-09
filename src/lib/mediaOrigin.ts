import { api } from "@/api/client";

let pending: Promise<void> | null = null;

export function ensureMediaOrigin(): Promise<void> {
  if (!pending) {
    const origin =
      window.location.origin === "null"
        ? `${window.location.protocol}//${window.location.host}`
        : window.location.origin;
    pending = api.assets.registerMediaOrigin(origin).catch((cause) => {
      pending = null;
      throw cause;
    });
  }
  return pending;
}
