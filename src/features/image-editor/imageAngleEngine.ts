import {
  IMAGE_ANGLE_AZIMUTH_MAX,
  IMAGE_ANGLE_AZIMUTH_MIN,
  IMAGE_ANGLE_DISTANCES,
  IMAGE_ANGLE_ELEVATION_MAX,
  IMAGE_ANGLE_ELEVATION_MIN,
  type ImageAngleDistance,
  type ImageAngleDraft,
  type ImageAnglePreset,
} from "@/lib/imageAngle";

export interface ProjectionPoint {
  readonly x: number;
  readonly y: number;
}

export interface ImageAngleProjection {
  readonly backFacing: boolean;
  readonly scale: number;
  readonly cardTransform: string;
  readonly cardCorners: readonly ProjectionPoint[];
  readonly orbitRings: readonly (readonly ProjectionPoint[])[];
  readonly groundGrid: readonly (readonly ProjectionPoint[])[];
  readonly cameraPosition: ProjectionPoint;
  readonly cameraFrustum: readonly ProjectionPoint[];
}

interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

const DRAG_DEGREES_PER_PIXEL = 0.5;
const ORBIT_RADIUS = 2.7;
const GROUND_Y = -1.45;
const GRID_EXTENT = 2.6;
const GRID_STEP = 0.65;
const RING_SEGMENTS = 64;
const SCENE_VIEW_AZIMUTH = 28;
const SCENE_VIEW_ELEVATION = 22;
const SCENE_CAMERA_DISTANCE = 8.5;
const SCENE_FOCAL = 6.4;
const SCENE_SCALE = 68;
const CARD_WIDTH = 2;
const CARD_HEIGHT = 1.4;
const CARD_CAMERA_DISTANCE = 6;
const CARD_FOCAL = 6;
const CARD_PERSPECTIVE_PX = 760;
const CARD_PROJECTION_SCALE = 46;

const DISTANCE_SCALES: Readonly<Record<ImageAngleDistance, number>> = {
  close_up: 1.28,
  medium_close: 1.12,
  original: 1,
  wide: 0.84,
  extreme_wide: 0.68,
};

export const IMAGE_ANGLE_PRESETS: readonly ImageAnglePreset[] = [
  { id: "front", azimuth: 0, elevation: 0, distance: "original" },
  { id: "front_left", azimuth: -45, elevation: 10, distance: "original" },
  { id: "front_right", azimuth: 45, elevation: 10, distance: "original" },
  { id: "side", azimuth: 90, elevation: 0, distance: "original" },
  { id: "high", azimuth: 0, elevation: 45, distance: "wide" },
  { id: "low", azimuth: 0, elevation: -35, distance: "close_up" },
];

export function wrapImageAngleAzimuth(value: number): number {
  if (!Number.isFinite(value)) return 0;
  let degrees = Math.round(value) % 360;
  if (degrees > IMAGE_ANGLE_AZIMUTH_MAX) degrees -= 360;
  else if (degrees < IMAGE_ANGLE_AZIMUTH_MIN) degrees += 360;
  return degrees === 0 ? 0 : degrees;
}

export function clampImageAngleElevation(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(
    IMAGE_ANGLE_ELEVATION_MAX,
    Math.max(IMAGE_ANGLE_ELEVATION_MIN, Math.round(value)),
  );
}

export function stepImageAngleDistance(
  distance: ImageAngleDistance,
  delta: number,
): ImageAngleDistance {
  const current = IMAGE_ANGLE_DISTANCES.indexOf(distance);
  const base = current >= 0 ? current : IMAGE_ANGLE_DISTANCES.indexOf("original");
  const next = Math.min(IMAGE_ANGLE_DISTANCES.length - 1, Math.max(0, base + Math.trunc(delta)));
  return IMAGE_ANGLE_DISTANCES[next]!;
}

export function matchImageAnglePreset(draft: ImageAngleDraft): ImageAnglePreset | null {
  return (
    IMAGE_ANGLE_PRESETS.find(
      (preset) =>
        preset.azimuth === draft.azimuth &&
        preset.elevation === draft.elevation &&
        preset.distance === draft.distance,
    ) ?? null
  );
}

export function isImageAngleBackFacing(azimuth: number): boolean {
  return Math.abs(azimuth) > 90;
}

export function applyImageAngleDrag(
  startAzimuth: number,
  startElevation: number,
  deltaX: number,
  deltaY: number,
): { azimuth: number; elevation: number } {
  return {
    azimuth: wrapImageAngleAzimuth(startAzimuth + deltaX * DRAG_DEGREES_PER_PIXEL),
    elevation: clampImageAngleElevation(startElevation - deltaY * DRAG_DEGREES_PER_PIXEL),
  };
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function rotateY(point: Vec3, degrees: number): Vec3 {
  const angle = toRadians(degrees);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    x: point.x * cos + point.z * sin,
    y: point.y,
    z: -point.x * sin + point.z * cos,
  };
}

function rotateX(point: Vec3, degrees: number): Vec3 {
  const angle = toRadians(degrees);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    x: point.x,
    y: point.y * cos - point.z * sin,
    z: point.y * sin + point.z * cos,
  };
}

interface OrbitViewSettings {
  readonly azimuth: number;
  readonly elevation: number;
  readonly cameraDistance: number;
  readonly focal: number;
  readonly scale: number;
}

const SCENE_VIEW: OrbitViewSettings = {
  azimuth: SCENE_VIEW_AZIMUTH,
  elevation: SCENE_VIEW_ELEVATION,
  cameraDistance: SCENE_CAMERA_DISTANCE,
  focal: SCENE_FOCAL,
  scale: SCENE_SCALE,
};

function projectOrbitViewPoint(point: Vec3, view: OrbitViewSettings): ProjectionPoint {
  const rotated = rotateX(rotateY(point, -view.azimuth), view.elevation);
  const depth = Math.max(0.2, view.cameraDistance - rotated.z);
  const factor = (view.focal / depth) * view.scale;
  return { x: rotated.x * factor, y: -rotated.y * factor };
}

function projectScenePoint(point: Vec3): ProjectionPoint {
  return projectOrbitViewPoint(point, SCENE_VIEW);
}

function normalize(vector: Vec3): Vec3 {
  const length = Math.hypot(vector.x, vector.y, vector.z) || 1;
  return { x: vector.x / length, y: vector.y / length, z: vector.z / length };
}

function cross(left: Vec3, right: Vec3): Vec3 {
  return {
    x: left.y * right.z - left.z * right.y,
    y: left.z * right.x - left.x * right.z,
    z: left.x * right.y - left.y * right.x,
  };
}

function offsetPoint(point: Vec3, direction: Vec3, amount: number): Vec3 {
  return {
    x: point.x + direction.x * amount,
    y: point.y + direction.y * amount,
    z: point.z + direction.z * amount,
  };
}

function buildOrbitRings(): readonly (readonly ProjectionPoint[])[] {
  const rings: Vec3[] = [];
  for (let index = 0; index <= RING_SEGMENTS; index += 1) {
    const angle = (index / RING_SEGMENTS) * Math.PI * 2;
    rings.push({
      x: ORBIT_RADIUS * Math.sin(angle),
      y: 0,
      z: ORBIT_RADIUS * Math.cos(angle),
    });
  }
  const ringsXY: Vec3[] = [];
  const ringsYZ: Vec3[] = [];
  for (let index = 0; index <= RING_SEGMENTS; index += 1) {
    const angle = (index / RING_SEGMENTS) * Math.PI * 2;
    ringsXY.push({
      x: ORBIT_RADIUS * Math.cos(angle),
      y: ORBIT_RADIUS * Math.sin(angle),
      z: 0,
    });
    ringsYZ.push({
      x: 0,
      y: ORBIT_RADIUS * Math.sin(angle),
      z: ORBIT_RADIUS * Math.cos(angle),
    });
  }
  return [rings, ringsXY, ringsYZ].map((ring) => ring.map(projectScenePoint));
}

function buildGroundGrid(): readonly (readonly ProjectionPoint[])[] {
  const lines: ProjectionPoint[][] = [];
  for (let offset = -GRID_EXTENT; offset <= GRID_EXTENT + 1e-6; offset += GRID_STEP) {
    const coordinate = Math.round(offset * 1000) / 1000;
    lines.push(
      [
        { x: -GRID_EXTENT, y: GROUND_Y, z: coordinate },
        { x: GRID_EXTENT, y: GROUND_Y, z: coordinate },
      ].map(projectScenePoint),
    );
    lines.push(
      [
        { x: coordinate, y: GROUND_Y, z: -GRID_EXTENT },
        { x: coordinate, y: GROUND_Y, z: GRID_EXTENT },
      ].map(projectScenePoint),
    );
  }
  return lines;
}

function buildCardCorners(
  azimuth: number,
  elevation: number,
  scale: number,
): readonly ProjectionPoint[] {
  const halfWidth = CARD_WIDTH / 2;
  const halfHeight = CARD_HEIGHT / 2;
  const localCorners: Vec3[] = [
    { x: -halfWidth, y: halfHeight, z: 0 },
    { x: halfWidth, y: halfHeight, z: 0 },
    { x: halfWidth, y: -halfHeight, z: 0 },
    { x: -halfWidth, y: -halfHeight, z: 0 },
  ];
  return localCorners.map((corner) =>
    projectOrbitViewPoint(corner, {
      azimuth,
      elevation,
      cameraDistance: CARD_CAMERA_DISTANCE,
      focal: CARD_FOCAL,
      scale: CARD_PROJECTION_SCALE * scale,
    }),
  );
}

function buildCameraFrustum(
  azimuth: number,
  elevation: number,
): { position: ProjectionPoint; frustum: readonly ProjectionPoint[] } {
  const azimuthRad = toRadians(azimuth);
  const elevationRad = toRadians(elevation);
  const cosElevation = Math.cos(elevationRad);
  const cameraWorld: Vec3 = {
    x: ORBIT_RADIUS * cosElevation * Math.sin(azimuthRad),
    y: ORBIT_RADIUS * Math.sin(elevationRad),
    z: ORBIT_RADIUS * cosElevation * Math.cos(azimuthRad),
  };
  const viewDirection = normalize({ x: -cameraWorld.x, y: -cameraWorld.y, z: -cameraWorld.z });
  const right = normalize(cross(viewDirection, { x: 0, y: 1, z: 0 }));
  const up = normalize(cross(right, viewDirection));
  const baseCenter = offsetPoint(cameraWorld, viewDirection, 0.9);
  const corners = [
    offsetPoint(offsetPoint(baseCenter, right, -0.28), up, 0.2),
    offsetPoint(offsetPoint(baseCenter, right, 0.28), up, 0.2),
    offsetPoint(offsetPoint(baseCenter, right, 0.28), up, -0.2),
    offsetPoint(offsetPoint(baseCenter, right, -0.28), up, -0.2),
  ];
  const position = projectScenePoint(cameraWorld);
  return {
    position,
    frustum: [position, ...corners.map(projectScenePoint)],
  };
}

export function computeImageAngleProjection(
  azimuth: number,
  elevation: number,
  distance: ImageAngleDistance,
): ImageAngleProjection {
  const scale = DISTANCE_SCALES[distance];
  const camera = buildCameraFrustum(azimuth, elevation);
  return {
    backFacing: isImageAngleBackFacing(azimuth),
    scale,
    cardTransform: `perspective(${CARD_PERSPECTIVE_PX}px) rotateX(${-elevation}deg) rotateY(${-azimuth}deg) scale(${scale})`,
    cardCorners: buildCardCorners(azimuth, elevation, scale),
    orbitRings: buildOrbitRings(),
    groundGrid: buildGroundGrid(),
    cameraPosition: camera.position,
    cameraFrustum: camera.frustum,
  };
}
