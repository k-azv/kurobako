import { act } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import { TaskListPopover } from "@/features/workspace/TaskListPopover";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView, taskErrorMessage } from "@/lib/taskState";
import { cleanupDom, flushMicrotasks, render } from "./helpers/dom";
import { makeTaskSummary } from "./helpers/factories";

afterEach(async () => {
  await cleanupDom();
  await act(async () => {
    resetLocaleForTest();
  });
});

const errorTask = (error_code: string, error_params?: Record<string, string>) => ({
  error_code,
  error_params: error_params ?? {},
});

describe("taskErrorMessage", () => {
  const cases: ReadonlyArray<
    readonly [string, Record<string, string> | undefined, string, string]
  > = [
    [
      "auth_failed",
      undefined,
      "Authentication failed or API key is invalid",
      "鉴权失败或 API Key 无效",
    ],
    [
      "model_max_reference_images",
      { max: "1" },
      "This model supports at most 1 reference image",
      "当前型号最多支持 1 张参考图片",
    ],
    [
      "model_max_reference_images",
      { max: "16" },
      "This model supports at most 16 reference images",
      "当前型号最多支持 16 张参考图片",
    ],
    [
      "remote_server_error",
      { status: "502" },
      "Remote server error (HTTP 502)",
      "远端服务错误（HTTP 502）",
    ],
    [
      "prompt_ref_input_missing",
      { slotIndex: "2" },
      "The frozen input referenced at slot 2 does not exist",
      "提示词引用的冻结输入 2 不存在",
    ],
    [
      "input_too_large",
      { maxMiB: "32" },
      "Reference media exceeds the 32 MiB limit",
      "参考媒体大小超过 32 MiB 上限",
    ],
    [
      "transient_error_code_detail",
      { code: "1001", detail: "upstream busy" },
      "The generation service is temporarily unavailable (1001): upstream busy",
      "生成服务暂时不可用（1001）：upstream busy",
    ],
    [
      "transient_error_detail",
      { detail: "upstream busy" },
      "The generation service is temporarily unavailable: upstream busy",
      "生成服务暂时不可用：upstream busy",
    ],
    [
      "invalid_request_detail",
      { detail: "duration is out of range" },
      "Invalid request parameters: duration is out of range",
      "请求参数无效：duration is out of range",
    ],
    [
      "remote_rejected_request_detail",
      { status: "400", detail: "invalid parameter" },
      "The remote server rejected the request (HTTP 400): invalid parameter",
      "远端拒绝请求（HTTP 400）：invalid parameter",
    ],
    [
      "remote_business_error_code_detail",
      { code: "2099", detail: "unsupported operation" },
      "Remote business error (2099): unsupported operation",
      "远端业务错误（2099）：unsupported operation",
    ],
    [
      "remote_business_error_detail",
      { detail: "unsupported operation" },
      "Remote business error: unsupported operation",
      "远端业务错误：unsupported operation",
    ],
    [
      "text_stream_error_detail",
      { detail: "context length exceeded" },
      "Provider stream error: context length exceeded",
      "供应商流错误：context length exceeded",
    ],
    [
      "execution_driver_unavailable",
      undefined,
      "This model's execution service is unavailable",
      "所选模型的执行服务不可用",
    ],
    [
      "empty_text_output",
      undefined,
      "The provider returned no text content",
      "供应商未返回文本内容",
    ],
    [
      "provider_missing",
      undefined,
      "The provider for this task no longer exists; open Settings or abandon the task",
      "该任务的原供应商已不存在，请打开设置或放弃任务",
    ],
    [
      "direct_output_url_expired",
      undefined,
      "The direct output download link has expired",
      "直出结果下载链接已过期",
    ],
    [
      "some_future_error_code",
      undefined,
      "Generation failed with an unknown error",
      "生成失败，发生未知错误",
    ],
    ["unknown", undefined, "Generation failed with an unknown error", "生成失败，发生未知错误"],
  ];

  test.each(cases)("renders %s in en and zh-Hans", (code, params, english, chinese) => {
    setLocaleForTest("en");
    expect(taskErrorMessage(errorTask(code, params))).toBe(english);
    setLocaleForTest("zh-Hans");
    expect(taskErrorMessage(errorTask(code, params))).toBe(chinese);
  });

  test("returns an empty message when no error code is persisted", () => {
    setLocaleForTest("en");
    expect(taskErrorMessage(errorTask(""))).toBe("");
  });
});

describe("localized task list errors", () => {
  const baseProps = {
    open: true,
    onOpenChange: () => {},
    taskControl: {
      pendingUnitActions: {},
      unitActionErrors: {},
      unitActionNotices: {},
      onUnitAction: () => {},
      onDismissUnitFeedback: () => {},
      pendingMemberActions: {},
      memberActionErrors: {},
      memberActionNotices: {},
      onMemberAction: () => {},
      onDismissMemberFeedback: () => {},
    },
    taskListError: "",
    onDismiss: () => {},
    onClearFinished: () => {},
    onFocusNode: () => {},
    nodeProjection: new Map(),
    canvasReadState: "loading" as const,
    onEditConfig: () => {},
    onOpenProviders: () => {},
  };

  test("renders historical failed and uncertain task errors in the active locale and updates live", async () => {
    setLocaleForTest("en");
    const failed = makeTaskSummary({
      id: "historical",
      node_id: "node-1",
      status: "failed",
      error_code: "transient_error_code_detail",
      error_params: { code: "1001", detail: "upstream busy" },
      created_at: 100,
    });
    const uncertain = makeTaskSummary({
      id: "uncertain",
      node_id: "node-2",
      status: "uncertain",
      error_code: "cancel_timeout",
      created_at: 200,
    });
    const view = await render(
      <TaskListPopover
        {...baseProps}
        view={deriveProjectTaskView({
          list_tasks: [failed, uncertain],
          node_latest_tasks: [failed, uncertain],
        })}
      />,
    );
    await flushMicrotasks(2);
    expect(view.byTestID("task-failure-details-historical").textContent).toContain(
      "The generation service is temporarily unavailable (1001): upstream busy",
    );
    expect(view.byTestID("task-item-uncertain").textContent).toContain(
      "Timed out waiting for remote cancellation confirmation",
    );

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(view.byTestID("task-failure-details-historical").textContent).toContain(
      "生成服务暂时不可用（1001）：upstream busy",
    );
    expect(view.byTestID("task-item-uncertain").textContent).toContain("等待远端取消确认超时");
    await cleanupDom();
  });
});
