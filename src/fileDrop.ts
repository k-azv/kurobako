import { fileNameFromPath, mediaKindFromPath } from "./mediaAssets";

const dedupeWindowMs = 900;
const dedupeDistancePx = 64;

type DropSource = "dom" | "desktop";

type DropClaim = {
  at: number;
  names: string[];
  source: DropSource;
  x: number;
  y: number;
};

let lastClaim: DropClaim | undefined;

export function firstMediaPath(paths: string[]) {
  return paths.find((path) => Boolean(mediaKindFromPath(path)));
}

export function claimDomFileDrop(
  event: { clientX?: number; clientY?: number } | undefined,
  names: string[],
) {
  return claimDrop("dom", event?.clientX ?? 0, event?.clientY ?? 0, names);
}

export function claimDesktopFileDrop({
  x: clientX,
  y: clientY,
  paths,
}: {
  x: number;
  y: number;
  paths: string[];
}) {
  return claimDrop(
    "desktop",
    clientX,
    clientY,
    paths.map(fileNameFromPath),
  );
}

export function isReferenceDropPoint(
  clientX: number,
  clientY: number,
  dock: HTMLElement | null,
) {
  if (!dock) return false;
  return document.elementsFromPoint(clientX, clientY).some((element) => {
    const slots = element.closest(".configuration-slots");
    return Boolean(slots && dock.contains(slots));
  });
}

function claimDrop(
  source: DropSource,
  clientX: number,
  clientY: number,
  names: string[],
) {
  const at = performance.now();
  const normalized = names
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (
    lastClaim &&
    at - lastClaim.at <= dedupeWindowMs &&
    duplicateDrop(lastClaim, source, clientX, clientY, normalized)
  ) {
    return false;
  }
  lastClaim = { at, names: normalized, source, x: clientX, y: clientY };
  return true;
}

function duplicateDrop(
  previous: DropClaim,
  source: DropSource,
  clientX: number,
  clientY: number,
  names: string[],
) {
  if (previous.source === source) return false;
  const nearPoint =
    Math.hypot(previous.x - clientX, previous.y - clientY) <=
    dedupeDistancePx;
  if (!nearPoint) return false;
  if (names.length && previous.names.length) {
    return names.some((name) => previous.names.includes(name));
  }
  return true;
}
