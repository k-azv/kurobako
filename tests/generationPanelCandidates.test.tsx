import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { ConfigurationTaskFeedback } from "@/features/configuration/configurationPanelView";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveTaskUnit, type TaskActionController } from "@/lib/taskState";
import { cleanupDom, click, render } from "./helpers/dom";
import { makeBatchTaskMembers, makeTaskSummary, makeTaskUnit } from "./helpers/factories";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(async () => {
  await cleanupDom();
  resetLocaleForTest();
});

function makeController(overrides: Partial<TaskActionController> = {}): TaskActionController {
  return {
    pendingUnitActions: {},
    unitActionErrors: {},
    unitActionNotices: {},
    onUnitAction: mock(() => {}),
    onDismissUnitFeedback: mock(() => {}),
    pendingMemberActions: {},
    memberActionErrors: {},
    memberActionNotices: {},
    onMemberAction: mock(() => {}),
    onDismissMemberFeedback: mock(() => {}),
    ...overrides,
  };
}

describe("ConfigurationTaskFeedback Rule 2 matrix", () => {
  test("standalone cloud failure shows Retry + Edit Config", async () => {
    const failed = makeTaskUnit({
      id: "single-fail",
      node_id: "node-1",
      status: "failed",
      error_code: "request_timeout",
      allowed_actions: ["retry"],
    });
    const controller = makeController();
    const view = await render(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={failed}
        failureTask={failed}
        taskActions={[]}
        pendingTaskAction={undefined}
        taskControl={controller}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.byTestID("configuration-task-failed-summary")).not.toBeNull();
    expect(view.byTestID("dock-task-action-retry").textContent).toBe("重试");
    expect(view.byTestID("task-failure-guidance-single-fail")).not.toBeNull();
    await click(view.byTestID("dock-task-action-retry"));
    expect(controller.onUnitAction).toHaveBeenCalledWith("retry", failed);
  });

  test("all-failed batch shows Retry Failed summary bar without inline guidance (guidance scrolls with form)", async () => {
    const allFailed = deriveTaskUnit(
      makeBatchTaskMembers("b-all-fail", ["failed", "failed"], {
        node_id: "node-1",
        error_code: "content_safety_rejected",
      }),
    );
    const controller = makeController();
    const view = await render(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={allFailed}
        failureTask={allFailed}
        taskActions={[]}
        pendingTaskAction={undefined}
        taskControl={controller}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.byTestID("configuration-task-failed-summary")).not.toBeNull();
    expect(view.byTestID("dock-task-action-retry_failed").textContent).toBe("重试失败");
    expect(view.queryTestID("task-failure-guidance-b-all-fail-0")).toBeNull();
    await click(view.byTestID("dock-task-action-retry_failed"));
    expect(controller.onUnitAction).toHaveBeenCalledWith("retry_failed", allFailed);
  });

  test("partially succeeded batch shows Retry Failed only and omits TaskFailureGuidance", async () => {
    const partial = deriveTaskUnit(
      makeBatchTaskMembers("b-partial", ["succeeded", "failed"], {
        node_id: "node-1",
        error_code: "request_timeout",
      }),
    );
    const view = await render(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={partial}
        failureTask={null}
        taskActions={[]}
        pendingTaskAction={undefined}
        taskControl={makeController()}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.byTestID("configuration-task-partial-summary")).not.toBeNull();
    expect(view.byTestID("dock-task-action-retry_failed").textContent).toBe("重试失败");
    expect(view.queryTestID("task-failure-guidance-b-partial-0")).toBeNull();
  });

  test("local failed task suppresses cloud TaskFailureGuidance", async () => {
    const localFail = makeTaskUnit({
      id: "local-fail",
      driver_kind: "local",
      target_kind: "derived",
      status: "failed",
      error_code: "local_transcode_failed",
      allowed_actions: [],
    });
    const view = await render(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={localFail}
        failureTask={localFail}
        taskActions={[]}
        pendingTaskAction={undefined}
        taskControl={makeController()}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.queryTestID("task-failure-guidance-local-fail")).toBeNull();
    expect(view.queryTestID("dock-task-action-retry")).toBeNull();
  });

  test("standalone text task omits batch strip and breakdown", async () => {
    const textRun = deriveTaskUnit([
      makeTaskSummary({
        id: "txt-1",
        node_kind: "text",
        status: "running",
        allowed_actions: ["stop"],
      }),
    ]);
    const view = await render(
      <ConfigurationTaskFeedback
        activeTask={textRun}
        latestTask={textRun}
        failureTask={null}
        taskActions={["stop"]}
        pendingTaskAction={undefined}
        taskControl={makeController()}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.queryTestID("task-candidates-toggle-txt-1")).toBeNull();
    expect(view.byTestID("dock-task-action-stop").textContent).toBe("停止");
  });
});
