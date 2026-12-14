import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { formatApiError, uploadPendingMedia } from "@/api/client";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  isMissingNode,
  isMissingUndoAssetError,
  isRemovedAttachmentError,
  isRevisionConflict,
  parseAppError,
  rawErrorMessage,
  translateConfigurationError,
  translateLibraryError,
  translateProviderError,
  translateSubmitError,
  translateTaskActionError,
} from "@/lib/errorMessages";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(() => {
  resetLocaleForTest();
});

const err = (msg: string) => new Error(msg);
const ce = (method: string, msg: string) => Object.assign(err(msg), { name: "CallError", method });
const lib = (msg: unknown, fb?: string) => translateLibraryError(msg, fb);
const task = (msg: unknown) => translateTaskActionError(msg);
const sub = (msg: unknown) => translateSubmitError(msg);
const conf = (msg: unknown, fb?: string) => translateConfigurationError(msg, fb);
const prov = (msg: unknown, fb?: string) => translateProviderError(msg, fb);
const fns = { lib, task, sub, conf, prov } as const;

test("CallError contracts", () => {
  expect(lib(ce("Library.DeleteItem", "library: item not found"))).toBe(
    "该资源库条目不存在或已被删除",
  );
  expect(lib(ce("Assets.GetAsset", "asset: disk is full"))).toBe("资源库操作失败");
  expect(task(ce("Generation.RefreshTask", "generation: task not found"))).toBe(
    "任务记录不存在或已被删除",
  );
  expect(task(ce("Generation.RefreshTask", "generation: opaque"))).toBe("任务操作失败，请重试");
  expect(sub(ce("Nodes.SubmitNodeTask", "generation: provider not found"))).toBe(
    "所选服务商不可用",
  );
  expect(sub(ce("Nodes.SubmitNodeTask", "generation: opaque"))).toBe("生成任务提交失败，请重试");
  expect(rawErrorMessage(err(" surface "))).toBe("surface");
  expect(rawErrorMessage({ message: "surface" })).toBe("");
  expect(isMissingNode(ce("Nodes.GetNode", "node: not found: node-1"))).toBe(true);
  expect(isMissingNode(ce("Nodes.GetNode", "Node: not found"))).toBe(false);
  expect(isRemovedAttachmentError(ce("Library.List", "attachment was removed"))).toBe(true);
  expect(isRemovedAttachmentError(ce("Library.List", "attachment missing"))).toBe(false);
});

describe("error message translation rules", () => {
  test.each([
    ["lib", "folder is not empty", "该文件夹不为空，请先移出或删除其中的内容"],
    ["lib", "folder cycle", "不能将文件夹移动到自身或其子目录下"],
    ["lib", "folder not found", "目标文件夹不存在或已被删除"],
    ["lib", "scope mismatch", "目标文件夹不属于当前资源库范围"],
    ["lib", "item not found", "该资源库条目不存在或已被删除"],
    ["lib", "saved prompt not found", "该已保存提示词不存在或已被删除"],
    ["lib", "asset has no metadata", "该成果没有可保存的生成信息"],
    ["lib", "attachment was removed", "部分勾选的参考图片已被移除，列表已刷新，请重新确认"],
    ["lib", "name is required", "名称不能为空"],
    ["lib", "target node already has content", "目标节点已有内容，请拖入空节点或空白画布"],
    ["lib", "already exists", "目标位置已存在同名内容"],
    ["lib", "asset service is unavailable", "素材服务暂不可用，请稍后重试"],
    ["lib", "node has non-terminal tasks", "该节点正在执行生成任务，请等待完成后再操作"],
    ["lib", "generation version not found", "所选版本已不存在"],
    ["lib", "generation version output is incompatible", "该版本内容与节点类型不兼容"],
    ["task", "task is busy", "任务正在处理中，请稍后再试"],
    ["task", "task state conflict", "任务状态已更新"],
    ["task", "task cannot be cancelled", "当前阶段无法取消任务"],
    ["task", "task not found", "任务记录不存在或已被删除"],
    ["task", "task has no remote id", "任务尚未同步到远端，暂时无法重新查询"],
    ["task", "engine paused for quit", "应用正在准备退出，暂时无法操作任务"],
    ["task", "engine is not started", "任务服务尚未就绪，请稍后重试"],
    ["sub", "node has non-terminal tasks", "节点已有未结束的生成任务"],
    ["sub", "execution driver unavailable", "所选模型的执行服务不可用"],
    ["sub", "provider not found", "所选服务商不可用"],
    ["sub", "driver conflict", "所选模型的执行服务正忙，请稍后重试"],
    ["sub", "config revision conflict", "节点配置已更新，请重新提交"],
    ["sub", "asset not ready", "素材尚未上传完成，请稍后重试"],
    ["sub", "task engine paused for quit", "应用正在准备退出，暂时无法提交任务"],
    ["sub", "task engine is not started", "任务服务尚未就绪，请稍后重试"],
    ["sub", "generation service is unavailable", "生成服务不可用，请稍后重试"],
    ["sub", "node not found", "节点已不存在"],
    ["conf", "config revision conflict", "节点配置已更新，请重新提交"],
    ["conf", "node has non-terminal tasks", "节点已有未结束的生成任务"],
    ["conf", "provider has non-terminal tasks", "服务商仍有关联的未结束任务，暂时无法操作"],
    ["conf", "provider not found", "所选服务商不可用"],
    ["conf", "model not found", "所选模型不可用"],
    ["conf", "asset not ready", "素材尚未上传完成，请稍后重试"],
    ["conf", "asset not found", "素材不存在或已被删除"],
    ["conf", "selected version changed", "节点选中版本已变化，请重试"],
    ["conf", "node not found", "节点已不存在"],
    ["conf", "dynamic options are not supported", "当前模型不支持动态选项"],
    ["conf", "invalid provider configuration", "服务商配置无效"],
    ["conf", "provider configuration changed", "服务商配置已变更，请重试"],
    ["prov", "provider name already exists", "服务商名称已存在"],
    ["prov", "provider not found", "服务商不存在或已被删除"],
    ["prov", "provider has non-terminal tasks", "服务商仍有关联的未结束任务，暂时无法操作"],
    ["prov", "same-account confirmation required", "更换密钥前需要确认仍为同一账号"],
    ["prov", "provider configuration changed", "服务商配置已变更，请重试"],
    ["prov", "invalid provider configuration", "服务商配置无效"],
  ] as const)("%s: %s", (kind, msg, out) => {
    const prefix = kind === "lib" ? "library: " : "generation: ";
    expect(fns[kind](err(`${prefix}${msg}`))).toBe(out);
  });
});

describe("Chinese reason preservation and technical payload collapse", () => {
  test.each([
    [
      prov,
      "generation: invalid provider configuration: Base URL 只允许 http 或 https",
      "Base URL 只允许 http 或 https",
    ],
    [
      conf,
      "generation: invalid provider configuration: Base URL 不能包含用户信息",
      "Base URL 不能包含用户信息",
    ],
    [
      prov,
      "generation: provider api key change requires same-account confirmation: 存在未终结任务时轮换密钥需要确认仍为同一账号",
      "存在未终结任务时轮换密钥需要确认仍为同一账号",
    ],
    [conf, "generation: 所选模型不支持 1080P 分辨率", "所选模型不支持 1080P 分辨率"],
    [conf, "node: 2K 分辨率仅支持 5、8、10 秒", "2K 分辨率仅支持 5、8、10 秒"],
    [conf, "generation: TTS 音色加载失败", "TTS 音色加载失败"],
    [conf, "generation: MiniMax 服务暂时不可用", "MiniMax 服务暂时不可用"],
    [conf, "generation: 写入 API Key 失败", "写入 API Key 失败"],
    [sub, "node: 提交前需要至少 1 个首帧参考", "提交前需要至少 1 个首帧参考"],
    [lib, "asset: 素材已被删除", "素材已被删除"],
    [conf, "generation: 配置已更新。", "配置已更新"],
    [conf, "generation: 配置已更新: sqlite: opaque", "配置已更新"],
  ] as const)("keeps %s", (translate, raw, out) => {
    expect(translate(err(raw))).toBe(out);
  });

  test.each([
    [conf, "generation: HTTP 401: unauthorized", "鉴权失败，请检查 API Key"],
    [prov, "generation: HTTP 402: payment required", "账号余额或额度不足"],
    [conf, "generation: HTTP 403: forbidden", "当前账号无权限访问该服务"],
    [prov, "generation: HTTP 429: too many requests", "请求过于频繁，请稍后重试"],
    [conf, "generation: HTTP 502: bad gateway", "远端服务暂时不可用，请稍后重试"],
    [
      conf,
      "generation: 请求超时，请检查网络或服务地址: context deadline exceeded",
      "请求超时，请检查网络或服务地址",
    ],
    [
      conf,
      "generation: dial tcp 127.0.0.1:9: connect: connection refused",
      "无法连接到服务地址",
    ],
    [
      conf,
      "generation: 非回环网络请求已被拦截: platform: non-loopback HTTP request blocked",
      "当前仅允许访问本机服务地址",
    ],
    [
      conf,
      "generation: 远端返回数据格式异常: json: cannot unmarshal object",
      "远端返回数据格式异常，请检查服务地址与协议",
    ],
  ] as const)("localizes %s", (translate, raw, out) => {
    expect(translate(err(raw))).toBe(out);
  });

  test.each([
    [conf, 'generation: failed https://api.example.com: {"error":"x"}', "生成配置操作失败"],
    [conf, "generation: HTTP 200", "生成配置操作失败"],
    [conf, "generation: panic: runtime error", "生成配置操作失败"],
    [lib, "library: disk is full", "资源库操作失败"],
    [
      lib,
      "generation: unexpected EOF",
      "远端返回数据格式异常，请检查服务地址与协议",
    ],
    [task, "generation: invalid character 'x'", "远端返回数据格式异常，请检查服务地址与协议"],
    [sub, "generation: node: inner english chain", "生成任务提交失败，请重试"],
    [prov, "SQLITE_BUSY: database is locked", "服务商操作失败"],
  ] as const)("collapses technical payload %s", (translate, raw, out) => {
    expect(translate(err(raw))).toBe(out);
  });

  test("hides backend snake_case field names while keeping product terms", () => {
    expect(conf(err("node: role 不能为空"))).toBe("参考用途不能为空");
    const missingSlot = conf(err("node: 缺少 slot_index"));
    expect(missingSlot).toBe("生成配置操作失败");
    expect(missingSlot).not.toContain("slot_index");

    for (const raw of [
      "generation: Base URL 可访问",
      "generation: API Key 已保存",
      "generation: MiniMax 服务暂时不可用",
      "generation: 所选模型不支持 1080P 分辨率",
      "generation: 2K 分辨率仅支持 5、8、10 秒",
      "generation: Base URL 只允许 http 或 https",
    ]) {
      expect(conf(err(raw))).toBe(raw.replace(/^generation:\s*/, ""));
    }
  });

  test.each([
    "sql: no rows in result set",
    "x509: certificate signed by unknown authority",
    "tls: handshake failure",
    "panic: nil pointer",
  ])("rejects technical payload %s even with a Chinese prefix", (payload) => {
    expect(conf(err(`generation: 加载失败: ${payload}`))).toBe("生成配置操作失败");
    expect(conf(err(payload))).toBe("生成配置操作失败");
  });
});

test("precedence, prefix stripping, Chinese gate, and fallbacks", () => {
  const m1 =
    "generation: node has non-terminal tasks; target node already has content; already exists";
  expect(lib(err(m1))).toBe("目标节点已有内容，请拖入空节点或空白画布");
  expect(lib(err("node: node has non-terminal tasks; already exists"))).toBe(
    "目标位置已存在同名内容",
  );
  for (const pfx of ["library: ", "Library: ", "NODE: ", "asset:\t", "project:  ", "generation: "])
    expect(lib(err(`${pfx}disk is full`))).toBe("资源库操作失败");
  expect(lib(err("Library: "))).toBe("资源库操作失败");
  expect(lib(err("disk is full"))).toBe("资源库操作失败");
  expect(lib(err(""))).toBe("资源库操作失败");
  expect(lib(err("   "), "自定义失败")).toBe("自定义失败");
  expect(lib("folder is not empty", "自定义失败")).toBe("自定义失败");
  expect(lib({ message: "folder is not empty" })).toBe("资源库操作失败");
  expect(lib(null, "自定义失败")).toBe("自定义失败");
  expect(lib(undefined)).toBe("资源库操作失败");
  expect(task(err("generation: task state conflict; task is busy"))).toBe(
    "任务正在处理中，请稍后再试",
  );
  expect(task(err("node: task not found; task cannot be cancelled"))).toBe("当前阶段无法取消任务");
  const m2 = "generation: node has non-terminal tasks; execution driver unavailable";
  expect(sub(err(m2))).toBe("节点已有未结束的生成任务");
  expect(sub(err("provider not found; driver conflict"))).toBe("所选服务商不可用");
  const zh =
    "generation: 所选模型不可用|node: 节点正在使用中|project: 项目已关闭|GENERATION:\t所选模型不可用";
  for (const raw of zh.split("|")) {
    const out = raw.split(/[:\t ]+/)[1]!;
    expect(task(err(raw))).toBe(out);
    expect(sub(err(raw))).toBe(out);
    expect(conf(err(raw))).toBe(out);
  }
  const bad = ["opaque", "generation: opaque", "generation: ", "", "   "].map(err);
  for (const val of [...bad, "task is busy", null]) expect(task(val)).toBe("任务操作失败，请重试");
  for (const val of [...bad, "node not found", null])
    expect(sub(val)).toBe("生成任务提交失败，请重试");
  for (const val of [...bad, "opaque", null]) {
    expect(conf(val)).toBe("生成配置操作失败");
    expect(conf(val, "自定义失败")).toBe("自定义失败");
    expect(prov(val)).toBe("服务商操作失败");
    expect(prov(val, "自定义失败")).toBe("自定义失败");
  }
});

test("error predicates match exact prefixes, conflict phrasing, and attachment removal", () => {
  for (const ok of ["node: not found", "node: not found: node-1", "node: not foundish"])
    expect(isMissingNode(err(ok))).toBe(true);
  for (const no of ["Node: not found", " node: not found", "node: missing"])
    expect(isMissingNode(err(no))).toBe(false);
  for (const raw of ["node: not found", null]) expect(isMissingNode(raw)).toBe(false);
  const rev =
    "config revision conflict|REVISION CONFLICT|Config Revision Conflict|node: revision conflict: revision 4";
  for (const ok of rev.split("|")) expect(isRevisionConflict(ok)).toBe(true);
  for (const no of ["config conflict", ""]) expect(isRevisionConflict(no)).toBe(false);
  const att = "attachment was removed|ATTACHMENT WAS REMOVED|部分附件已移除|参考素材不可用";
  for (const ok of att.split("|")) expect(isRemovedAttachmentError(err(ok))).toBe(true);
  for (const val of [err("attachment missing"), err("已 移 除"), "attachment was removed", null])
    expect(isRemovedAttachmentError(val)).toBe(false);
});


describe("structured AppError decoding and bilingual rendering", () => {
  const appError = (code: string, params?: Record<string, string>, issues?: unknown[]) =>
    new Error(
      `kurobako_err:${JSON.stringify({
        code,
        ...(params ? { params } : {}),
        ...(issues ? { issues } : {}),
      })}`,
    );

  test("parses IPC and HTTP upload payloads including params and issues", () => {
    const payload = parseAppError(
      new Error(
        'kurobako_err:{"code":"config_validation_failed","issues":[{"code":"prompt_required","field":"prompt","params":{"limit":"1"}}]}',
      ),
    );
    expect(payload).toEqual({
      code: "config_validation_failed",
      issues: [{ code: "prompt_required", field: "prompt", params: { limit: "1" } }],
    });
    expect(parseAppError('kurobako_err:{"code":"node_not_found"}')).toEqual({
      code: "node_not_found",
    });
    expect(parseAppError(new Error("node: not found"))).toBeNull();
    expect(parseAppError(new Error("kurobako_err:not-json"))).toBeNull();
    expect(parseAppError(new Error('kurobako_err:{"code":""}'))).toBeNull();
  });

  test("renders structured codes in en and zh-Hans across IPC and upload errors", () => {
    setLocaleForTest("en");
    expect(formatApiError(appError("node_not_found"), "library")).toBe("Node not found");
    expect(formatApiError(appError("config_revision_conflict"), "configuration")).toBe(
      "Node config was updated. Please submit again",
    );
    expect(
      formatApiError(
        appError("reference_kind_limit_exceeded", { kind: "image", max: "1" }),
        "configuration",
      ),
    ).toBe("This input mode supports at most 1 image reference");
    expect(
      formatApiError(
        appError("reference_kind_limit_exceeded", { kind: "image", max: "2" }),
        "configuration",
      ),
    ).toBe("This input mode supports at most 2 image references");
    expect(
      formatApiError(
        appError("reference_kind_role_incompatible", { kind: "video", role: "first_frame" }),
        "configuration",
      ),
    ).toBe("Video assets cannot be used as first frame references");
    expect(formatApiError(appError("image_dimensions_exceed_side", { maxSide: "16384" }), "library")).toBe(
      "Image width or height cannot exceed 16,384 pixels",
    );
    expect(formatApiError(appError("remote_request_failed", { action: "ping" }), "provider")).toBe(
      "Connectivity test failed. Check the server address and config",
    );

    setLocaleForTest("zh-Hans");
    expect(formatApiError(appError("node_not_found"), "library")).toBe("节点已不存在");
    expect(formatApiError(appError("config_revision_conflict"), "configuration")).toBe(
      "节点配置已更新，请重新提交",
    );
    expect(
      formatApiError(
        appError("reference_kind_limit_exceeded", { kind: "image", max: "1" }),
        "configuration",
      ),
    ).toBe("该输入模式最多支持 1 个图片参考");
    expect(
      formatApiError(
        appError("reference_kind_role_incompatible", { kind: "video", role: "first_frame" }),
        "configuration",
      ),
    ).toBe("视频素材不能作为首帧参考");
    expect(formatApiError(appError("image_dimensions_exceed_pixels", { maxPixels: "100000000" }), "library")).toBe(
      "图片总像素不能超过 100,000,000 像素",
    );
    expect(formatApiError(appError("remote_request_failed", { action: "discover_models" }), "provider")).toBe(
      "模型发现失败，请检查服务地址与配置",
    );
  });

  test("renders config_validation_failed issue payloads in en and zh-Hans", () => {
    const validation = appError("config_validation_failed", undefined, [
      {
        code: "prompt_ref_invalid",
        field: "prompt",
        params: { reason: "empty" },
      },
      {
        code: "parameter_value_invalid",
        field: "params.duration",
        params: { param: "duration", kind: "select" },
      },
    ]);
    setLocaleForTest("en");
    expect(formatApiError(validation, "submit")).toBe(
      "Referenced content is empty; fill the source or remove this reference; Duration setting is not supported by this model",
    );
    expect(formatApiError(appError("config_validation_failed"), "submit")).toBe(
      "Generation config validation failed",
    );
    setLocaleForTest("zh-Hans");
    expect(formatApiError(validation, "configuration")).toBe(
      "提示词引用的参考内容为空，请补全来源内容或移除该引用；时长当前设置不受当前模型支持",
    );
    expect(formatApiError(appError("config_validation_failed"), "configuration")).toBe(
      "生成配置校验未通过",
    );
  });

  test("technical and unknown errors collapse to localized domain fallbacks without leaking payloads", () => {
    setLocaleForTest("en");
    const raw = new Error('SQLITE_BUSY: {"secret":"stack"}');
    expect(formatApiError(raw, "library")).toBe("Library operation failed");
    expect(formatApiError(appError("internal_error"), "library")).toBe("Library operation failed");
    expect(formatApiError(appError("internal_error"), "general")).toBe(
      "Operation failed. Please try again",
    );
    expect(formatApiError(appError("unmapped_future_code"), "provider")).toBe(
      "Provider operation failed",
    );
    expect(formatApiError(appError("unmapped_future_code"), "provider", "custom fallback")).toBe(
      "custom fallback",
    );
    expect(formatApiError(appError("internal_error"), "library")).not.toContain("internal_error");

    setLocaleForTest("zh-Hans");
    expect(formatApiError(raw, "library")).toBe("资源库操作失败");
    expect(formatApiError(appError("internal_error"), "task")).toBe("任务操作失败，请重试");
    expect(formatApiError(appError("unmapped_future_code"), "submit")).toBe(
      "生成任务提交失败，请重试",
    );
  });

  test("predicates recognize stable codes before legacy string fallbacks", () => {
    expect(isMissingNode(appError("node_not_found"))).toBe(true);
    expect(isMissingNode(appError("asset_not_found"))).toBe(false);
    expect(isRevisionConflict('kurobako_err:{"code":"config_revision_conflict"}')).toBe(true);
    expect(isRevisionConflict('kurobako_err:{"code":"node_not_found"}')).toBe(false);
    expect(isRemovedAttachmentError(appError("attachment_removed"))).toBe(true);
    expect(isRemovedAttachmentError(appError("asset_not_found"))).toBe(false);
    expect(isMissingUndoAssetError(appError("restore_media_deleted"))).toBe(true);
    expect(isMissingUndoAssetError(appError("asset_not_found"))).toBe(true);
    expect(isMissingUndoAssetError(appError("node_not_found"))).toBe(false);
  });
});


test("decodes structured errors from local HTTP media upload responses", async () => {
  const originalFetch = globalThis.fetch;
  const originalMygo = Reflect.get(globalThis, "mygo");
  try {
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Assets.ImageUploadURL") {
            return "http://127.0.0.1:4567/upload?token=secret";
          }
          throw new Error(`unexpected call ${method}`);
        },
      },
    });
    globalThis.fetch = (async () => ({
      ok: false,
      text: async () => 'kurobako_err:{"code":"media_empty"}\n',
    })) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await uploadPendingMedia("asset-1", new File(["x"], "photo.png", { type: "image/png" }));
    } catch (cause) {
      caught = cause;
    }
    expect(parseAppError(caught)).toEqual({ code: "media_empty" });

    setLocaleForTest("en");
    expect(formatApiError(caught, "library")).toBe("Media file is empty");
    setLocaleForTest("zh-Hans");
    expect(formatApiError(caught, "library")).toBe("媒体文件为空");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalMygo === undefined) {
      Reflect.deleteProperty(globalThis, "mygo");
    } else {
      Object.assign(globalThis, { mygo: originalMygo });
    }
  }
});
