import { describe, expect, test } from "bun:test";
import {
  referenceAddBlockReason,
  referenceKindAdmission,
  referenceQuotaEntries,
} from "@/features/configuration/configFormHelpers";
import {
  canvasNodeReferenceChoices,
  filterReferenceChoices,
  type ReferenceAssetChoice,
} from "@/features/configuration/canvasReferenceChoices";
import type { ConfigReferenceAdmission, MediaPreview } from "@/mygo";
import { makeCanvasNode, makeMediaPreview } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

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
): ConfigReferenceAdmission => ({
  ready: true,
  kinds: { image: ka(true, used, limit, roleAvail, role) },
});

const unsup: ConfigReferenceAdmission = {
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
      ConfigReferenceAdmission | undefined,
      "image" | "video",
      number,
      string,
      number | null | undefined,
      boolean,
      string | undefined,
    ]
  > = [
    ["not-ready", undefined, "image", 0, "not-ready", undefined, false, "节点配置尚未加载"],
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

  test("enforces total media limit for media kinds while keeping text addable", () => {
    const omniFull: ConfigReferenceAdmission = {
      ready: true,
      media_used: 12,
      has_media_limit: true,
      media_limit: 12,
      kinds: {
        image: ka(true, 9, 9, true, "reference"),
        video: ka(true, 3, 3, true, "reference"),
        audio: ka(true, 0, 3, true, "reference"),
        text: ka(true, 0, 0, true, "reference"),
      },
    };
    const audioRes = referenceKindAdmission(omniFull, "audio", 0);
    expect(audioRes.status).toBe("full");
    expect(audioRes.canAdd).toBe(false);
    expect(audioRes.rejection).toBe("该输入模式最多支持 12 个参考媒体");

    const textRes = referenceKindAdmission(omniFull, "text", 0);
    expect(textRes.status).toBe("unlimited");
    expect(textRes.canAdd).toBe(true);
    expect(textRes.rejection).toBe("");

    expect(referenceAddBlockReason(omniFull, {})).toBe("该输入模式最多支持 12 个参考媒体");
  });

  test("builds quota entries from accepted limited kinds", () => {
    const quotaAdm = {
      ready: true,
      kinds: { image: ka(true, 1, 2, true, "last_frame"), video: ka(false, 0, 0, false) },
    };
    expect(referenceQuotaEntries(quotaAdm, { image: 1 })).toEqual([
      { kind: "image", used: 2, maximum: 2 },
    ]);
  });

  const addCases: Array<[string, ConfigReferenceAdmission | undefined, Record<string, number>, string]> =
    [
      ["not ready", undefined, {}, ""],
      [
        "no accepted kind",
        {
          ready: true,
          kinds: { image: ka(false, 0, 0, false), video: ka(false, 0, 0, false) },
        },
        {},
        "",
      ],
      ["one addable kind", unsup, {}, ""],
      ["all full", img(2, 2, false), {}, "当前输入模式的参考配额已满"],
      ["reserved fills quota", img(1, 2, true), { image: 1 }, "当前输入模式的参考配额已满"],
      ["all without role", img(1, 4, false), {}, "没有可用的参考角色"],
      [
        "mixed full and no-role",
        {
          ready: true,
          kinds: { image: ka(true, 2, 2, false), video: ka(true, 0, 5, false) },
        },
        {},
        "当前输入模式暂无可继续添加的参考配额",
      ],
    ];
  test.each(addCases)("add block reason for %s", (_l, adm, reserved, reason) => {
    expect(referenceAddBlockReason(adm, reserved)).toBe(reason);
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
    text_body = "",
  ) =>
    makeCanvasNode({
      node: {
        id,
        type,
        name,
        current_asset_id,
        text_body,
        ...(media ? { media } : {}),
      },
    });

  const [nImg, nVid, nAud, nTxt, nEmptyTxt] = [
    cn("n1", "image", "image-1", pv("首图")),
    cn("n2", "video", "video-1", pv("片段")),
    cn("n3", "audio", "audio-1"),
    cn("n4", "text", "text-1", undefined, "剧本节点", "雨夜巷口追逐戏"),
    cn("n5", "text", "text-empty", undefined, "空文本", "   \n "),
  ];
  const [nSh1, nSh2, nSh3] = [
    cn("n1", "image", "shared", pv("共享"), "A"),
    cn("n2", "image", "shared", pv("共享"), "B"),
    cn("n3", "video", "shared", pv("共享"), "C"),
  ];

  test.each([
    ["non-text nodes", [nImg, nVid, nAud], ["image-1", "video-1", "audio-1"]],
    ["includes non-empty text and filters empty text", [nTxt, nEmptyTxt, cn("n2", "image", "image-1")], ["text-1", "image-1"]],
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

  test("excludes current node from canvas node choices", () => {
    const choices = canvasNodeReferenceChoices([nImg, nVid, nTxt], "n2");
    expect(choices.map((choice) => choice.nodeID)).toEqual(["n1", "n4"]);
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
