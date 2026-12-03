import { describe, expect, test } from "bun:test";
import {
  referenceKindAdmission,
  referenceQuotaEntries,
  referenceRoleSlots,
  referenceRoleSummary,
} from "@/features/configuration/referenceAdmission";
import type { DraftReferenceAdmission, InputMode } from "@/mygo";

function admission(
  kinds: DraftReferenceAdmission["kinds"],
  ready = true,
): DraftReferenceAdmission {
  return { ready, kinds };
}

function firstLastMode(): InputMode {
  return {
    id: "first-last-frame",
    label: "首尾帧图生视频",
    roles: {
      first_frame: ["image"],
      last_frame: ["image"],
      reference: ["text"],
    },
    role_rules: {
      first_frame: { kinds: ["image"], min: 1, max: 1, exclusive_with: [] },
      last_frame: { kinds: ["image"], min: 1, max: 1, exclusive_with: [] },
    },
    limits: { image: 2 },
    parameter_overrides: {},
  };
}

describe("reference kind admission", () => {
  test("distinguishes a draft that is not ready", () => {
    const result = referenceKindAdmission(undefined, "image", 0);

    expect(result.status).toBe("not-ready");
    expect(result.canAdd).toBe(false);
    expect(result.rejection).toBe("节点草稿尚未加载");
  });

  test("rejects a media kind the current input mode does not accept", () => {
    const result = referenceKindAdmission(
      admission({
        image: {
          accepted: true,
          used: 0,
          has_limit: true,
          limit: 1,
          role_available: true,
          default_role: "first_frame",
        },
        video: {
          accepted: false,
          used: 0,
          has_limit: false,
          limit: 0,
          role_available: false,
        },
        audio: {
          accepted: false,
          used: 0,
          has_limit: false,
          limit: 0,
          role_available: false,
        },
      }),
      "video",
      0,
    );

    expect(result.status).toBe("unsupported");
    expect(result.rejection).toBe("当前输入模式不接受该媒体类型");
  });

  test("reports an unlimited kind without inventing a remaining count", () => {
    const result = referenceKindAdmission(
      admission({
        image: {
          accepted: true,
          used: 4,
          has_limit: false,
          limit: 0,
          role_available: true,
          default_role: "reference",
        },
      }),
      "image",
      0,
    );

    expect(result.status).toBe("unlimited");
    expect(result.remaining).toBeNull();
    expect(result.canAdd).toBe(true);
  });

  test("counts pending reservations against the remaining quota", () => {
    const draftAdmission = admission({
      image: {
        accepted: true,
        used: 1,
        has_limit: true,
        limit: 3,
        role_available: true,
        default_role: "reference",
      },
    });

    const result = referenceKindAdmission(draftAdmission, "image", 1);

    expect(result.remaining).toBe(1);
    expect(result.status).toBe("limited");
    expect(result.canAdd).toBe(true);
  });

  test("uses the backend rejection order when a limited kind is full", () => {
    const draftAdmission = admission({
      image: {
        accepted: true,
        used: 2,
        has_limit: true,
        limit: 2,
        role_available: false,
      },
    });

    const result = referenceKindAdmission(draftAdmission, "image", 0);

    expect(result.status).toBe("full");
    expect(result.remaining).toBe(0);
    expect(result.rejection).toBe("该输入模式最多支持 2 个图片参考");
  });

  test("reports an exhausted role set separately from the media quota", () => {
    const result = referenceKindAdmission(
      admission({
        image: {
          accepted: true,
          used: 1,
          has_limit: true,
          limit: 4,
          role_available: false,
        },
      }),
      "image",
      0,
    );

    expect(result.status).toBe("no-role");
    expect(result.rejection).toBe("没有可用的参考角色");
  });

});

describe("reference quota entries", () => {
  test("builds quota entries from the same admission and reservation facts", () => {
    const entries = referenceQuotaEntries(
      admission({
        image: {
          accepted: true,
          used: 1,
          has_limit: true,
          limit: 2,
          role_available: true,
          default_role: "last_frame",
        },
        video: {
          accepted: false,
          used: 0,
          has_limit: false,
          limit: 0,
          role_available: false,
        },
      }),
      { image: 1 },
    );

    expect(entries).toEqual([{ kind: "image", used: 2, maximum: 2 }]);
  });
});

describe("reference role slots", () => {
  const mode = firstLastMode();

  test("points at the only missing frame", () => {
    const slots = referenceRoleSlots(mode, [{ role: "first_frame", kind: "image" }], {});

    expect(slots.map(({ role, filled, pending, remaining }) => ({ role, filled, pending, remaining }))).toEqual([
      { role: "first_frame", filled: 1, pending: 0, remaining: 0 },
      { role: "last_frame", filled: 0, pending: 0, remaining: 1 },
    ]);
    expect(referenceRoleSummary(slots)).toBe("待补尾帧");
  });

  test("points at the first frame when only the tail is filled", () => {
    const slots = referenceRoleSlots(mode, [{ role: "last_frame", kind: "image" }], {});

    expect(referenceRoleSummary(slots)).toBe("待补首帧");
  });

  test("marks both frames full", () => {
    const slots = referenceRoleSlots(
      mode,
      [
        { role: "first_frame", kind: "image" },
        { role: "last_frame", kind: "image" },
      ],
      {},
    );

    expect(referenceRoleSummary(slots)).toBe("首尾帧已满");
  });

  test("shows pending uploads in the slot that will receive them", () => {
    const slots = referenceRoleSlots(mode, [], { image: 1 });

    expect(slots.map(({ role, pending, remaining }) => ({ role, pending, remaining }))).toEqual([
      { role: "first_frame", pending: 1, remaining: 0 },
      { role: "last_frame", pending: 0, remaining: 1 },
    ]);
    expect(referenceRoleSummary(slots)).toBe("首帧待提交 · 待补尾帧");
  });

  test("ignores text references and modes without bounded media roles", () => {
    const omni: InputMode = {
      ...mode,
      id: "omni-reference",
      roles: { reference: ["text", "image", "video", "audio"] },
      role_rules: {
        reference: {
          kinds: ["text", "image", "video", "audio"],
          min: 1,
          max: 0,
          exclusive_with: [],
        },
      },
      limits: { image: 10, video: 5, audio: 5 },
    };

    expect(
      referenceRoleSlots(
        omni,
        [
          { role: "reference", kind: "text" },
          { role: "reference", kind: "image" },
        ],
        { image: 1 },
      ),
    ).toEqual([]);
    expect(referenceRoleSummary([])).toBe("");
  });
});
