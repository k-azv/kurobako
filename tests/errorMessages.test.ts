import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  formatApiError,
  generateImageInpaint,
  uploadDerivedImageNode,
  uploadPendingMedia,
} from "@/api/client";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  formatErrorCode,
  isMissingAssetError,
  isMissingNode,
  isMissingUndoAssetError,
  isRemovedAttachmentError,
  isRevisionConflict,
  parseAppError,
  translateLibraryError,
} from "@/lib/errorMessages";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(() => {
  resetLocaleForTest();
});

const appError = (code: string, params?: Record<string, string>, issues?: unknown[]) =>
  new Error(
    `kurobako_err:${JSON.stringify({
      code,
      ...(params ? { params } : {}),
      ...(issues ? { issues } : {}),
    })}`,
  );

describe("structured AppError decoding and bilingual rendering", () => {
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
    expect(formatApiError(appError("invalid_canvas_layout"), "general")).toBe(
      "Invalid node layout size or coordinates",
    );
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
    expect(
      formatApiError(appError("image_dimensions_exceed_side", { maxSide: "16384" }), "library"),
    ).toBe("Image width or height cannot exceed 16,384 pixels");
    expect(formatApiError(appError("remote_request_failed", { action: "ping" }), "provider")).toBe(
      "Connectivity test failed. Check the server address and config",
    );
    expect(formatApiError(appError("credential_plan_mismatch"), "task")).toBe(
      "Credential type does not match your subscription plan",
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
    expect(
      formatApiError(appError("image_dimensions_exceed_pixels", { maxPixels: "100000000" }), "library"),
    ).toBe("图片总像素不能超过 100,000,000 像素");
    expect(
      formatApiError(appError("remote_request_failed", { action: "discover_models" }), "provider"),
    ).toBe("模型发现失败，请检查服务地址与配置");
    expect(formatApiError(appError("credential_plan_mismatch"), "task")).toBe(
      "凭据类型与订阅套餐不匹配",
    );
  });

  test("falls back to task error renderers for image angle TaskError codes", () => {
    setLocaleForTest("en");
    expect(formatApiError(appError("empty_image_output"), "general", "fallback")).toBe(
      "The provider returned no image result",
    );
    expect(formatApiError(appError("content_safety_rejected"), "general", "fallback")).toBe(
      "Input or output content was rejected by safety moderation",
    );
    expect(
      formatApiError(
        appError("remote_rejected_request_detail", { status: "400", detail: "bad angle" }),
        "general",
        "fallback",
      ),
    ).toBe("The remote server rejected the request (HTTP 400): bad angle");
    expect(
      formatApiError(appError("input_too_large", { maxMiB: "64" }), "general", "fallback"),
    ).toBe("Reference media exceeds the 64 MiB limit");
    expect(formatApiError(appError("direct_output_url_expired"), "general", "fallback")).toBe(
      "The direct output download link has expired",
    );

    setLocaleForTest("zh-Hans");
    expect(formatApiError(appError("empty_image_output"), "general", "fallback")).toBe(
      "供应商未返回图片结果",
    );
    expect(formatApiError(appError("content_safety_rejected"), "general", "fallback")).toBe(
      "输入或输出内容未通过安全审核",
    );
    expect(
      formatApiError(
        appError("remote_rejected_request_detail", { status: "429", detail: "slow down" }),
        "general",
        "fallback",
      ),
    ).toBe("远端拒绝请求（HTTP 429）：slow down");
  });

  test("renders image angle upload and protocol errors in en and zh-Hans", () => {
    const cases: Array<[string, string, string]> = [
      [
        "unsupported_image_edit_model",
        "Selected model does not support image angle editing",
        "所选模型不支持改变视角",
      ],
      ["provider_id_required", "Provider ID is required", "缺少供应商标识"],
      ["model_id_required", "Model ID is required", "缺少模型标识"],
      ["invalid_request_body", "Invalid request body", "请求体格式无效"],
    ];
    setLocaleForTest("en");
    for (const [code, enText] of cases) {
      expect(formatApiError(appError(code), "general")).toBe(enText);
      expect(formatErrorCode(code)).toBe(enText);
    }
    setLocaleForTest("zh-Hans");
    for (const [code, , zhText] of cases) {
      expect(formatApiError(appError(code), "general")).toBe(zhText);
      expect(formatErrorCode(code)).toBe(zhText);
    }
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

  test("technical, legacy prose, and unknown errors collapse to localized domain fallbacks", () => {
    setLocaleForTest("en");
    const raw = new Error('SQLITE_BUSY: {"secret":"stack"}');
    expect(formatApiError(raw, "library")).toBe("Library operation failed");
    expect(formatApiError(new Error("library: folder is not empty"), "library")).toBe(
      "Library operation failed",
    );
    expect(formatApiError(new Error("node: config revision conflict"), "configuration")).toBe(
      "Generation config operation failed",
    );
    expect(formatApiError(new Error("generation: HTTP 401: unauthorized"), "provider")).toBe(
      "Provider operation failed",
    );
    expect(formatApiError(raw, "library", "custom fallback")).toBe("custom fallback");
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
    expect(translateLibraryError(appError("folder_not_empty"))).toBe(
      "该文件夹不为空，请先移出或删除其中的内容",
    );
    expect(translateLibraryError(new Error("library: folder is not empty"), "自定义失败")).toBe(
      "自定义失败",
    );
    expect(translateLibraryError(appError("folder_not_empty"), "自定义失败")).toContain(
      "该文件夹不为空",
    );
  });

  test("renders batch export error codes via formatApiError and formatErrorCode on locale switch", () => {
    const cases: Array<[string, string, string]> = [
      ["export_target_not_found", "Export folder does not exist", "导出目录不存在"],
      ["export_target_not_writable", "Export folder is not writable", "导出目录不可写"],
      [
        "export_source_changed",
        "Source content changed. Return to the list and verify before exporting",
        "源内容已变化，请返回清单重新确认后再导出",
      ],
      ["export_cancelled", "Export cancelled", "导出已取消"],
      ["batch_export_busy", "Another batch export is already in progress", "当前已有批量导出正在进行中"],
      [
        "export_directory_forbidden",
        "This folder is not allowed to be opened",
        "不允许打开该目录",
      ],
      ["export_directory_missing", "Export folder no longer exists", "导出目录已不存在"],
      ["export_job_id_required", "Export job ID is required", "缺少导出任务标识"],
      ["export_items_required", "Select at least one item to export", "请至少选择一项要导出的内容"],
      ["export_invalid_source", "Invalid export source", "导出源无效"],
    ];

    setLocaleForTest("en");
    for (const [code, enText] of cases) {
      expect(formatApiError(appError(code), "general")).toBe(enText);
      expect(formatErrorCode(code)).toBe(enText);
    }
    expect(formatErrorCode("unknown_batch_code", undefined, "Fallback text")).toBe("Fallback text");
    expect(formatErrorCode("reference_kind_limit_exceeded", { kind: "image", max: "2" })).toBe(
      "This input mode supports at most 2 image references",
    );

    setLocaleForTest("zh-Hans");
    for (const [code, , zhText] of cases) {
      expect(formatApiError(appError(code), "general")).toBe(zhText);
      expect(formatErrorCode(code)).toBe(zhText);
    }
    expect(formatErrorCode("internal_error", undefined, "回退文案")).toBe("回退文案");
  });

  test("renders local media job error codes and project_has_active_tasks in en and zh-Hans", () => {
    const cases: Array<[string, string, string]> = [
      ["project_has_active_tasks", "Project still has unfinished tasks", "项目仍有关联的未终结任务"],
      ["ffmpeg_not_found", "FFmpeg was not found. Install FFmpeg and try again", "未找到 FFmpeg，请安装 FFmpeg 后重试"],
      ["video_trim_invalid_range", "Invalid trim range. Check the start and end times", "截取区间无效，请检查起止时间"],
      ["video_trim_too_short", "Clip duration must be at least 0.1 seconds", "截取片段时长至少需要 0.1 秒"],
      [
        "video_trim_full_range_unchanged",
        "Trim range matches the full video. Adjust the start or end time",
        "截取区间与原视频完整时长相同，请调整起止时间",
      ],
      ["local_transcode_failed", "Local media processing failed", "本地媒体处理失败"],
      ["local_transcode_interrupted", "Local media processing was interrupted", "本地媒体处理已中断"],
      ["local_job_not_found", "Local media job not found", "本地媒体处理任务不存在"],
      [
        "local_job_state_conflict",
        "Local media job has already finished and cannot be changed",
        "本地媒体处理任务已结束，无法变更状态",
      ],
      [
        "video_mux_invalid_params",
        "Invalid audio mux settings. Check the selected tracks and options",
        "合音参数无效，请检查音轨与选项配置",
      ],
      [
        "video_mux_invalid_offset",
        "Audio start offset is out of range for this video",
        "音轨起始偏移超出当前视频可用范围",
      ],
      [
        "video_mux_output_too_short",
        "Output duration must be at least 0.1 seconds",
        "合音后的输出时长至少需要 0.1 秒",
      ],
      [
        "video_mux_source_no_audio",
        "Source video has no audio track to mix with",
        "原视频没有音轨，无法与原声混合",
      ],
      [
        "video_mux_silent_output",
        "Keep at least one audio track above 0% volume",
        "请至少保留一条音轨的音量高于 0%",
      ],
      [
        "video_overlay_text_invalid_params",
        "Invalid title or subtitle settings. Check the text items and options",
        "标题与字幕参数无效，请检查条目与选项配置",
      ],
      [
        "video_overlay_text_empty_text",
        "Text content cannot be empty",
        "文本内容不能为空",
      ],
      [
        "video_overlay_text_invalid_range",
        "Invalid display time range. Check the start and end times",
        "显示时间区间无效，请检查起止时间",
      ],
      [
        "video_overlay_text_font_unavailable",
        "Selected font is not available on this system",
        "所选字体在当前系统中不可用",
      ],
      [
        "video_overlay_text_filter_unavailable",
        "FFmpeg is missing subtitle rendering support with Unicode line breaking",
        "当前 FFmpeg 缺少支持 Unicode 断行的字幕渲染滤镜",
      ],
    ];
    setLocaleForTest("en");
    for (const [code, enText] of cases) {
      expect(formatApiError(appError(code), "general")).toBe(enText);
      expect(formatErrorCode(code)).toBe(enText);
    }
    setLocaleForTest("zh-Hans");
    for (const [code, , zhText] of cases) {
      expect(formatApiError(appError(code), "general")).toBe(zhText);
      expect(formatErrorCode(code)).toBe(zhText);
    }
  });

  test("predicates recognize stable AppError codes only", () => {
    expect(isMissingNode(appError("node_not_found"))).toBe(true);
    expect(isMissingNode(appError("asset_not_found"))).toBe(false);
    expect(isMissingNode(new Error("node: not found: node-1"))).toBe(false);
    expect(isRevisionConflict(appError("config_revision_conflict"))).toBe(true);
    expect(isRevisionConflict(appError("node_not_found"))).toBe(false);
    expect(isRevisionConflict("node: config revision conflict")).toBe(false);
    expect(isRemovedAttachmentError(appError("attachment_removed"))).toBe(true);
    expect(isRemovedAttachmentError(appError("asset_not_found"))).toBe(false);
    expect(isRemovedAttachmentError(new Error("attachment was removed"))).toBe(false);
    expect(isMissingAssetError(appError("asset_not_found"))).toBe(true);
    expect(isMissingAssetError(appError("restore_media_deleted"))).toBe(false);
    expect(isMissingUndoAssetError(appError("restore_media_deleted"))).toBe(true);
    expect(isMissingUndoAssetError(appError("asset_not_found"))).toBe(true);
    expect(isMissingUndoAssetError(appError("node_not_found"))).toBe(false);
    expect(isMissingUndoAssetError(new Error("asset: not found: asset-123"))).toBe(false);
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

test("uploadDerivedImageNode normalizes Blob to File, encodes query params, and maps derivation errors", async () => {
  const originalFetch = globalThis.fetch;
  const originalMygo = Reflect.get(globalThis, "mygo");
  let capturedURL: URL | undefined;
  let capturedBody: BodyInit | null | undefined;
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
    globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
      capturedURL = input instanceof URL ? input : new URL(String(input));
      capturedBody = init?.body;
      return {
        ok: true,
        json: async () => ({
          source_node_id: "src-node-1",
          node: { x: 260, y: 12, width: 224, height: 126, z_index: 2, node: { id: "new-node-1" } },
        }),
      };
    }) as unknown as typeof fetch;

    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const result = await uploadDerivedImageNode({
      projectID: "proj-1",
      sourceNodeID: "src-node-1",
      sourceAssetID: "src-asset-1",
      operation: "image_crop",
      params: { x: 1, y: 2, width: 4, height: 3, source_width: 10, source_height: 8, aspect_ratio: "4:3" },
      file: blob,
      positionX: 260,
      positionY: 12,
      fileName: "shot-crop.png",
    });

    expect(result.source_node_id).toBe("src-node-1");
    expect(capturedURL?.pathname).toBe("/upload/derived-image-node");
    expect(capturedURL?.searchParams.get("token")).toBe("secret");
    expect(capturedURL?.searchParams.get("project_id")).toBe("proj-1");
    expect(capturedURL?.searchParams.get("source_node_id")).toBe("src-node-1");
    expect(capturedURL?.searchParams.get("source_asset_id")).toBe("src-asset-1");
    expect(capturedURL?.searchParams.get("operation")).toBe("image_crop");
    expect(capturedURL?.searchParams.get("x")).toBe("260");
    expect(capturedURL?.searchParams.get("y")).toBe("12");
    expect(capturedURL?.searchParams.get("name")).toBe("shot-crop.png");
    expect(JSON.parse(capturedURL?.searchParams.get("params") ?? "{}")).toEqual({
      x: 1,
      y: 2,
      width: 4,
      height: 3,
      source_width: 10,
      source_height: 8,
      aspect_ratio: "4:3",
    });
    expect(capturedBody).toBeInstanceOf(File);
    expect((capturedBody as File).name).toBe("shot-crop.png");
    expect((capturedBody as File).type).toBe("image/png");

    setLocaleForTest("en");
    expect(formatApiError('kurobako_err:{"code":"unsupported_derivation_operation"}', "general")).toBe(
      "Unsupported image editing operation",
    );
    expect(formatApiError('kurobako_err:{"code":"invalid_derivation_params"}', "general")).toBe(
      "Invalid image editing parameters",
    );
    expect(formatApiError('kurobako_err:{"code":"derivation_output_format_mismatch"}', "general")).toBe(
      "Output image format does not match the source image contract",
    );
    setLocaleForTest("zh-Hans");
    expect(formatApiError('kurobako_err:{"code":"unsupported_derivation_operation"}', "general")).toBe(
      "不支持的图片处理操作",
    );
    expect(formatApiError('kurobako_err:{"code":"invalid_derivation_params"}', "general")).toBe(
      "图片处理参数无效",
    );
    expect(formatApiError('kurobako_err:{"code":"derivation_output_format_mismatch"}', "general")).toBe(
      "输出图片格式与原图要求不匹配",
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalMygo === undefined) {
      Reflect.deleteProperty(globalThis, "mygo");
    } else {
      Object.assign(globalThis, { mygo: originalMygo });
    }
  }
});

test("generateImageInpaint posts multipart form with AbortSignal and maps inpaint and provider error codes", async () => {
  const originalFetch = globalThis.fetch;
  const originalMygo = Reflect.get(globalThis, "mygo");
  let capturedURL: URL | undefined;
  let capturedBody: BodyInit | null | undefined;
  let capturedSignal: AbortSignal | null | undefined;
  const controller = new AbortController();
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
    globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
      capturedURL = input instanceof URL ? input : new URL(String(input));
      capturedBody = init?.body;
      capturedSignal = init?.signal ?? null;
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }) as unknown as typeof fetch;

    const blob = await generateImageInpaint({
      projectID: "proj-1",
      sourceNodeID: "node-1",
      sourceAssetID: "asset-1",
      providerID: "prov-minimax",
      modelID: "MiniMax-H3-Image",
      prompt: "换成一束花",
      resolution: "2K",
      original: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      guide: new Blob([new Uint8Array([4, 5, 6])], { type: "image/png" }),
      signal: controller.signal,
    });

    expect(blob.size).toBe(4);
    expect(capturedURL?.pathname).toBe("/upload/image-inpaint-generate");
    expect(capturedURL?.searchParams.get("token")).toBe("secret");
    expect(capturedSignal).toBe(controller.signal);
    expect(capturedBody).toBeInstanceOf(FormData);
    const form = capturedBody as FormData;
    expect(form.get("project_id")).toBe("proj-1");
    expect(form.get("source_node_id")).toBe("node-1");
    expect(form.get("source_asset_id")).toBe("asset-1");
    expect(form.get("provider_id")).toBe("prov-minimax");
    expect(form.get("model_id")).toBe("MiniMax-H3-Image");
    expect(form.get("prompt")).toBe("换成一束花");
    expect(form.get("resolution")).toBe("2K");
    expect(form.get("original")).toBeInstanceOf(File);
    expect(form.get("guide")).toBeInstanceOf(File);

    setLocaleForTest("zh-Hans");
    expect(formatApiError('kurobako_err:{"code":"inpaint_model_unsupported"}', "general")).toBe(
      "所选模型不支持局部重绘",
    );
    expect(
      formatApiError('kurobako_err:{"code":"inpaint_prompt_too_long","params":{"max":"4000"}}', "general"),
    ).toBe("修改提示词超过 4000 个字符上限");
    expect(formatApiError('kurobako_err:{"code":"inpaint_invalid_resolution"}', "general")).toBe(
      "不支持的局部重绘分辨率档位",
    );
    expect(formatApiError('kurobako_err:{"code":"rate_limited"}', "general")).not.toBe(
      "内部错误",
    );
    expect(formatApiError('kurobako_err:{"code":"empty_image_output"}', "general")).toBe(
      "供应商未返回图片结果",
    );
    expect(
      formatApiError('kurobako_err:{"code":"input_too_large","params":{"maxMiB":"64"}}', "general"),
    ).toContain("64");
    setLocaleForTest("en");
    expect(formatApiError('kurobako_err:{"code":"inpaint_model_unsupported"}', "general")).toBe(
      "Selected model does not support image inpainting",
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalMygo === undefined) {
      Reflect.deleteProperty(globalThis, "mygo");
    } else {
      Object.assign(globalThis, { mygo: originalMygo });
    }
  }
});
