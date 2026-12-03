import type { DraftReferenceAdmission, InputMode } from "@/mygo";
import { mediaKindLabel, roleLabel } from "@/features/media/mediaAssets";

export const referenceMediaKinds = ["image", "video", "audio"] as const;

export type ReferenceMediaKind = (typeof referenceMediaKinds)[number];

export type ReferenceKindStatus =
  | "not-ready"
  | "unsupported"
  | "full"
  | "no-role"
  | "limited"
  | "unlimited";

export interface ReferenceKindAdmission {
  kind: ReferenceMediaKind;
  status: ReferenceKindStatus;
  accepted: boolean;
  ready: boolean;
  hasLimit: boolean;
  limit: number;
  used: number;
  reserved: number;
  remaining: number | null;
  roleAvailable: boolean;
  defaultRole: string;
  rejection: string;
  canAdd: boolean;
}

export interface ReferenceRoleFact {
  role: string;
  kind: string;
}

export interface ReferenceRoleSlot {
  role: string;
  label: string;
  minimum: number;
  maximum: number;
  filled: number;
  pending: number;
  remaining: number;
}

export interface ReferenceQuotaEntry {
  kind: ReferenceMediaKind;
  used: number;
  maximum: number;
}

export function referenceKindAdmission(
  admission: DraftReferenceAdmission | undefined,
  kind: ReferenceMediaKind,
  reserved = 0,
): ReferenceKindAdmission {
  const reservedCount = Math.max(0, Math.trunc(reserved));
  const ready = admission?.ready === true;
  const kindAdmission = ready ? admission.kinds[kind] : undefined;
  const accepted = kindAdmission?.accepted === true;
  const hasLimit = kindAdmission?.has_limit === true;
  const limit = kindAdmission?.limit ?? 0;
  const used = kindAdmission?.used ?? 0;
  const roleAvailable = kindAdmission?.role_available === true;
  const remaining =
    ready && accepted && hasLimit ? Math.max(limit - used - reservedCount, 0) : null;

  let status: ReferenceKindStatus;
  let rejection = "";
  if (!ready) {
    status = "not-ready";
    rejection = "节点草稿尚未加载";
  } else if (!accepted) {
    status = "unsupported";
    rejection = "当前输入模式不接受该媒体类型";
  } else if (hasLimit && used + reservedCount + 1 > limit) {
    status = "full";
    rejection = `该输入模式最多支持 ${limit} 个${mediaKindLabel(kind)}参考`;
  } else if (!roleAvailable) {
    status = "no-role";
    rejection = "没有可用的参考角色";
  } else if (hasLimit) {
    status = "limited";
  } else {
    status = "unlimited";
  }

  return {
    kind,
    status,
    accepted,
    ready,
    hasLimit,
    limit,
    used,
    reserved: reservedCount,
    remaining,
    roleAvailable,
    defaultRole: kindAdmission?.default_role ?? "",
    rejection,
    canAdd: rejection === "",
  };
}

export function referenceKindRejection(
  admission: DraftReferenceAdmission | undefined,
  kind: string,
  reservedKinds: Record<string, number>,
): string {
  if (!isReferenceMediaKind(kind)) return "当前输入模式不接受该媒体类型";
  return referenceKindAdmission(admission, kind, reservedKinds[kind] ?? 0).rejection;
}

export function referenceQuotaEntries(
  admission: DraftReferenceAdmission | undefined,
  reservedKinds: Record<string, number>,
): ReferenceQuotaEntry[] {
  return referenceMediaKinds.flatMap((kind) => {
    const state = referenceKindAdmission(admission, kind, reservedKinds[kind] ?? 0);
    if (!state.accepted || !state.hasLimit || state.limit <= 0) return [];
    return [{ kind, used: state.used + state.reserved, maximum: state.limit }];
  });
}

export function referenceRoleSlots(
  mode: InputMode | undefined,
  references: readonly ReferenceRoleFact[],
  reservedKinds: Record<string, number>,
): ReferenceRoleSlot[] {
  if (!mode) return [];

  const roles = orderedSlotRoles(mode);
  if (!roles.length) return [];

  const counts = new Map<string, number>();
  for (const reference of references) {
    if (!isReferenceMediaKind(reference.kind)) continue;
    if (!roleAllowsKind(mode, reference.role, reference.kind)) continue;
    counts.set(reference.role, (counts.get(reference.role) ?? 0) + 1);
  }

  const pending = assignPendingReservations(mode, roles, counts, reservedKinds);
  return roles.flatMap((role) => {
    const rule = mode.role_rules[role];
    if (!rule) return [];
    const maximum = rule.max;
    const filled = Math.min(counts.get(role) ?? 0, maximum);
    const pendingCount = Math.min(pending.get(role) ?? 0, Math.max(maximum - filled, 0));
    return {
      role,
      label: roleLabel(role),
      minimum: rule.min,
      maximum,
      filled,
      pending: pendingCount,
      remaining: Math.max(maximum - filled - pendingCount, 0),
    };
  });
}

export function referenceRoleSummary(slots: readonly ReferenceRoleSlot[]): string {
  if (!slots.length) return "";
  const parts: string[] = [];
  for (const slot of slots) {
    if (slot.pending > 0) parts.push(`${slot.label}待提交`);
  }
  for (const slot of slots) {
    if (slot.remaining === 0) continue;
    parts.push(slot.minimum > 0 ? `待补${slot.label}` : `${slot.label}可添加`);
  }
  if (parts.length) return parts.join(" · ");
  const hasFirst = slots.some((slot) => slot.role === "first_frame");
  const hasLast = slots.some((slot) => slot.role === "last_frame");
  if (hasFirst && hasLast) return "首尾帧已满";
  return `${slots.map((slot) => slot.label).join("")}已满`;
}

function orderedSlotRoles(mode: InputMode): string[] {
  return Object.entries(mode.roles)
    .flatMap(([role, kinds]) => {
      const rule = mode.role_rules[role];
      if (!rule || rule.max <= 0) return [];
      if (!kinds.some(isReferenceMediaKind)) return [];
      if (!rule.kinds.some(isReferenceMediaKind)) return [];
      return [role];
    })
    .sort(compareRoleOrder);
}

function assignPendingReservations(
  mode: InputMode,
  roles: readonly string[],
  counts: ReadonlyMap<string, number>,
  reservedKinds: Record<string, number>,
): Map<string, number> {
  const pending = new Map<string, number>();
  const dedicatedImageRoles = dedicatedImageRoleOrder(mode);
  for (const kind of referenceMediaKinds) {
    let count = Math.max(0, Math.trunc(reservedKinds[kind] ?? 0));
    while (count > 0) {
      const role =
        kind === "image" && dedicatedImageRoles.length
          ? nextRoleWithCapacity(mode, dedicatedImageRoles, counts, pending, kind)
          : nextRoleWithCapacity(mode, roles, counts, pending, kind);
      if (!role) break;
      pending.set(role, (pending.get(role) ?? 0) + 1);
      count -= 1;
    }
  }
  return pending;
}

function nextRoleWithCapacity(
  mode: InputMode,
  roles: readonly string[],
  counts: ReadonlyMap<string, number>,
  pending: ReadonlyMap<string, number>,
  kind: ReferenceMediaKind,
): string | undefined {
  return roles.find((role) => {
    if (!roleAllowsKind(mode, role, kind)) return false;
    const rule = mode.role_rules[role];
    if (!rule || rule.max <= 0) return false;
    return (counts.get(role) ?? 0) + (pending.get(role) ?? 0) < rule.max;
  });
}

function dedicatedImageRoleOrder(mode: InputMode): string[] {
  if (mode.roles.reference?.includes("image")) return [];
  const roles = Object.entries(mode.roles)
    .filter(([role, kinds]) => role !== "reference" && kinds.includes("image"))
    .map(([role]) => role)
    .sort(compareRoleOrder);
  const limit = mode.limits.image;
  if (limit === undefined) return roles;
  return roles.slice(0, Math.max(0, limit));
}

function compareRoleOrder(left: string, right: string): number {
  const order = (role: string) => {
    if (role === "first_frame") return 0;
    if (role === "last_frame") return 1;
    return 2;
  };
  return order(left) - order(right) || left.localeCompare(right);
}

function roleAllowsKind(mode: InputMode, role: string, kind: string): boolean {
  if (!mode.roles[role]?.includes(kind)) return false;
  const rule = mode.role_rules[role];
  return !rule || rule.kinds.includes(kind);
}

function isReferenceMediaKind(kind: string): kind is ReferenceMediaKind {
  return (referenceMediaKinds as readonly string[]).includes(kind);
}
