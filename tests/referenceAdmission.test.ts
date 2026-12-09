import { describe, expect, test } from "bun:test";
import {
  referenceKindAdmission,
  referenceQuotaEntries,
  referenceRoleSlots,
  referenceRoleSummary,
} from "@/features/configuration/draftFormHelpers";
import {
  canvasNodeReferenceChoices,
  filterReferenceChoices,
  type ReferenceAssetChoice,
} from "@/features/configuration/ReferencePickerPanel";
import type { DraftReferenceAdmission, MediaPreview } from "@/mygo";
import { makeCanvasNode, makeInputMode, makeMediaPreview } from "./helpers/factories";

const ka = (
  accepted: boolean,
  used: number,
  limit: number,
  role_available: boolean,
  default_role?: string,
) => ({
  accepted,
  used,
  has_limit: limit > 0,
  limit,
  role_available,
  ...(default_role ? { default_role } : {}),
});
const img = (
  used: number,
  limit: number,
  roleAvail: boolean,
  role?: string,
): DraftReferenceAdmission => ({
  ready: true,
  kinds: { image: ka(true, used, limit, roleAvail, role) },
});
const firstLast = makeInputMode({
  id: "first-last-frame",
  label: "首尾帧图生视频",
  roles: { first_frame: ["image"], last_frame: ["image"], reference: ["text"] },
  role_rules: {
    first_frame: { kinds: ["image"], min: 1, max: 1, exclusive_with: [] },
    last_frame: { kinds: ["image"], min: 1, max: 1, exclusive_with: [] },
  },
  limits: { image: 2 },
});

const unsup: DraftReferenceAdmission = {
  ready: true,
  kinds: { image: ka(true, 0, 1, true, "first_frame"), video: ka(false, 0, 0, false) },
};
const maxImg = "该输入模式最多支持 2 个图片参考";
const [unlim, lim1, resFull, full2, noRole] = [
  img(4, 0, true, "reference"),
  img(1, 3, true, "reference"),
  img(1, 2, true, "last_frame"),
  img(2, 2, false),
  img(1, 4, false),
];

describe("reference kind admission & quota", () => {
  const kindCases: Array<
    [
      string,
      DraftReferenceAdmission | undefined,
      "image" | "video",
      number,
      string,
      number | null | undefined,
      boolean,
      string | undefined,
    ]
  > = [
    ["not-ready", undefined, "image", 0, "not-ready", undefined, false, "节点草稿尚未加载"],
    [
      "unsupported",
      unsup,
      "video",
      0,
      "unsupported",
      undefined,
      false,
      "当前输入模式不接受该媒体类型",
    ],
    ["unlimited", unlim, "image", 0, "unlimited", null, true, undefined],
    ["limited+res", lim1, "image", 1, "limited", 1, true, undefined],
    ["full+res", resFull, "image", 1, "full", 0, false, maxImg],
    ["full", full2, "image", 0, "full", 0, false, maxImg],
    ["no-role", noRole, "image", 0, "no-role", undefined, false, "没有可用的参考角色"],
  ];
  test.each(kindCases)(
    "evaluates %s",
    (_l, adm, kind, reserved, status, remaining, canAdd, rejection) => {
      const res = referenceKindAdmission(adm, kind, reserved);
      expect([res.status, res.canAdd]).toEqual([status, canAdd]);
      if (remaining !== undefined) expect(res.remaining).toBe(remaining);
      if (rejection) expect(res.rejection).toBe(rejection);
    },
  );

  test("builds quota entries and handles unbounded roles", () => {
    const quotaAdm = {
      ready: true,
      kinds: { image: ka(true, 1, 2, true, "last_frame"), video: ka(false, 0, 0, false) },
    };
    expect(referenceQuotaEntries(quotaAdm, { image: 1 })).toEqual([
      { kind: "image", used: 2, maximum: 2 },
    ]);
    const omni = makeInputMode({
      ...firstLast,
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
    });
    const refs = [
      { role: "reference", kind: "text" },
      { role: "reference", kind: "image" },
    ] as const;
    expect(referenceRoleSlots(omni, [...refs], { image: 1 })).toEqual([]);
    expect(referenceRoleSummary([])).toBe("");
  });

  const ff = { role: "first_frame", kind: "image" } as const;
  const lf = { role: "last_frame", kind: "image" } as const;
  const roleCases: Array<
    [
      string,
      Array<{ role: string; kind: "text" | "image" | "video" | "audio" }>,
      Record<string, number>,
      number[][] | undefined,
      string,
    ]
  > = [
    [
      "missing last",
      [ff],
      {},
      [
        [1, 0, 0],
        [0, 0, 1],
      ],
      "待补尾帧",
    ],
    ["missing first", [lf], {}, undefined, "待补首帧"],
    ["both full", [ff, lf], {}, undefined, "首尾帧已满"],
    [
      "pending upload",
      [],
      { image: 1 },
      [
        [0, 1, 0],
        [0, 0, 1],
      ],
      "首帧待提交 · 待补尾帧",
    ],
  ];
  test.each(roleCases)("role slots for %s", (_l, refs, reserved, counts, summary) => {
    const slots = referenceRoleSlots(firstLast, refs, reserved);
    if (counts)
      expect(slots.map((slot) => [slot.filled, slot.pending, slot.remaining])).toEqual(counts);
    expect(referenceRoleSummary(slots)).toBe(summary);
  });
});

describe("canvasNodeReferenceChoices & filterReferenceChoices", () => {
  const pv = (name: string): MediaPreview =>
    makeMediaPreview({ name, media_url: `/assets/${name}`, has_metadata: false });
  const cn = (
    id: string,
    type: string,
    current_asset_id: string,
    media?: MediaPreview,
    name = "",
  ) => makeCanvasNode({ node: { id, type, name, current_asset_id, ...(media ? { media } : {}) } });

  const [nImg, nVid, nAud, nTxt] = [
    cn("n1", "image", "image-1", pv("首图")),
    cn("n2", "video", "video-1", pv("片段")),
    cn("n3", "audio", "audio-1"),
    cn("n1", "text", "text-1", pv("剧本")),
  ];
  const [nSh1, nSh2, nSh3] = [
    cn("n1", "image", "shared", pv("共享"), "A"),
    cn("n2", "image", "shared", pv("共享"), "B"),
    cn("n3", "video", "shared", pv("共享"), "C"),
  ];

  test.each([
    ["non-text nodes", [nImg, nVid, nAud], ["image-1", "video-1", "audio-1"]],
    ["filters text nodes", [nTxt, cn("n2", "image", "image-1")], ["image-1"]],
    ["filters empty nodes", [cn("n1", "image", ""), cn("n2", "video", "", pv("未生成"))], []],
    [
      "preserves order",
      [cn("n1", "video", "video-1"), cn("n2", "image", "image-1"), nAud],
      ["video-1", "image-1", "audio-1"],
    ],
    ["shared asset per node", [nSh1, nSh2, nSh3], ["shared", "shared", "shared"]],
  ] as const)("filtering: %s", (_l, nodes, expected) => {
    expect(canvasNodeReferenceChoices([...nodes]).map((choice) => choice.assetID)).toEqual([
      ...expected,
    ]);
  });

  test("keeps node/asset identity separate and matches search with node name priority", () => {
    const media = pv("画布封面");
    expect(
      canvasNodeReferenceChoices([
        cn("node-image", "image", "image-1", media, "镜头 A"),
        cn("node-video", "video", "video-1"),
      ]),
    ).toEqual([
      {
        nodeID: "node-image",
        assetID: "image-1",
        kind: "image",
        name: "镜头 A",
        assetName: "画布封面",
        media,
      },
      {
        nodeID: "node-video",
        assetID: "video-1",
        kind: "video",
        name: "video-1",
        media: undefined,
      },
    ]);
    const shared = canvasNodeReferenceChoices([
      cn("node-a", "image", "shared", pv("共享"), "镜头 A"),
      cn("node-b", "image", "shared", pv("共享"), "镜头 B"),
    ]);
    expect(shared.map((choice) => [choice.nodeID, choice.assetID])).toEqual([
      ["node-a", "shared"],
      ["node-b", "shared"],
    ]);

    const choices: ReferenceAssetChoice[] = [
      {
        nodeID: "node-a",
        assetID: "asset-a",
        kind: "image",
        name: "雨夜街道",
        assetName: "image.png",
        media: pv("image.png"),
      },
      {
        nodeID: "node-b",
        assetID: "asset-b",
        kind: "image",
        name: "站台",
        assetName: "雨夜素材.png",
        media: pv("雨夜素材.png"),
      },
    ];
    expect(filterReferenceChoices(choices, "雨夜").map((choice) => choice.nodeID)).toEqual([
      "node-a",
      "node-b",
    ]);
    expect(filterReferenceChoices(choices, "IMAGE").map((choice) => choice.nodeID)).toEqual([
      "node-a",
    ]);
    expect(filterReferenceChoices(choices, "   ")).toEqual(choices);

    const renamed = choices.map((choice) =>
      choice.nodeID === "node-a" ? { ...choice, name: "黎明街道" } : choice,
    );
    expect(filterReferenceChoices(renamed, "雨夜街道")).toEqual([]);
    expect(filterReferenceChoices(renamed, "黎明").map((choice) => choice.nodeID)).toEqual([
      "node-a",
    ]);
    expect(filterReferenceChoices(renamed, "image.png").map((choice) => choice.nodeID)).toEqual([
      "node-a",
    ]);
  });
});
